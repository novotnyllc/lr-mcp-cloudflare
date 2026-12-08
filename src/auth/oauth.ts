import {
  AuthorizationError,
  authorizationErrorRedirect,
  CimdFetchError,
  OAuthError,
  type AuthRequest,
  type OAuthProviderOptions,
  type PurgeOptions,
  type PurgeResult,
  type TokenExchangeCallbackOptions,
  type TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import {
  ADOBE_IMS_ORIGIN,
  ADOBE_SCOPES,
  LIGHTROOM_API_ORIGIN,
  type AdobeTokenRecord,
  type Env,
  type Props,
} from "../types.ts";
import { isEmailAllowed } from "./allowlist.ts";
import { renderConsentPage, renderErrorPage } from "./pages.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const ADOBE_IMS_AUTHORIZE_URL = `${ADOBE_IMS_ORIGIN}/ims/authorize/v2`;
export const ADOBE_IMS_TOKEN_URL = `${ADOBE_IMS_ORIGIN}/ims/token/v3`;
export const LIGHTROOM_ACCOUNT_URL = `${LIGHTROOM_API_ORIGIN}/v2/account`;

/** Read-only catalog access: the minimal baseline scope (MCP incremental authorization). */
export const OAUTH_SCOPE_READ = "lightroom:read";
/** Write access (project albums, develop XMP, imports); implies read. Requested via step-up. */
export const OAUTH_SCOPE_WRITE = "lightroom:write";
/** Legacy full-access (read + write) alias. Kept for grants and clients that predate scope split. */
export const OAUTH_SCOPE = "lightroom";
export const SUPPORTED_OAUTH_SCOPES = [OAUTH_SCOPE_READ, OAUTH_SCOPE_WRITE, OAUTH_SCOPE] as const;
const SUPPORTED_SCOPE_SET: ReadonlySet<string> = new Set(SUPPORTED_OAUTH_SCOPES);

/** True when `scopes` grants catalog read access (`lightroom:read`, `lightroom:write` or legacy `lightroom`). */
export function hasReadScope(scopes: readonly string[]): boolean {
  return scopes.some((s) => s === OAUTH_SCOPE_READ || s === OAUTH_SCOPE_WRITE || s === OAUTH_SCOPE);
}

/** True when `scopes` grants write access (`lightroom:write` or legacy `lightroom`). */
export function hasWriteScope(scopes: readonly string[]): boolean {
  return scopes.some((s) => s === OAUTH_SCOPE_WRITE || s === OAUTH_SCOPE);
}

export const DAY_SECONDS = 86_400;
/** Sliding inactivity window for MCP refresh tokens (R3). */
export const SESSION_IDLE_TTL_SECONDS = 30 * DAY_SECONDS;
/** Absolute lifetime cap for an MCP grant, measured from `Props.grantCreatedAt` (R3). */
export const SESSION_ABSOLUTE_TTL_SECONDS = 365 * DAY_SECONDS;
/** KV's minimum expiration window; the provider rejects shorter refresh TTLs. */
const MIN_REMAINING_SECONDS = 60;

export const PURGE_CURSOR_KEY = "_maintenance:purge_cursor";
export const PURGE_BATCH_SIZE = 100;
export const PURGE_MAX_BATCHES_PER_RUN = 3;

const LR_HIJACK_PREFIX = /^while\s*\(\s*1\s*\)\s*\{\s*\}\s*/;
const ALLOWED_ENTITLEMENTS = new Set(["subscriber", "trial"]);

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

function log(level: "warn" | "error" | "info", event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ level, event, ...fields });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Makes an Adobe `account.id` safe for `completeAuthorization`'s `userId`, which
 * must not contain `:` (the provider uses it as a token/KV key separator).
 * Percent-style escaping of `%` then `:` is injective, so distinct account ids can
 * never collide. The raw id stays in `Props.accountId` for `LR_VAULT.idFromName`.
 */
export function sanitizeOAuthUserId(accountId: string): string {
  return accountId.replace(/%/g, "%25").replace(/:/g, "%3A");
}

function methodNotAllowed(allow: string): Response {
  const headers = new Headers({ Allow: allow });
  return renderErrorPage(
    "Method not allowed",
    `This address only accepts ${allow.replace(", ", " and ")} requests.`,
    405,
    headers,
  );
}

function redirect(location: string, headers: Headers = new Headers()): Response {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(null, { status: 302, headers });
}

/** Maps errors from the OAuth helper flow to a redirect or a friendly, redacted page. */
function authFlowErrorResponse(err: unknown, where: string, headers?: Headers): Response {
  if (err instanceof AuthorizationError) {
    if (err.redirectTo && /^https?:/i.test(err.redirectTo)) {
      return redirect(err.redirectTo, headers);
    }
    // AuthorizationError descriptions are wire-safe by contract.
    return renderErrorPage(
      "Could not connect",
      err.description || "Try connecting again from your app.",
      400,
      headers,
    );
  }
  if (err instanceof CimdFetchError) {
    log("warn", "cimd_fetch_failed", { where, reason: err.reason });
    return renderErrorPage(
      "Could not verify this app",
      "This app's published client information could not be loaded or validated. Try again later, or contact the app's developer.",
      400,
      headers,
    );
  }
  log("error", "auth_flow_unexpected_error", {
    where,
    error: err instanceof Error ? err.name : typeof err,
  });
  return renderErrorPage(
    "Something went wrong",
    "The sign-in could not be completed. Please try connecting again.",
    500,
    headers,
  );
}

function assertSupportedScopes(request: AuthRequest): void {
  const unsupported = request.scope.filter((scope) => !SUPPORTED_SCOPE_SET.has(scope));
  if (unsupported.length > 0) {
    throw new AuthorizationError("invalid_scope", {
      description: `Unsupported scope requested. Supported scopes: ${SUPPORTED_OAUTH_SCOPES.map((s) => `'${s}'`).join(", ")}.`,
      redirectUri: request.redirectUri,
      state: request.state,
      ...(request.issuer ? { issuer: request.issuer } : {}),
    });
  }
}

function withDefaultScope(request: AuthRequest): AuthRequest {
  assertSupportedScopes(request);
  if (request.scope.length === 0) return { ...request, scope: [OAUTH_SCOPE_READ] };
  const deduped = [...new Set(request.scope)];
  // Materialize implied read access in write grants so OAuth refresh downscoping
  // to `lightroom:read` succeeds against the provider's literal scope intersection.
  if (deduped.includes(OAUTH_SCOPE_WRITE) && !deduped.includes(OAUTH_SCOPE_READ)) {
    return { ...request, scope: [OAUTH_SCOPE_READ, ...deduped] };
  }
  return { ...request, scope: deduped };
}

// ---------------------------------------------------------------------------
// /authorize
// ---------------------------------------------------------------------------

/**
 * `GET /authorize` renders the consent page; `POST /authorize` handles the
 * consent decision and redirects to Adobe IMS (R5, R6).
 */
export async function handleAuthorize(req: Request, env: Env): Promise<Response> {
  if (req.method !== "GET" && req.method !== "POST") return methodNotAllowed("GET, POST");
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (req.method === "GET") {
      const request = await oauth.parseAuthRequest(req);
      assertSupportedScopes(request);
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      return renderConsentPage(details, consent.handle, consent.headers);
    }

    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return renderErrorPage(
        "Could not connect",
        "The consent form was malformed. Start connecting again from your app.",
        400,
      );
    }
    const handle = form.get("handle");
    if (typeof handle !== "string" || !handle.trim()) {
      return renderErrorPage(
        "Could not connect",
        "The consent form was incomplete. Start connecting again from your app.",
        400,
      );
    }

    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(req, handle);
      return redirect(denied.redirectTo, denied.headers);
    }

    const approved = await oauth.approveConsent(req, handle);
    const request = withDefaultScope(approved.request);
    const { state, headers } = await oauth.beginUpstream(request, { headers: approved.headers });
    const url = new URL(ADOBE_IMS_AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: env.ADOBE_CLIENT_ID,
      scope: ADOBE_SCOPES,
      response_type: "code",
      redirect_uri: `${env.PUBLIC_ORIGIN}/callback`,
      state,
    }).toString();
    return redirect(url.toString(), headers);
  } catch (err) {
    return authFlowErrorResponse(err, "authorize");
  }
}

// ---------------------------------------------------------------------------
// /callback
// ---------------------------------------------------------------------------

interface AdobeTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type?: string;
}

interface AdobeAccount {
  id: string;
  email: string;
  entitlementStatus: string | undefined;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; response: Response };

function parseAdobeTokenResponse(raw: unknown): AdobeTokenResponse | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.access_token !== "string" || !r.access_token) return null;
  if (typeof r.refresh_token !== "string" || !r.refresh_token) return null;
  const expiresIn = typeof r.expires_in === "number" ? r.expires_in : Number(r.expires_in);
  return {
    access_token: r.access_token,
    refresh_token: r.refresh_token,
    // Adobe IMS v3 reports seconds; fall back to a conservative 1h if absent/garbled.
    expires_in: Number.isFinite(expiresIn) && expiresIn > 0 ? Math.floor(expiresIn) : 3600,
    ...(typeof r.token_type === "string" ? { token_type: r.token_type } : {}),
  };
}

async function exchangeAdobeCode(code: string, env: Env, headers: Headers): Promise<Outcome<AdobeTokenResponse>> {
  const failed = (status: number, message: string): Outcome<AdobeTokenResponse> => ({
    ok: false,
    response: renderErrorPage("Adobe sign-in failed", message, status, headers),
  });
  let res: Response;
  try {
    res = await fetch(ADOBE_IMS_TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${env.ADOBE_CLIENT_ID}:${env.ADOBE_CLIENT_SECRET}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: `${env.PUBLIC_ORIGIN}/callback`,
      }),
      redirect: "manual",
    });
  } catch {
    log("warn", "adobe_token_exchange_network_error");
    return failed(502, "Adobe could not be reached to finish signing in. Please try connecting again.");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    log("warn", "adobe_token_exchange_rejected", { status: res.status });
    if (res.status >= 400 && res.status < 500) {
      return failed(400, "Adobe rejected the sign-in code (it may have expired or been used already). Please try connecting again.");
    }
    return failed(502, "Adobe could not finish signing you in right now. Please try connecting again in a few minutes.");
  }
  let parsed: AdobeTokenResponse | null = null;
  try {
    parsed = parseAdobeTokenResponse(JSON.parse(await res.text()));
  } catch {
    parsed = null;
  }
  if (!parsed) {
    log("warn", "adobe_token_exchange_invalid_payload");
    return failed(502, "Adobe returned an unexpected sign-in response. Please try connecting again.");
  }
  return { ok: true, value: parsed };
}

async function fetchAdobeAccount(accessToken: string, env: Env, headers: Headers): Promise<Outcome<AdobeAccount>> {
  const failed = (status: number, title: string, message: string): Outcome<AdobeAccount> => ({
    ok: false,
    response: renderErrorPage(title, message, status, headers),
  });
  const unavailable = () =>
    failed(502, "Lightroom unavailable", "Lightroom could not load your account right now. Please try connecting again in a few minutes.");
  let res: Response;
  try {
    res = await fetch(LIGHTROOM_ACCOUNT_URL, {
      headers: { Authorization: `Bearer ${accessToken}`, "X-API-Key": env.ADOBE_CLIENT_ID },
      redirect: "manual",
    });
  } catch {
    log("warn", "adobe_account_network_error");
    return unavailable();
  }
  if (res.status === 403) {
    await res.body?.cancel().catch(() => {});
    log("warn", "adobe_account_forbidden");
    return failed(
      403,
      "Lightroom access not enabled",
      "Lightroom refused access for this Adobe account. While the Lightroom Partner API is in beta, the server's owner must add your Adobe account as a beta user on their Adobe Developer Console credential.",
    );
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    log("warn", "adobe_account_failed", { status: res.status });
    return unavailable();
  }
  let data: Record<string, unknown>;
  try {
    const text = (await res.text()).replace(LR_HIJACK_PREFIX, "");
    const json: unknown = JSON.parse(text);
    if (typeof json !== "object" || json === null) throw new Error("not an object");
    data = json as Record<string, unknown>;
  } catch {
    log("warn", "adobe_account_invalid_payload");
    return unavailable();
  }
  if (typeof data.id !== "string" || !data.id.trim()) {
    log("warn", "adobe_account_missing_id");
    return unavailable();
  }
  const entitlement = data.entitlement as { status?: unknown } | undefined;
  return {
    ok: true,
    value: {
      id: data.id,
      email: typeof data.email === "string" ? data.email : "",
      entitlementStatus: typeof entitlement?.status === "string" ? entitlement.status : undefined,
    },
  };
}

/**
 * `GET /callback`: finishes the Adobe IMS round trip, verifies entitlement and
 * the allowlist, stores Adobe tokens in the user's `LrVault`, and issues the MCP
 * grant (R4, R5, KTD5).
 */
export async function handleCallback(req: Request, env: Env): Promise<Response> {
  if (req.method !== "GET") return methodNotAllowed("GET");
  const oauth = env.OAUTH_PROVIDER;

  let original: AuthRequest;
  let headers: Headers;
  try {
    const resumed = await oauth.finishUpstream(req);
    original = resumed.request;
    headers = resumed.headers;
  } catch (err) {
    return authFlowErrorResponse(err, "callback");
  }

  try {
    const params = new URL(req.url).searchParams;
    const code = params.get("code");
    if (params.get("error") || !code) {
      // Never forward Adobe's untrusted error_description to the client.
      return redirect(authorizationErrorRedirect(original, "access_denied"), headers);
    }

    const tokens = await exchangeAdobeCode(code, env, headers);
    if (!tokens.ok) return tokens.response;

    const accountResult = await fetchAdobeAccount(tokens.value.access_token, env, headers);
    if (!accountResult.ok) return accountResult.response;
    const account = accountResult.value;

    const status = account.entitlementStatus?.toLowerCase();
    if (!status || !ALLOWED_ENTITLEMENTS.has(status)) {
      log("warn", "adobe_entitlement_inactive", { status: status ?? null });
      return renderErrorPage(
        "Lightroom subscription required",
        "This Adobe account does not have an active Lightroom subscription or trial. Subscribe or start a trial, then connect again.",
        403,
        headers,
      );
    }

    if (!isEmailAllowed(env.ALLOWED_EMAILS, account.email)) {
      log("warn", "callback_email_not_allowed");
      return renderErrorPage(
        "Not on the list",
        account.email
          ? `${account.email} is not allowed to use this server. Ask its owner to add you.`
          : "Your Adobe account has no email address this server can check. Ask its owner for help.",
        403,
        headers,
      );
    }

    const record: AdobeTokenRecord = {
      access_token: tokens.value.access_token,
      refresh_token: tokens.value.refresh_token,
      expires_in: tokens.value.expires_in,
      ...(tokens.value.token_type ? { token_type: tokens.value.token_type } : {}),
      obtained_at: nowSeconds(),
    };
    await env.LR_VAULT.get(env.LR_VAULT.idFromName(account.id)).putTokens(record);

    const { redirectTo } = await oauth.completeAuthorization({
      request: original,
      userId: sanitizeOAuthUserId(account.id),
      metadata: { email: account.email },
      scope: withDefaultScope(original).scope,
      props: {
        accountId: account.id,
        email: account.email,
        grantCreatedAt: nowSeconds(),
      } satisfies Props,
    });
    return redirect(redirectTo, headers);
  } catch (err) {
    return authFlowErrorResponse(err, "callback", headers);
  }
}

// ---------------------------------------------------------------------------
// tokenExchangeCallback: allowlist, absolute cap, Adobe session health
// ---------------------------------------------------------------------------

function isProps(value: unknown): value is Props {
  if (typeof value !== "object" || value === null) return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p.accountId === "string" &&
    p.accountId.length > 0 &&
    typeof p.email === "string" &&
    typeof p.grantCreatedAt === "number" &&
    Number.isFinite(p.grantCreatedAt)
  );
}

/**
 * On every MCP refresh: re-check `ALLOWED_EMAILS` (403 without touching stored
 * Adobe tokens), enforce the 365-day absolute cap by clamping the sliding idle
 * TTL, and verify the Adobe session in `LrVault` (`invalid_grant` revokes the MCP
 * grant; transient Adobe outages answer 503 without revoking) — KTD4, KTD5.
 */
export function createTokenExchangeCallback(
  env: Env,
): (options: TokenExchangeCallbackOptions<Env>) => Promise<TokenExchangeCallbackResult | void> {
  return async (options) => {
    if (options.grantType !== "refresh_token") return undefined;
    const e: Env = options.env ?? env;
    const props: unknown = options.props;
    if (!isProps(props)) {
      throw new OAuthError("invalid_grant", { description: "Session is missing required data; sign in again." });
    }

    if (!isEmailAllowed(e.ALLOWED_EMAILS, props.email)) {
      throw new OAuthError("access_denied", {
        statusCode: 403,
        description: "Account is not allowed to access this server.",
      });
    }

    const now = nowSeconds();
    const maxExpiresAt = props.grantCreatedAt + SESSION_ABSOLUTE_TTL_SECONDS;
    const remaining = maxExpiresAt - now;
    if (remaining < MIN_REMAINING_SECONDS) {
      throw new OAuthError("invalid_grant", { description: "Session reached maximum lifetime; sign in again." });
    }

    let res;
    try {
      res = await e.LR_VAULT.get(e.LR_VAULT.idFromName(props.accountId)).checkOrRefreshSession();
    } catch (err) {
      log("warn", "vault_session_check_failed", { error: err instanceof Error ? err.name : typeof err });
      throw new OAuthError("temporarily_unavailable", {
        statusCode: 503,
        headers: { "Retry-After": "30" },
        description: "Adobe authentication temporarily unavailable.",
      });
    }

    if (res.status === "reauth_required") {
      throw new OAuthError("invalid_grant", { description: "Adobe session expired; sign in again." });
    }
    if (res.status === "temporarily_unavailable") {
      throw new OAuthError("temporarily_unavailable", {
        statusCode: 503,
        headers: { "Retry-After": res.retryAfter ? String(res.retryAfter) : "30" },
        description: "Adobe authentication temporarily unavailable.",
      });
    }
    const remainingAfterCheck = maxExpiresAt - nowSeconds();
    if (remainingAfterCheck < MIN_REMAINING_SECONDS) {
      throw new OAuthError("invalid_grant", { description: "Session reached maximum lifetime; sign in again." });
    }
    return { refreshTokenIdleTTL: Math.min(SESSION_IDLE_TTL_SECONDS, remainingAfterCheck) };
  };
}

// ---------------------------------------------------------------------------
// OAuthProvider options
// ---------------------------------------------------------------------------

export function createOAuthProviderOptions(
  env: Env,
  apiHandler: NonNullable<OAuthProviderOptions<Env>["apiHandler"]>,
  defaultHandler: OAuthProviderOptions<Env>["defaultHandler"],
): OAuthProviderOptions<Env> {
  return {
    apiRoute: "/mcp",
    apiHandler,
    defaultHandler,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: [OAUTH_SCOPE_READ, OAUTH_SCOPE_WRITE, OAUTH_SCOPE],
    // Minimal baseline (MCP incremental authorization): PRM and the initial 401
    // `WWW-Authenticate` advertise `lightroom:read`; write tools step up to
    // `lightroom:write` via `insufficient_scope`.
    requiredScopes: [OAUTH_SCOPE_READ],
    // Apps whose client id is an https URL on their own domain (CIMD) get a verified
    // domain on the consent page; DCR stays on for apps that don't support CIMD yet.
    clientIdMetadataDocumentEnabled: true,
    // Native clients such as Cursor use private-use scheme redirects (cursor://…).
    allowPrivateUseRedirectUris: true,
    resourceMetadata: {
      resource: `${env.PUBLIC_ORIGIN}/mcp`,
      resource_name: "Lightroom MCP",
      authorization_servers: [env.PUBLIC_ORIGIN],
    },
    refreshTokenTTL: SESSION_IDLE_TTL_SECONDS,
    refreshTokenIdleTTL: SESSION_IDLE_TTL_SECONDS,
    tokenExchangeCallback: createTokenExchangeCallback(env),
    onError: ({ code, status, internal }) => {
      // Redacted: never log descriptions, headers, `detail`, or the request.
      log(status >= 500 ? "error" : "warn", "oauth_error", {
        code,
        status,
        category: internal?.category,
        reason: internal?.reason,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Scheduled KV purge
// ---------------------------------------------------------------------------

export interface PurgeCapable {
  purgeExpiredData(env: Env, options?: PurgeOptions): Promise<PurgeResult>;
}

export interface ScheduledPurgeSummary {
  batches: number;
  grantsChecked: number;
  grantsPurged: number;
  tokensChecked: number;
  tokensPurged: number;
  done: boolean;
  cursor?: string;
}

/**
 * Runs up to {@link PURGE_MAX_BATCHES_PER_RUN} purge batches, resuming from and
 * persisting the sweep cursor under `_maintenance:purge_cursor` in `OAUTH_KV`;
 * the cursor is cleared once a sweep completes (R3, KTD5).
 */
export async function runScheduledPurge(provider: PurgeCapable, env: Env): Promise<ScheduledPurgeSummary> {
  let cursor = (await env.OAUTH_KV.get(PURGE_CURSOR_KEY)) || undefined;
  const summary: ScheduledPurgeSummary = {
    batches: 0,
    grantsChecked: 0,
    grantsPurged: 0,
    tokensChecked: 0,
    tokensPurged: 0,
    done: false,
  };
  for (let i = 0; i < PURGE_MAX_BATCHES_PER_RUN; i++) {
    const result = await provider.purgeExpiredData(env, {
      batchSize: PURGE_BATCH_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    summary.batches++;
    summary.grantsChecked += result.grantsChecked;
    summary.grantsPurged += result.grantsPurged;
    summary.tokensChecked += result.tokensChecked;
    summary.tokensPurged += result.tokensPurged;
    if (result.done || !result.cursor) {
      summary.done = true;
      cursor = undefined;
      summary.cursor = undefined;
      await env.OAUTH_KV.delete(PURGE_CURSOR_KEY);
      break;
    }
    cursor = result.cursor;
    summary.cursor = cursor;
    await env.OAUTH_KV.put(PURGE_CURSOR_KEY, cursor);
  }
  log("info", "oauth_purge", { ...summary, cursor: undefined });
  return summary;
}
