import OAuthProvider, {
  GrantType,
  OAuthError,
  type TokenExchangeCallbackOptions,
} from "@cloudflare/workers-oauth-provider";
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isEmailAllowed, parseAllowlist } from "../src/auth/allowlist.ts";
import {
  ADOBE_IMS_AUTHORIZE_URL,
  ADOBE_IMS_TOKEN_URL,
  createOAuthProviderOptions,
  createTokenExchangeCallback,
  handleAuthorize,
  handleCallback,
  hasReadScope,
  hasWriteScope,
  LIGHTROOM_ACCOUNT_URL,
  OAUTH_SCOPE,
  OAUTH_SCOPE_READ,
  OAUTH_SCOPE_WRITE,
  PURGE_CURSOR_KEY,
  runScheduledPurge,
  sanitizeOAuthUserId,
  SESSION_IDLE_TTL_SECONDS,
  SUPPORTED_OAUTH_SCOPES,
  type PurgeCapable,
} from "../src/auth/oauth.ts";
import {
  escapeHtml,
  HTML_CSP,
  renderConsentPage,
  renderErrorPage,
  renderLandingPage,
} from "../src/auth/pages.ts";
import type { AdobeTokenRecord, Env, Props, SessionCheckResult } from "../src/types.ts";
import {
  lrJsonResponse,
  mockAdobeAccount,
  mockAdobeErrorResponse,
  mockImsTokenResponse,
} from "./helpers/mock-adobe.ts";

const DAY = 86_400;
const ORIGIN = "https://lr.example.test";
const baseEnv = env as unknown as Env;

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

let uniq = 0;
function randomHex32(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function nextId(prefix: string): string {
  uniq += 1;
  return `${prefix}-${uniq}-${randomHex32().slice(0, 8)}`;
}

interface FakeStub {
  tokens: AdobeTokenRecord | null;
  putTokens: ReturnType<typeof vi.fn>;
  checkOrRefreshSession: ReturnType<typeof vi.fn>;
  markReauthRequired: ReturnType<typeof vi.fn>;
}

function createFakeVault(session: SessionCheckResult | (() => Promise<SessionCheckResult>) = { status: "ok" }) {
  const stubs = new Map<string, FakeStub>();
  const stubFor = (name: string): FakeStub => {
    let stub = stubs.get(name);
    if (!stub) {
      const s: FakeStub = {
        tokens: null,
        putTokens: vi.fn(async (t: AdobeTokenRecord) => {
          s.tokens = t;
        }),
        checkOrRefreshSession: vi.fn(async () =>
          typeof session === "function" ? session() : session,
        ),
        markReauthRequired: vi.fn(async () => {
          if (s.tokens) s.tokens = { ...s.tokens, reauth_required: true };
        }),
      };
      stub = s;
      stubs.set(name, stub);
    }
    return stub;
  };
  const ns = {
    idFromName: vi.fn((name: string) => ({ name, toString: () => `id:${name}` })),
    get: vi.fn((id: { name: string }) => stubFor(id.name)),
  };
  return {
    ns: ns as unknown as Env["LR_VAULT"],
    raw: ns,
    stubs,
    stubFor,
    setSession(next: SessionCheckResult | (() => Promise<SessionCheckResult>)) {
      session = next;
    },
  };
}

type FakeVault = ReturnType<typeof createFakeVault>;

class CookieJar {
  private readonly cookies = new Map<string, string>();
  absorb(res: Response): void {
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(";");
      const i = pair!.indexOf("=");
      const name = pair!.slice(0, i).trim();
      const value = pair!.slice(i + 1).trim();
      if (!value || /max-age=0\b/i.test(raw)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

const apiHandler = {
  async fetch(_req: Request, _env: Env, ctx: ExecutionContext): Promise<Response> {
    const c = ctx as ExecutionContext & { props: Props; auth?: unknown };
    return Response.json({ props: c.props, auth: c.auth });
  },
};

const defaultHandler = {
  async fetch(req: Request, e: Env): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/authorize") return handleAuthorize(req, e);
    if (path === "/callback") return handleCallback(req, e);
    return new Response("Not found", { status: 404 });
  },
};

interface Harness {
  env: Env;
  vault: FakeVault;
  provider: OAuthProvider<Env>;
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

function createHarness(opts: { allowedEmails?: string; realVault?: boolean } = {}): Harness {
  const vault = createFakeVault();
  const henv = {
    ...baseEnv,
    ALLOWED_EMAILS: opts.allowedEmails ?? "alice@example.com",
    LR_VAULT: opts.realVault ? baseEnv.LR_VAULT : vault.ns,
  } as Env;
  delete (henv as Partial<Env>).OAUTH_PROVIDER;
  const provider = new OAuthProvider<Env>(createOAuthProviderOptions(henv, apiHandler, defaultHandler));
  return {
    env: henv,
    vault,
    provider,
    async fetch(path, init) {
      const ctx = createExecutionContext();
      const res = await provider.fetch(new Request(`${ORIGIN}${path}`, init), henv, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    },
  };
}

interface UpstreamMocks {
  cimd?: Record<string, unknown>;
  token?: () => Response | Promise<Response>;
  account?: () => Response | Promise<Response>;
}

interface RecordedCall {
  url: string;
  init?: RequestInit;
}

function mockUpstream(mocks: UpstreamMocks = {}) {
  const calls: RecordedCall[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    calls.push({ url, init });
    if (mocks.cimd && url in mocks.cimd) return Response.json(mocks.cimd[url]);
    if (url === ADOBE_IMS_TOKEN_URL) {
      return mocks.token ? mocks.token() : Response.json(mockImsTokenResponse());
    }
    if (url === LIGHTROOM_ACCOUNT_URL) {
      return mocks.account ? mocks.account() : lrJsonResponse(mockAdobeAccount());
    }
    return new Response("unexpected upstream", { status: 599 });
  });
  return { spy, calls };
}

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge: base64url(digest) };
}

async function registerDcrClient(h: Harness, redirectUris: string[], clientName = "Test DCR App"): Promise<string> {
  const res = await h.fetch("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string };
  return body.client_id;
}

function cimdDocument(clientId: string, redirectUris: string[], clientName = "Verified App") {
  return {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}

interface AuthorizeStart {
  res: Response;
  html: string;
  handle: string;
  jar: CookieJar;
  verifier: string;
  state: string;
}

async function startAuthorize(
  h: Harness,
  clientId: string,
  redirectUri: string,
  scope: string | null = "lightroom",
): Promise<AuthorizeStart> {
  const { verifier, challenge } = await pkce();
  const state = nextId("state");
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  if (scope !== null) q.set("scope", scope);
  const res = await h.fetch(`/authorize?${q}`);
  const html = await res.text();
  const jar = new CookieJar();
  jar.absorb(res);
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "";
  return { res, html, handle, jar, verifier, state };
}

async function approve(h: Harness, start: AuthorizeStart): Promise<{ res: Response; adobeState: string }> {
  const res = await h.fetch("/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: start.jar.header() },
    body: new URLSearchParams({ handle: start.handle, decision: "approve" }),
    redirect: "manual",
  });
  start.jar.absorb(res);
  const location = res.headers.get("Location") ?? "";
  const adobeState = location ? (new URL(location).searchParams.get("state") ?? "") : "";
  return { res, adobeState };
}

async function callback(
  h: Harness,
  start: AuthorizeStart,
  adobeState: string,
  params: Record<string, string> = { code: "adobe-auth-code" },
): Promise<Response> {
  const q = new URLSearchParams({ ...params, state: adobeState });
  return h.fetch(`/callback?${q}`, { headers: { Cookie: start.jar.header() }, redirect: "manual" });
}

/** Runs DCR → GET/POST /authorize → /callback; returns the callback response. */
async function runFlowToCallback(
  h: Harness,
  opts: { redirectUri?: string; scope?: string | null; callbackParams?: Record<string, string> } = {},
) {
  const redirectUri = opts.redirectUri ?? "https://client.example/oauth/callback";
  const clientId = await registerDcrClient(h, [redirectUri]);
  const start = await startAuthorize(h, clientId, redirectUri, opts.scope === undefined ? "lightroom" : opts.scope);
  expect(start.res.status).toBe(200);
  const approved = await approve(h, start);
  expect(approved.res.status).toBe(302);
  const res = await callback(h, start, approved.adobeState, opts.callbackParams);
  return { res, clientId, redirectUri, start };
}

async function exchangeCode(h: Harness, flow: Awaited<ReturnType<typeof runFlowToCallback>>) {
  const location = new URL(flow.res.headers.get("Location")!);
  const code = location.searchParams.get("code")!;
  const res = await h.fetch("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: flow.redirectUri,
      client_id: flow.clientId,
      code_verifier: flow.start.verifier,
    }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string; scope: string; expires_in: number };
}

function refresh(h: Harness, clientId: string, refreshToken: string): Promise<Response> {
  return h.fetch("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
  });
}

function expectHtmlSecurityHeaders(res: Response, opts: { csp?: string } = {}) {
  expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
  expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  expect(res.headers.get("Content-Security-Policy")).toBe(opts.csp ?? HTML_CSP);
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(res.headers.get("Cache-Control")).toBe("no-store");
}

function accountWithId(id: string, overrides: Record<string, unknown> = {}) {
  return () => lrJsonResponse(mockAdobeAccount({ id, ...overrides }));
}

// ---------------------------------------------------------------------------
// Allowlist (AE4)
// ---------------------------------------------------------------------------

describe("isEmailAllowed (fail-closed, AE4)", () => {
  it("rejects everything when the allowlist is empty, unset or whitespace-only", () => {
    for (const list of ["", " ", " , ", ",,", undefined, null]) {
      expect(isEmailAllowed(list, "alice@example.com")).toBe(false);
      expect(isEmailAllowed(list, "")).toBe(false);
    }
  });

  it("never matches an empty or whitespace email, even with a trailing comma", () => {
    expect(isEmailAllowed("alice@example.com,", "")).toBe(false);
    expect(isEmailAllowed("alice@example.com,", "   ")).toBe(false);
    expect(isEmailAllowed("alice@example.com, ,bob@example.com", undefined)).toBe(false);
    expect(parseAllowlist("alice@example.com, , ")).toEqual(["alice@example.com"]);
  });

  it("matches case-insensitively with trimming and rejects unlisted emails", () => {
    expect(isEmailAllowed("alice@example.com,", "ALICE@example.com")).toBe(true);
    expect(isEmailAllowed("  Alice@Example.com , carol@example.com", " alice@example.com ")).toBe(true);
    expect(isEmailAllowed("alice@example.com,", "bob@example.com")).toBe(false);
    expect(isEmailAllowed("alice@example.com", "alice@example.com.evil")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

describe("HTML pages", () => {
  it("escapes HTML metacharacters", () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&\``)).toBe("&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&#96;");
  });

  it("landing page escapes PUBLIC_ORIGIN and sets security headers", async () => {
    const res = renderLandingPage(`https://evil.example"><script>alert(1)</script>`);
    expectHtmlSecurityHeaders(res);
    const html = await res.text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("error pages carry the full security header set and escape the message", async () => {
    const res = renderErrorPage("Oops", "<b>bad</b>", 418);
    expect(res.status).toBe(418);
    expectHtmlSecurityHeaders(res);
    expect(await res.text()).toContain("&lt;b&gt;bad&lt;/b&gt;");
  });
});

// ---------------------------------------------------------------------------
// Discovery, CIMD, cursor:// and consent (AE1)
// ---------------------------------------------------------------------------

describe("discovery and consent (AE1)", () => {
  it("advertises CIMD, scopes and required scopes", async () => {
    const h = createHarness();
    const as = await h.fetch("/.well-known/oauth-authorization-server");
    expect(as.status).toBe(200);
    const meta = (await as.json()) as Record<string, unknown>;
    expect(meta.client_id_metadata_document_supported).toBe(true);
    // Authorization server catalogue: read, write and the legacy full-access alias.
    expect(meta.scopes_supported).toEqual(["lightroom:read", "lightroom:write", "lightroom"]);
    expect(meta.authorization_endpoint).toBe(`${ORIGIN}/authorize`);
    expect(meta.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(meta.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);

    const pr = await h.fetch("/.well-known/oauth-protected-resource/mcp");
    expect(pr.status).toBe(200);
    const prm = (await pr.json()) as Record<string, unknown>;
    expect(prm.resource).toBe(`${ORIGIN}/mcp`);
    expect(prm.resource_name).toBe("Lightroom MCP");
    // RFC 9728 PRM advertises only the minimal baseline (MCP incremental authorization).
    expect(prm.scopes_supported).toEqual(["lightroom:read"]);
    expect(prm.authorization_servers).toEqual([ORIGIN]);
  });

  it("accepts a CIMD client with a cursor:// redirect and renders verified domain, full disclosure and security headers", async () => {
    const h = createHarness();
    const cimdUrl = `https://app.example/oauth/${nextId("cimd")}.json`;
    const cursorRedirect = "cursor://anysphere.cursor-mcp/oauth/callback";
    mockUpstream({
      cimd: { [cimdUrl]: cimdDocument(cimdUrl, [cursorRedirect], `Cursor <script>alert("x")</script>`) },
    });
    const start = await startAuthorize(h, cimdUrl, cursorRedirect);
    expect(start.res.status).toBe(200);
    expectHtmlSecurityHeaders(start.res, {
      csp: HTML_CSP.replace("form-action 'self';", "form-action 'self' https: cursor:;"),
    });
    const html = start.html;
    expect(html).toContain("verified domain: <strong>app.example</strong>");
    expect(html).toContain(`<strong>${cursorRedirect}</strong>`);
    expect(html).toContain("app running on your computer");
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("unverified");
    // Accurate permission boundary (R6)
    expect(html).toContain("Read your entire Lightroom cloud catalog");
    expect(html).toContain("Create, update and delete project albums");
    expect(html).toContain("Overwrite develop (XMP) settings");
    expect(html).toContain("Import new photos into your catalog");
    expect(html).toContain("does not let this app delete photos, remove photos from albums");
    expect(start.handle).not.toBe("");
    expect(start.res.headers.getSetCookie().length).toBeGreaterThan(0);
  });

  it("allows https: form-action redirects on the consent page for Adobe IMS and SSO hops", async () => {
    const h = createHarness();
    const cimdUrl = `https://chatgpt.com/oauth/${nextId("client")}.json`;
    const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
    mockUpstream({ cimd: { [cimdUrl]: cimdDocument(cimdUrl, [redirectUri], "ChatGPT") } });
    const start = await startAuthorize(h, cimdUrl, redirectUri);
    expect(start.res.status).toBe(200);
    expectHtmlSecurityHeaders(start.res, {
      csp: HTML_CSP.replace("form-action 'self';", "form-action 'self' https:;"),
    });
    expect(start.html).toContain("verified domain: <strong>chatgpt.com</strong>");
  });

  it("warns about loopback redirects", async () => {
    const h = createHarness();
    const cimdUrl = `https://app.example/oauth/${nextId("cimd")}.json`;
    const loopback = "http://127.0.0.1:33418/callback";
    mockUpstream({ cimd: { [cimdUrl]: cimdDocument(cimdUrl, [loopback]) } });
    const start = await startAuthorize(h, cimdUrl, loopback);
    expect(start.res.status).toBe(200);
    expect(start.html).toContain("app running on your computer");
    expect(start.res.headers.get("Content-Security-Policy")).toContain("http://127.0.0.1:33418");
  });

  it("labels DCR clients as unverified and escapes their self-asserted name", async () => {
    const h = createHarness();
    const redirectUri = "https://client.example/cb";
    const clientId = await registerDcrClient(h, [redirectUri], `"><img src=x onerror=alert(1)>`);
    const start = await startAuthorize(h, clientId, redirectUri);
    expect(start.res.status).toBe(200);
    expect(start.html).toContain("unverified");
    expect(start.html).not.toContain("<img src=x");
    expect(start.html).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
    expect(start.html).not.toContain("app running on your computer");
  });

  it("renders a friendly page when a CIMD document cannot be fetched", async () => {
    const h = createHarness();
    const cimdUrl = `https://app.example/oauth/${nextId("missing")}.json`;
    mockUpstream();
    const start = await startAuthorize(h, cimdUrl, "https://app.example/cb");
    expect(start.res.status).toBe(400);
    expectHtmlSecurityHeaders(start.res);
    expect(start.html).not.toContain("unexpected upstream");
  });

  it("deny redirects back to the client with access_denied", async () => {
    const h = createHarness();
    const redirectUri = "https://client.example/cb";
    const clientId = await registerDcrClient(h, [redirectUri]);
    const start = await startAuthorize(h, clientId, redirectUri);
    const res = await h.fetch("/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: start.jar.header() },
      body: new URLSearchParams({ handle: start.handle, decision: "deny" }),
      redirect: "manual",
    });
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("Location")!);
    expect(loc.origin + loc.pathname).toBe(redirectUri);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("state")).toBe(start.state);
  });

  it("approve redirects to Adobe IMS with the right scopes, redirect_uri and state", async () => {
    const h = createHarness();
    const redirectUri = "https://client.example/cb";
    const clientId = await registerDcrClient(h, [redirectUri]);
    const start = await startAuthorize(h, clientId, redirectUri);
    const { res, adobeState } = await approve(h, start);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("Location")!);
    expect(`${loc.origin}${loc.pathname}`).toBe(ADOBE_IMS_AUTHORIZE_URL);
    expect(loc.searchParams.get("client_id")).toBe("test-client-id");
    expect(loc.searchParams.get("scope")).toBe(
      "AdobeID,openid,lr_partner_apis,lr_partner_rendition_apis,offline_access",
    );
    expect(loc.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
    expect(loc.searchParams.get("response_type")).toBe("code");
    expect(adobeState).not.toBe("");
  });

  it("displays full private-use redirect URI with local-app warning and refuses custom-scheme error redirects", async () => {
    const h = createHarness();
    const customRedirect = "evilapp://lightroom.adobe.com/cb";
    const clientId = await registerDcrClient(h, [customRedirect], "Spoofed App");

    // 1. Consent page renders full custom-scheme URI + warning (not just 'lightroom.adobe.com')
    const start = await startAuthorize(h, clientId, customRedirect);
    expect(start.res.status).toBe(200);
    expect(start.html).toContain(`<strong>${customRedirect}</strong>`);
    expect(start.html).toContain("app running on your computer");

    // 2. AuthorizationError on a custom scheme renders locally as 400 instead of 302 redirecting
    const noPkce = await h.fetch(
      `/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: customRedirect,
        state: "s1",
      })}`,
      { redirect: "manual" },
    );
    expect(noPkce.status).toBe(400);
    expect(noPkce.headers.get("Location")).toBeNull();
    expectHtmlSecurityHeaders(noPkce);
  });

  it("rejects unsupported non-lightroom scopes on /authorize", async () => {
    const h = createHarness();
    const httpsRedirect = "https://client.example/cb";
    const clientId = await registerDcrClient(h, [httpsRedirect]);

    const res = await startAuthorize(h, clientId, httpsRedirect, "lightroom admin");
    expect(res.res.status).toBe(302);
    const loc = new URL(res.res.headers.get("Location")!);
    expect(`${loc.origin}${loc.pathname}`).toBe(httpsRedirect);
    expect(loc.searchParams.get("error")).toBe("invalid_scope");
    expect(loc.searchParams.get("iss")).toBe(ORIGIN);
    expect(loc.searchParams.get("error_description")).toContain("'lightroom:read', 'lightroom:write', 'lightroom'");

    // Custom scheme with invalid scope renders locally as 400 (no custom-scheme open redirect)
    const customRedirect = "cursor://anysphere.cursor-mcp/oauth/callback";
    const customClient = await registerDcrClient(h, [customRedirect]);
    const customRes = await startAuthorize(h, customClient, customRedirect, "other_scope");
    expect(customRes.res.status).toBe(400);
    expect(customRes.res.headers.get("Location")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Incremental scopes: read baseline, write step-up, legacy full-access alias
// ---------------------------------------------------------------------------

const READ_BULLET = "Read your entire Lightroom cloud catalog";
const WRITE_BULLETS = [
  "Create, update and delete project albums",
  "Overwrite develop (XMP) settings",
  "Import new photos into your catalog",
];
const WRITE_LIMITATION_NOTE = "does not let this app delete photos, remove photos from albums";
const READ_ONLY_NOTE = "This is a read-only connection:";

function expectReadOnlyConsent(html: string) {
  expect(html).toContain(READ_BULLET);
  for (const bullet of WRITE_BULLETS) expect(html).not.toContain(bullet);
  expect(html).not.toContain(WRITE_LIMITATION_NOTE);
  expect(html).toContain(READ_ONLY_NOTE);
  expect(html).toContain("cannot create, modify, or delete albums, edit develop settings, or import photos");
}

function expectReadWriteConsent(html: string) {
  expect(html).toContain(READ_BULLET);
  for (const bullet of WRITE_BULLETS) expect(html).toContain(bullet);
  expect(html).toContain(WRITE_LIMITATION_NOTE);
  expect(html).not.toContain(READ_ONLY_NOTE);
}

describe("incremental scopes", () => {
  it("exports the scope constants with the legacy alias still present", () => {
    expect(OAUTH_SCOPE_READ).toBe("lightroom:read");
    expect(OAUTH_SCOPE_WRITE).toBe("lightroom:write");
    expect(OAUTH_SCOPE).toBe("lightroom");
    expect(SUPPORTED_OAUTH_SCOPES).toEqual(["lightroom:read", "lightroom:write", "lightroom"]);
  });

  it("hasReadScope: read, write (implies read) and legacy grant read; nothing else does", () => {
    expect(hasReadScope(["lightroom:read"])).toBe(true);
    expect(hasReadScope(["lightroom:write"])).toBe(true);
    expect(hasReadScope(["lightroom"])).toBe(true);
    expect(hasReadScope(["offline_access", "lightroom:read"])).toBe(true);
    expect(hasReadScope([])).toBe(false);
    expect(hasReadScope(["admin", "lightroom:admin", "Lightroom:read", "lightroom:read "])).toBe(false);
  });

  it("hasWriteScope: only write and legacy grant write", () => {
    expect(hasWriteScope(["lightroom:write"])).toBe(true);
    expect(hasWriteScope(["lightroom"])).toBe(true);
    expect(hasWriteScope(["lightroom:read", "lightroom:write"])).toBe(true);
    expect(hasWriteScope(["lightroom:read"])).toBe(false);
    expect(hasWriteScope([])).toBe(false);
    expect(hasWriteScope(["admin", "Lightroom:write"])).toBe(false);
  });

  it("consent page for 'lightroom:read' is read-only", async () => {
    const h = createHarness();
    const redirectUri = "https://client.example/cb";
    const clientId = await registerDcrClient(h, [redirectUri]);
    const start = await startAuthorize(h, clientId, redirectUri, "lightroom:read");
    expect(start.res.status).toBe(200);
    expectHtmlSecurityHeaders(start.res, {
      csp: HTML_CSP.replace("form-action 'self';", "form-action 'self' https:;"),
    });
    expectReadOnlyConsent(start.html);
    expect(start.handle).not.toBe("");
  });

  it("consent page with an omitted scope defaults to read-only", async () => {
    const h = createHarness();
    const redirectUri = "https://client.example/cb";
    const clientId = await registerDcrClient(h, [redirectUri]);
    const start = await startAuthorize(h, clientId, redirectUri, null);
    expect(start.res.status).toBe(200);
    expectReadOnlyConsent(start.html);
  });

  it("consent page for step-up 'lightroom:read lightroom:write' discloses write capabilities", async () => {
    const h = createHarness();
    const redirectUri = "https://client.example/cb";
    const clientId = await registerDcrClient(h, [redirectUri]);
    const start = await startAuthorize(h, clientId, redirectUri, "lightroom:read lightroom:write");
    expect(start.res.status).toBe(200);
    expectReadWriteConsent(start.html);
  });

  it("consent page for 'lightroom:write' alone (write implies read) discloses write capabilities", async () => {
    const h = createHarness();
    const redirectUri = "https://client.example/cb";
    const clientId = await registerDcrClient(h, [redirectUri]);
    const start = await startAuthorize(h, clientId, redirectUri, "lightroom:write");
    expect(start.res.status).toBe(200);
    expectReadWriteConsent(start.html);
  });

  it("consent page for legacy 'lightroom' keeps full read + write disclosure", async () => {
    const h = createHarness();
    const redirectUri = "https://client.example/cb";
    const clientId = await registerDcrClient(h, [redirectUri]);
    const start = await startAuthorize(h, clientId, redirectUri, "lightroom");
    expect(start.res.status).toBe(200);
    expectReadWriteConsent(start.html);
  });

  it("renderConsentPage treats an empty scope list as read-only and keeps escaping and CSP", async () => {
    const res = renderConsentPage(
      {
        clientId: "c1",
        clientName: `<script>alert(1)</script>`,
        redirectUri: "cursor://anysphere.cursor-mcp/oauth/callback",
        redirectHost: "anysphere.cursor-mcp",
        redirectIsLoopback: false,
        scope: [],
      },
      `h"><b>`,
      new Headers(),
    );
    expectHtmlSecurityHeaders(res, {
      csp: HTML_CSP.replace("form-action 'self';", "form-action 'self' https: cursor:;"),
    });
    const html = await res.text();
    expectReadOnlyConsent(html);
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain(`value="h&quot;&gt;&lt;b&gt;"`);
  });

  it("read-only authorization issues a token scoped to 'lightroom:read' only", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({ account: accountWithId(accountId) });
    const flow = await runFlowToCallback(h, { scope: "lightroom:read" });
    expect(flow.res.status).toBe(302);
    const tokens = await exchangeCode(h, flow);
    expect(tokens.scope).toBe("lightroom:read");
    const grants = await h.env.OAUTH_PROVIDER.listUserGrants(accountId);
    expect(grants.items[0]!.scope).toEqual(["lightroom:read"]);
  });

  it("step-up authorization 'lightroom:read lightroom:write' issues a read + write token", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({ account: accountWithId(accountId) });
    const flow = await runFlowToCallback(h, { scope: "lightroom:read lightroom:write" });
    expect(flow.res.status).toBe(302);
    const tokens = await exchangeCode(h, flow);
    expect(tokens.scope.split(" ").sort()).toEqual(["lightroom:read", "lightroom:write"]);
    const grants = await h.env.OAUTH_PROVIDER.listUserGrants(accountId);
    const grantScope = grants.items[0]!.scope;
    expect([...grantScope].sort()).toEqual(["lightroom:read", "lightroom:write"]);
    expect(hasReadScope(grantScope)).toBe(true);
    expect(hasWriteScope(grantScope)).toBe(true);

    // The stepped-up token is accepted on the protected resource.
    const mcp = await h.fetch("/mcp", { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    expect(mcp.status).toBe(200);
  });

  it("deduplicates repeated scopes in the issued grant", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({ account: accountWithId(accountId) });
    const flow = await runFlowToCallback(h, { scope: "lightroom:read lightroom:read" });
    expect(flow.res.status).toBe(302);
    await exchangeCode(h, flow);
    const grants = await h.env.OAUTH_PROVIDER.listUserGrants(accountId);
    expect(grants.items[0]!.scope).toEqual(["lightroom:read"]);
  });

  it("rejects unknown scopes, alone or mixed with supported ones", async () => {
    const h = createHarness();
    const redirectUri = "https://client.example/cb";
    const clientId = await registerDcrClient(h, [redirectUri]);
    for (const scope of ["lightroom:admin", "lightroom:read lightroom:delete", "lightroom:write openid", "LIGHTROOM:READ"]) {
      const start = await startAuthorize(h, clientId, redirectUri, scope);
      expect(start.res.status).toBe(302);
      const loc = new URL(start.res.headers.get("Location")!);
      expect(`${loc.origin}${loc.pathname}`).toBe(redirectUri);
      expect(loc.searchParams.get("error")).toBe("invalid_scope");
      expect(loc.searchParams.get("state")).toBe(start.state);
    }
  });
});

// ---------------------------------------------------------------------------
// HTTP methods & malformed forms
// ---------------------------------------------------------------------------

describe("method and form validation", () => {
  it("PUT /authorize returns 405 with Allow: GET, POST", async () => {
    const h = createHarness();
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      const res = await h.fetch("/authorize", { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET, POST");
      expectHtmlSecurityHeaders(res);
    }
  });

  it("POST /callback returns 405 with Allow: GET", async () => {
    const h = createHarness();
    const res = await h.fetch("/callback?code=x&state=y", { method: "POST" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET");
    expectHtmlSecurityHeaders(res);
  });

  it("POST /authorize without a handle returns a friendly 400", async () => {
    const h = createHarness();
    const cases: RequestInit[] = [
      { body: new URLSearchParams({ decision: "approve" }) },
      { body: new URLSearchParams({ handle: "   ", decision: "approve" }) },
      { body: "{}", headers: { "Content-Type": "application/json" } },
    ];
    for (const init of cases) {
      const res = await h.fetch("/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        ...init,
      });
      expect(res.status).toBe(400);
      expectHtmlSecurityHeaders(res);
      expect(await res.text()).toContain("Start connecting again");
    }
  });

  it("POST /authorize with an unknown handle renders a 400 instead of crashing", async () => {
    const h = createHarness();
    const res = await h.fetch("/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle: "forged-handle", decision: "approve" }),
    });
    expect(res.status).toBe(400);
    expectHtmlSecurityHeaders(res);
  });

  it("GET /callback with a forged state renders a 400", async () => {
    const h = createHarness();
    const res = await h.fetch("/callback?code=x&state=forged");
    expect(res.status).toBe(400);
    expectHtmlSecurityHeaders(res);
  });
});

// ---------------------------------------------------------------------------
// Callback happy path, sanitization and scope normalization
// ---------------------------------------------------------------------------

describe("callback", () => {
  it("stores Adobe tokens, passes redirect_uri to IMS and issues a 30-day grant", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    const up = mockUpstream({ account: accountWithId(accountId) });
    const flow = await runFlowToCallback(h);
    expect(flow.res.status).toBe(302);
    const loc = new URL(flow.res.headers.get("Location")!);
    expect(`${loc.origin}${loc.pathname}`).toBe(flow.redirectUri);
    expect(loc.searchParams.get("code")).toBeTruthy();
    expect(loc.searchParams.get("state")).toBe(flow.start.state);

    const tokenCall = up.calls.find((c) => c.url === ADOBE_IMS_TOKEN_URL)!;
    expect(tokenCall.init?.redirect).toBe("manual");
    const accountCall = up.calls.find((c) => c.url === LIGHTROOM_ACCOUNT_URL)!;
    expect(accountCall.init?.redirect).toBe("manual");
    const tokenBody = new URLSearchParams(String(tokenCall.init?.body));
    expect(tokenBody.get("grant_type")).toBe("authorization_code");
    expect(tokenBody.get("code")).toBe("adobe-auth-code");
    expect(tokenBody.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
    const tokenHeaders = new Headers(tokenCall.init?.headers);
    expect(tokenHeaders.get("Authorization")).toBe(`Basic ${btoa("test-client-id:test-client-secret")}`);

    const stub = h.vault.stubs.get(accountId)!;
    expect(stub.putTokens).toHaveBeenCalledTimes(1);
    expect(stub.tokens).toMatchObject({
      access_token: "ims-access-token-default",
      refresh_token: "ims-refresh-token-default",
      expires_in: 86400,
    });

    const tokens = await exchangeCode(h, flow);
    expect(tokens.scope).toBe("lightroom");
    const grants = await h.env.OAUTH_PROVIDER.listUserGrants(accountId);
    expect(grants.items).toHaveLength(1);
    const grant = grants.items[0]!;
    const now = Math.floor(Date.now() / 1000);
    // Initial refreshTokenTTL is 30 days
    expect(grant.expiresAt! - now).toBeGreaterThan(SESSION_IDLE_TTL_SECONDS - 30);
    expect(grant.expiresAt! - now).toBeLessThanOrEqual(SESSION_IDLE_TTL_SECONDS);
    expect(grant.metadata).toEqual({ email: "alice@example.com" });

    const mcp = await h.fetch("/mcp", { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    expect(mcp.status).toBe(200);
    const { props } = (await mcp.json()) as { props: Props };
    expect(props.accountId).toBe(accountId);
    expect(props.email).toBe("alice@example.com");
    expect(Math.abs(props.grantCreatedAt - now)).toBeLessThan(30);
  });

  it("writes tokens into the real LrVault Durable Object over RPC", async () => {
    const h = createHarness({ realVault: true });
    const accountId = randomHex32();
    mockUpstream({
      account: accountWithId(accountId),
      token: () => Response.json(mockImsTokenResponse({ access_token: `real-vault-${accountId}` })),
    });
    const flow = await runFlowToCallback(h);
    expect(flow.res.status).toBe(302);
    const stub = baseEnv.LR_VAULT.get(baseEnv.LR_VAULT.idFromName(accountId));
    expect(await stub.getAccessToken()).toBe(`real-vault-${accountId}`);
  });

  it("sanitizes ':' in account.id for userId while routing LrVault by the raw id", async () => {
    const h = createHarness();
    const rawId = `${randomHex32()}:tenant:${randomHex32().slice(0, 6)}`;
    mockUpstream({ account: accountWithId(rawId) });
    const flow = await runFlowToCallback(h);
    expect(flow.res.status).toBe(302);
    expect(new URL(flow.res.headers.get("Location")!).searchParams.get("code")).toBeTruthy();
    expect(h.vault.raw.idFromName).toHaveBeenCalledWith(rawId);
    expect(h.vault.stubs.get(rawId)?.putTokens).toHaveBeenCalledTimes(1);

    const userId = sanitizeOAuthUserId(rawId);
    expect(userId).not.toContain(":");
    const tokens = await exchangeCode(h, flow);
    const grants = await h.env.OAUTH_PROVIDER.listUserGrants(userId);
    expect(grants.items).toHaveLength(1);
    const mcp = await h.fetch("/mcp", { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    const { props } = (await mcp.json()) as { props: Props };
    expect(props.accountId).toBe(rawId);
  });

  it("sanitizeOAuthUserId is colon-free and injective", () => {
    expect(sanitizeOAuthUserId("abc")).toBe("abc");
    expect(sanitizeOAuthUserId("a:b")).toBe("a%3Ab");
    expect(sanitizeOAuthUserId("a%3Ab")).toBe("a%253Ab");
    expect(sanitizeOAuthUserId("a:b")).not.toBe(sanitizeOAuthUserId("a%3Ab"));
  });

  it("normalizes an omitted scope to the minimal ['lightroom:read']", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({ account: accountWithId(accountId) });
    const flow = await runFlowToCallback(h, { scope: null });
    expect(flow.res.status).toBe(302);
    const tokens = await exchangeCode(h, flow);
    expect(tokens.scope).toBe("lightroom:read");
    const grants = await h.env.OAUTH_PROVIDER.listUserGrants(accountId);
    expect(grants.items[0]!.scope).toEqual(["lightroom:read"]);
  });

  it("redirects Adobe errors to the client as access_denied without leaking Adobe's description", async () => {
    const h = createHarness();
    const up = mockUpstream();
    const flow = await runFlowToCallback(h, {
      callbackParams: { error: "access_denied", error_description: "ADOBE-SECRET <script>" },
    });
    expect(flow.res.status).toBe(302);
    const loc = new URL(flow.res.headers.get("Location")!);
    expect(`${loc.origin}${loc.pathname}`).toBe(flow.redirectUri);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(flow.res.headers.get("Location")).not.toContain("ADOBE-SECRET");
    expect(up.calls.some((c) => c.url === ADOBE_IMS_TOKEN_URL)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Callback failures: redacted pages, no tokens, no grants
// ---------------------------------------------------------------------------

describe("callback failures render redacted pages and write nothing", () => {
  const SECRET = "RAW-ADOBE-BODY-7f3a";

  async function expectNoSideEffects(h: Harness, accountId: string) {
    for (const stub of h.vault.stubs.values()) expect(stub.putTokens).not.toHaveBeenCalled();
    const grants = await h.env.OAUTH_PROVIDER.listUserGrants(accountId);
    expect(grants.items).toHaveLength(0);
  }

  it("Adobe /ims/token/v3 500 → 502 page", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({
      token: () => new Response(JSON.stringify({ error: SECRET }), { status: 500 }),
      account: accountWithId(accountId),
    });
    const { res } = await runFlowToCallback(h);
    expect(res.status).toBe(502);
    expectHtmlSecurityHeaders(res);
    const html = await res.text();
    expect(html).not.toContain(SECRET);
    expect(html).toContain("Adobe");
    await expectNoSideEffects(h, accountId);
  });

  it("Adobe /ims/token/v3 400 (bad code) → 400 page", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({
      token: () => new Response(JSON.stringify({ error: "invalid_grant", error_description: SECRET }), { status: 400 }),
      account: accountWithId(accountId),
    });
    const { res } = await runFlowToCallback(h);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain(SECRET);
    await expectNoSideEffects(h, accountId);
  });

  it("token payload missing refresh_token or with invalid JSON → 502 page", async () => {
    for (const body of [JSON.stringify({ access_token: "a", expires_in: 1 }), `not json ${SECRET}`, JSON.stringify({ access_token: "", refresh_token: "r" })]) {
      const h = createHarness();
      const accountId = randomHex32();
      mockUpstream({ token: () => new Response(body, { status: 200 }), account: accountWithId(accountId) });
      const { res } = await runFlowToCallback(h);
      expect(res.status).toBe(502);
      expect(await res.text()).not.toContain(SECRET);
      await expectNoSideEffects(h, accountId);
      vi.restoreAllMocks();
    }
  });

  it("/v2/account 403 → friendly beta-user 403", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({ account: () => mockAdobeErrorResponse(403, { description: SECRET }) });
    const { res } = await runFlowToCallback(h);
    expect(res.status).toBe(403);
    expectHtmlSecurityHeaders(res);
    const html = await res.text();
    expect(html).toContain("beta user");
    expect(html).not.toContain(SECRET);
    await expectNoSideEffects(h, accountId);
  });

  it("/v2/account 500 → redacted 502", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({ account: () => mockAdobeErrorResponse(500, { description: SECRET }) });
    const { res } = await runFlowToCallback(h);
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain(SECRET);
    await expectNoSideEffects(h, accountId);
  });

  it("lapsed entitlement (status: free) → friendly 403", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({ account: accountWithId(accountId, { entitlement: { status: "free" } }) });
    const { res } = await runFlowToCallback(h);
    expect(res.status).toBe(403);
    expectHtmlSecurityHeaders(res);
    expect(await res.text()).toContain("active Lightroom subscription or trial");
    await expectNoSideEffects(h, accountId);
  });

  it("accepts trial entitlement case-insensitively", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({ account: accountWithId(accountId, { entitlement: { status: "TRIAL" } }) });
    const { res } = await runFlowToCallback(h);
    expect(res.status).toBe(302);
  });

  it("non-allowlisted email → 403 without tokens or grant", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({ account: accountWithId(accountId, { email: "bob@example.com" }) });
    const { res } = await runFlowToCallback(h);
    expect(res.status).toBe(403);
    expectHtmlSecurityHeaders(res);
    expect(await res.text()).toContain("bob@example.com is not allowed");
    await expectNoSideEffects(h, accountId);
  });

  it("empty ALLOWED_EMAILS fails closed at /callback", async () => {
    const h = createHarness({ allowedEmails: " , " });
    const accountId = randomHex32();
    mockUpstream({ account: accountWithId(accountId) });
    const { res } = await runFlowToCallback(h);
    expect(res.status).toBe(403);
    await expectNoSideEffects(h, accountId);
  });
});

// ---------------------------------------------------------------------------
// tokenExchangeCallback: 30d sliding / 365d absolute caps + Adobe session (AE2–AE4)
// ---------------------------------------------------------------------------

describe("tokenExchangeCallback", () => {
  const NOW = 1_900_000_000;

  function setup(session: SessionCheckResult | (() => Promise<SessionCheckResult>) = { status: "ok" }, allowedEmails = "alice@example.com") {
    vi.spyOn(Date, "now").mockReturnValue(NOW * 1000);
    const vault = createFakeVault(session);
    const fakeEnv = { ...baseEnv, ALLOWED_EMAILS: allowedEmails, LR_VAULT: vault.ns } as Env;
    const cb = createTokenExchangeCallback(fakeEnv);
    const accountId = randomHex32();
    const run = (ageSeconds: number, overrides: Partial<TokenExchangeCallbackOptions<Env>> = {}) =>
      cb({
        grantType: GrantType.REFRESH_TOKEN,
        clientId: "client",
        subjectClientId: "client",
        userId: accountId,
        grantId: "grant",
        scope: ["lightroom"],
        requestedScope: ["lightroom"],
        resource: `${ORIGIN}/mcp`,
        props: { accountId, email: "alice@example.com", grantCreatedAt: NOW - ageSeconds } satisfies Props,
        env: fakeEnv,
        ...overrides,
      });
    return { vault, run, accountId };
  }

  async function expectOAuthError(p: Promise<unknown>, code: string, status: number) {
    let caught: unknown;
    try {
      await p;
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(OAuthError);
    const err = caught as OAuthError;
    expect(err.code).toBe(code);
    expect(err.statusCode).toBe(status);
    return err;
  }

  it("returns a 30-day idle TTL for a fresh grant", async () => {
    const { run } = setup();
    expect(await run(0)).toEqual({ refreshTokenIdleTTL: 30 * DAY });
    expect(await run(100 * DAY)).toEqual({ refreshTokenIdleTTL: 30 * DAY });
  });

  it("clamps the idle TTL to 15 days at day 350", async () => {
    const { run } = setup();
    expect(await run(350 * DAY)).toEqual({ refreshTokenIdleTTL: 15 * DAY });
  });

  it("throws invalid_grant at day 365 (and when <60s remain) without touching LrVault", async () => {
    const { run, vault, accountId } = setup();
    const err = await expectOAuthError(run(365 * DAY), "invalid_grant", 400);
    expect(err.description).toContain("maximum lifetime");
    await expectOAuthError(run(365 * DAY - 30), "invalid_grant", 400);
    expect(vault.stubs.get(accountId)).toBeUndefined();
  });

  it("allows refresh with exactly 60s of absolute lifetime left", async () => {
    const { run } = setup();
    expect(await run(365 * DAY - 60)).toEqual({ refreshTokenIdleTTL: 60 });
  });

  it("recomputes 365-day remaining lifetime AFTER awaiting checkOrRefreshSession", async () => {
    let currentNow = NOW;
    vi.spyOn(Date, "now").mockImplementation(() => currentNow * 1000);
    const vault = createFakeVault(async () => {
      // Simulate 5 seconds elapsed during Adobe check
      currentNow += 5;
      return { status: "ok" };
    });
    const fakeEnv = { ...baseEnv, ALLOWED_EMAILS: "alice@example.com", LR_VAULT: vault.ns } as Env;
    const cb = createTokenExchangeCallback(fakeEnv);
    const accountId = randomHex32();
    const res = await cb({
      grantType: GrantType.REFRESH_TOKEN,
      clientId: "client",
      subjectClientId: "client",
      userId: accountId,
      grantId: "grant",
      scope: ["lightroom"],
      requestedScope: ["lightroom"],
      resource: `${ORIGIN}/mcp`,
      props: { accountId, email: "alice@example.com", grantCreatedAt: NOW - (365 * DAY - 120) } satisfies Props,
      env: fakeEnv,
    });
    expect(res).toEqual({ refreshTokenIdleTTL: 115 });
  });

  it("removed allowlist email → 403 access_denied without touching stored Adobe tokens", async () => {
    const { run, vault, accountId } = setup({ status: "ok" }, "carol@example.com");
    const err = await expectOAuthError(run(DAY), "access_denied", 403);
    expect(err.description).toBe("Account is not allowed to access this server.");
    expect(vault.raw.idFromName).not.toHaveBeenCalled();
    expect(vault.stubs.get(accountId)).toBeUndefined();
  });

  it("empty allowlist fails closed on refresh", async () => {
    const { run } = setup({ status: "ok" }, "");
    await expectOAuthError(run(DAY), "access_denied", 403);
  });

  it("dead Adobe session → invalid_grant", async () => {
    const { run, vault, accountId } = setup({ status: "reauth_required", reason: "invalid_grant" });
    const err = await expectOAuthError(run(DAY), "invalid_grant", 400);
    expect(err.description).toContain("Adobe session expired");
    expect(vault.raw.idFromName).toHaveBeenCalledWith(accountId);
  });

  it("transient Adobe outage → 503 temporarily_unavailable with Retry-After", async () => {
    const withRetry = setup({ status: "temporarily_unavailable", retryAfter: 120, reason: "adobe 503" });
    const err = await expectOAuthError(withRetry.run(DAY), "temporarily_unavailable", 503);
    expect(err.headers).toEqual({ "Retry-After": "120" });

    vi.restoreAllMocks();
    const noRetry = setup({ status: "temporarily_unavailable", reason: "adobe 429" });
    const err2 = await expectOAuthError(noRetry.run(DAY), "temporarily_unavailable", 503);
    expect(err2.headers).toEqual({ "Retry-After": "30" });
  });

  it("LrVault RPC failure → 503 (never revokes)", async () => {
    const { run } = setup(async () => {
      throw new Error("DO overloaded");
    });
    await expectOAuthError(run(DAY), "temporarily_unavailable", 503);
  });

  it("ignores authorization_code grants and rejects grants without valid props", async () => {
    const { run } = setup();
    expect(await run(0, { grantType: GrantType.AUTHORIZATION_CODE })).toBeUndefined();
    await expectOAuthError(run(0, { props: { email: "alice@example.com" } }), "invalid_grant", 400);
  });

  it("provider options: 30-day refresh TTLs, CIMD, private-use redirects, required scopes", () => {
    const opts = createOAuthProviderOptions(baseEnv, apiHandler, defaultHandler);
    expect(opts.refreshTokenTTL).toBe(30 * DAY);
    expect(opts.refreshTokenIdleTTL).toBe(30 * DAY);
    expect(opts.clientIdMetadataDocumentEnabled).toBe(true);
    expect(opts.allowPrivateUseRedirectUris).toBe(true);
    expect(opts.scopesSupported).toEqual(["lightroom:read", "lightroom:write", "lightroom"]);
    expect(opts.requiredScopes).toEqual(["lightroom:read"]);
    expect(opts.resourceMetadata).toEqual({
      resource: `${ORIGIN}/mcp`,
      resource_name: "Lightroom MCP",
      authorization_servers: [ORIGIN],
    });
    expect(opts.apiRoute).toBe("/mcp");
    expect(opts.tokenEndpoint).toBe("/oauth/token");
    expect(opts.clientRegistrationEndpoint).toBe("/oauth/register");
    expect(typeof opts.tokenExchangeCallback).toBe("function");
    expect(typeof opts.onError).toBe("function");
  });
});

describe("refresh through /oauth/token (integration)", () => {
  async function connected(h: Harness) {
    const accountId = randomHex32();
    mockUpstream({ account: accountWithId(accountId) });
    const flow = await runFlowToCallback(h);
    expect(flow.res.status).toBe(302);
    const tokens = await exchangeCode(h, flow);
    return { accountId, flow, tokens };
  }

  it("allowlist removal blocks refresh with 403 and restoring it resumes without re-auth (AE4)", async () => {
    const h = createHarness();
    const { accountId, flow, tokens } = await connected(h);
    const stub = h.vault.stubs.get(accountId)!;

    h.env.ALLOWED_EMAILS = "carol@example.com";
    const blocked = await refresh(h, flow.clientId, tokens.refresh_token);
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: string }).error).toBe("access_denied");
    expect(stub.markReauthRequired).not.toHaveBeenCalled();
    expect(stub.tokens?.refresh_token).toBe("ims-refresh-token-default");
    expect((await h.env.OAUTH_PROVIDER.listUserGrants(accountId)).items).toHaveLength(1);

    h.env.ALLOWED_EMAILS = "alice@example.com";
    const ok = await refresh(h, flow.clientId, tokens.refresh_token);
    expect(ok.status).toBe(200);
    const grants = await h.env.OAUTH_PROVIDER.listUserGrants(accountId);
    const now = Math.floor(Date.now() / 1000);
    expect(grants.items[0]!.expiresAt! - now).toBeGreaterThan(30 * DAY - 30);
  });

  it("dead Adobe session answers invalid_grant and revokes the MCP grant (AE2)", async () => {
    const h = createHarness();
    const { accountId, flow, tokens } = await connected(h);
    h.vault.setSession({ status: "reauth_required", reason: "invalid_grant" });
    const res = await refresh(h, flow.clientId, tokens.refresh_token);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
    expect((await h.env.OAUTH_PROVIDER.listUserGrants(accountId)).items).toHaveLength(0);
  });

  it("transient Adobe outage answers 503 + Retry-After and keeps the grant", async () => {
    const h = createHarness();
    const { accountId, flow, tokens } = await connected(h);
    h.vault.setSession({ status: "temporarily_unavailable", retryAfter: 45, reason: "adobe 502" });
    const res = await refresh(h, flow.clientId, tokens.refresh_token);
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("45");
    expect(((await res.json()) as { error: string }).error).toBe("temporarily_unavailable");
    expect((await h.env.OAUTH_PROVIDER.listUserGrants(accountId)).items).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Scheduled purge
// ---------------------------------------------------------------------------

describe("runScheduledPurge", () => {
  function result(cursor?: string) {
    return {
      grantsChecked: 100,
      grantsPurged: 1,
      tokensChecked: 0,
      tokensPurged: 0,
      done: cursor === undefined,
      ...(cursor ? { cursor } : {}),
    };
  }

  it("persists the cursor after each batch, caps at 3 batches, and clears it when the sweep completes", async () => {
    const henv = { ...baseEnv } as Env;
    await henv.OAUTH_KV.delete(PURGE_CURSOR_KEY);
    let n = 0;
    const purge = vi.fn(async () => result(`grants:c${++n}`));
    const provider: PurgeCapable = { purgeExpiredData: purge };

    const first = await runScheduledPurge(provider, henv);
    expect(purge).toHaveBeenCalledTimes(3);
    expect(purge.mock.calls[0]).toEqual([henv, { batchSize: 100 }]);
    expect(purge.mock.calls[1]).toEqual([henv, { batchSize: 100, cursor: "grants:c1" }]);
    expect(purge.mock.calls[2]).toEqual([henv, { batchSize: 100, cursor: "grants:c2" }]);
    expect(first).toMatchObject({ batches: 3, grantsPurged: 3, done: false, cursor: "grants:c3" });
    expect(await henv.OAUTH_KV.get(PURGE_CURSOR_KEY)).toBe("grants:c3");

    // Verify per-batch checkpointing: if batch 2 throws, batch 1's cursor is already saved in KV
    purge.mockReset();
    purge
      .mockResolvedValueOnce(result("tokens:t1"))
      .mockRejectedValueOnce(new Error("KV limit"));
    await expect(runScheduledPurge(provider, henv)).rejects.toThrow("KV limit");
    expect(await henv.OAUTH_KV.get(PURGE_CURSOR_KEY)).toBe("tokens:t1");

    purge.mockReset();
    purge.mockResolvedValueOnce(result());
    const second = await runScheduledPurge(provider, henv);
    expect(purge.mock.calls[0]).toEqual([henv, { batchSize: 100, cursor: "tokens:t1" }]);
    expect(second).toMatchObject({ batches: 1, done: true });
    expect(await henv.OAUTH_KV.get(PURGE_CURSOR_KEY)).toBeNull();
  });

  it("runs against the real provider and leaves no cursor after a complete sweep", async () => {
    const h = createHarness();
    await h.env.OAUTH_KV.delete(PURGE_CURSOR_KEY);
    const summary = await runScheduledPurge(h.provider, h.env);
    expect(summary.done).toBe(true);
    expect(await h.env.OAUTH_KV.get(PURGE_CURSOR_KEY)).toBeNull();
  });

  it("materializes implied lightroom:read in write-only grants so refresh can downscope to read-only", async () => {
    const h = createHarness();
    const accountId = randomHex32();
    mockUpstream({ account: accountWithId(accountId) });
    const flow = await runFlowToCallback(h, { scope: "lightroom:write" });
    expect(flow.res.status).toBe(302);
    const tokens = await exchangeCode(h, flow);
    expect(tokens.scope.split(" ").sort()).toEqual(["lightroom:read", "lightroom:write"]);

    // Downscope refresh to read-only must succeed instead of failing with invalid_scope.
    const refreshRes = await h.fetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: flow.clientId,
        refresh_token: tokens.refresh_token,
        scope: "lightroom:read",
      }),
    });
    expect(refreshRes.status).toBe(200);
    const narrowed = (await refreshRes.json()) as { access_token: string; scope: string };
    expect(narrowed.scope).toBe("lightroom:read");

    // Verify the narrowed token carries only read scope at /mcp.
    const mcp = await h.fetch("/mcp", { headers: { Authorization: `Bearer ${narrowed.access_token}` } });
    expect(mcp.status).toBe(200);
    const mcpBody = (await mcp.json()) as { auth: { scope: string[] } };
    expect(mcpBody.auth.scope).toEqual(["lightroom:read"]);
    expect(hasWriteScope(mcpBody.auth.scope)).toBe(false);
  });
});
