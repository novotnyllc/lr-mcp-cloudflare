import {
  createExecutionContext,
  createScheduledController,
  env,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PURGE_CURSOR_KEY } from "../src/auth/oauth.ts";
import { HTML_CSP } from "../src/auth/pages.ts";
import worker from "../src/index.ts";
import {
  ADOBE_IMS_ORIGIN,
  LIGHTROOM_API_ORIGIN,
  type Env,
} from "../src/types.ts";
import {
  lrJsonResponse,
  mockAdobeAccount,
  mockAdobeAlbum,
  mockAdobeAsset,
  mockAdobeCatalog,
  mockAdobePage,
  mockImsTokenResponse,
  TEST_IDS,
} from "./helpers/mock-adobe.ts";

const testEnv = env as unknown as Env;
const PUBLIC_ORIGIN = "https://lr.example.test";
const HOST = "lr.example.test";

const EXPECTED_TOOL_NAMES = [
  "get_account",
  "get_catalog",
  "list_albums",
  "get_album",
  "list_photos",
  "get_photo",
  "get_photos",
  "list_presets",
  "view_photos",
  "create_project_set",
  "create_project_album",
  "update_project_album",
  "add_photos_to_project_album",
  "delete_project_album",
  "request_export",
  "get_export",
  "get_develop_xmp",
  "set_develop_xmp",
  "import_photo",
] as const;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function randomHex32(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createPkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return { verifier, challenge: base64url(digest) };
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(res: Response): void {
    for (const raw of res.headers.getSetCookie()) {
      const [pair] = raw.split(";");
      const idx = pair!.indexOf("=");
      if (idx <= 0) continue;
      const name = pair!.slice(0, idx).trim();
      const value = pair!.slice(idx + 1).trim();
      if (!value || /max-age=0\b/i.test(raw)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

function mockFetch(
  handler: (
    url: URL,
    init: RequestInit | undefined,
    req: Request,
  ) => Response | Promise<Response>,
) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return await handler(new URL(req.url), init, req);
  });
}

async function parseJsonRpcResponse(res: Response): Promise<{
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
}> {
  const ct = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (ct.includes("application/json")) {
    return JSON.parse(text) as {
      result?: Record<string, unknown>;
      error?: Record<string, unknown>;
    };
  }
  if (ct.includes("text/event-stream")) {
    const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data:"));
    if (!dataLine) throw new Error(`No data line in SSE response: ${text}`);
    return JSON.parse(dataLine.slice(5).trim()) as {
      result?: Record<string, unknown>;
      error?: Record<string, unknown>;
    };
  }
  throw new Error(`Unexpected Content-Type ${ct}: ${text}`);
}

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const selfFetch: Fetcher = (input, init) => SELF.fetch(input, init);

function createWorkerFetch(envOverride: Env): Fetcher {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const ctx = createExecutionContext();
    const res = await worker.fetch(req, envOverride, ctx);
    await waitOnExecutionContext(ctx);
    return res;
  };
}

function buildMcpPost(
  accessToken: string,
  body: Record<string, unknown>,
  opts: {
    origin?: string | null;
    host?: string;
    accept?: string;
  } = {},
): Request {
  const headers = new Headers({
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: opts.accept ?? "application/json, text/event-stream",
    Host: opts.host ?? HOST,
  });
  if (opts.origin !== undefined && opts.origin !== null) {
    headers.set("Origin", opts.origin);
  }
  return new Request(`${PUBLIC_ORIGIN}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function callMcp(
  fetcher: Fetcher,
  accessToken: string,
  body: Record<string, unknown>,
  opts: { origin?: string | null; host?: string; accept?: string } = {},
): Promise<Response> {
  return fetcher(buildMcpPost(accessToken, body, opts));
}

interface ConnectedSession {
  accountId: string;
  clientId: string;
  redirectUri: string;
  accessToken: string;
  refreshToken: string;
  scope: string;
  consentRes: Response;
  consentHtml: string;
}

/**
 * Runs the complete HTTP OAuth 2.1 + CIMD + `cursor://` connect flow through
 * `SELF.fetch` against the real `src/index.ts` Worker.
 */
async function connectWithCimdCursor(opts: {
  accountId?: string;
  cimdUrl?: string;
  redirectUri?: string;
  scope?: string;
} = {}): Promise<ConnectedSession> {
  const accountId = opts.accountId ?? randomHex32();
  const cimdUrl = opts.cimdUrl ?? `https://cursor.example/oauth/${randomHex32().slice(0, 12)}.json`;
  const redirectUri = opts.redirectUri ?? "cursor://anysphere.cursor-mcp/oauth/callback";
  const scope = opts.scope ?? "lightroom";

  const { verifier, challenge } = await createPkce();
  const state = `state-${randomHex32().slice(0, 12)}`;

  const authorizeQuery = new URLSearchParams({
    response_type: "code",
    client_id: cimdUrl,
    redirect_uri: redirectUri,
    scope,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const consentRes = await SELF.fetch(`${PUBLIC_ORIGIN}/authorize?${authorizeQuery}`, {
    redirect: "manual",
  });
  const consentHtml = await consentRes.text();
  expect(consentRes.status).toBe(200);

  const jar = new CookieJar();
  jar.absorb(consentRes);
  const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)?.[1] ?? "";
  expect(handle).not.toBe("");

  const approveRes = await SELF.fetch(`${PUBLIC_ORIGIN}/authorize`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: jar.header(),
    },
    body: new URLSearchParams({ handle, decision: "approve" }),
    redirect: "manual",
  });
  expect(approveRes.status).toBe(302);
  jar.absorb(approveRes);

  const adobeLocation = new URL(approveRes.headers.get("Location")!);
  expect(`${adobeLocation.origin}${adobeLocation.pathname}`).toBe(
    `${ADOBE_IMS_ORIGIN}/ims/authorize/v2`,
  );
  const adobeState = adobeLocation.searchParams.get("state")!;
  expect(adobeState).toBeTruthy();

  const callbackRes = await SELF.fetch(
    `${PUBLIC_ORIGIN}/callback?${new URLSearchParams({
      code: "adobe-auth-code",
      state: adobeState,
    })}`,
    {
      headers: { Cookie: jar.header() },
      redirect: "manual",
    },
  );
  expect(callbackRes.status).toBe(302);

  const clientCallback = new URL(callbackRes.headers.get("Location")!);
  expect(clientCallback.href.startsWith(`${redirectUri}?`)).toBe(true);
  expect(clientCallback.searchParams.get("state")).toBe(state);
  const mcpCode = clientCallback.searchParams.get("code")!;
  expect(mcpCode).toBeTruthy();

  const tokenRes = await SELF.fetch(`${PUBLIC_ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: mcpCode,
      redirect_uri: redirectUri,
      client_id: cimdUrl,
      code_verifier: verifier,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as {
    access_token: string;
    refresh_token: string;
    scope: string;
  };
  expect(tokenJson.access_token).toBeTruthy();
  expect(tokenJson.refresh_token).toBeTruthy();

  return {
    accountId,
    clientId: cimdUrl,
    redirectUri,
    accessToken: tokenJson.access_token,
    refreshToken: tokenJson.refresh_token,
    scope: tokenJson.scope,
    consentRes,
    consentHtml,
  };
}

function cimdDocResponse(clientId: string, redirectUri: string, clientName = "Cursor"): Response {
  return Response.json({
    client_id: clientId,
    client_name: clientName,
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
}

// ---------------------------------------------------------------------------
// End-to-End Integration Suite (U7)
// ---------------------------------------------------------------------------

describe("End-to-end workerd Worker integration suite (U7)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. Full CIMD & cursor:// connect-to-tool-call flow (AE1)
  // -------------------------------------------------------------------------

  it("completes full CIMD & cursor:// OAuth discovery, consent, token exchange, and custom-domain MCP tool calls (AE1)", async () => {
    const accountId = randomHex32();
    const cimdUrl = `https://cursor.example/oauth/${randomHex32().slice(0, 10)}.json`;
    const cursorRedirect = "cursor://anysphere.cursor-mcp/oauth/callback";

    const folder = mockAdobeAlbum({
      id: TEST_IDS.projectSetId,
      subtype: "collection_set",
      payload: { name: "Trips" },
    });
    const album = mockAdobeAlbum({
      id: TEST_IDS.albumId,
      subtype: "collection",
      payload: { name: "Busan", parent: { id: TEST_IDS.projectSetId } },
    });
    const asset = mockAdobeAsset({ id: TEST_IDS.assetId1 });

    mockFetch((url, init, req) => {
      const method = (init?.method ?? req.method).toUpperCase();
      if (url.href === cimdUrl) {
        return cimdDocResponse(cimdUrl, cursorRedirect, "Cursor");
      }
      if (url.origin === ADOBE_IMS_ORIGIN && url.pathname === "/ims/token/v3") {
        return Response.json(
          mockImsTokenResponse({
            access_token: "adobe-access-ae1",
            refresh_token: "adobe-refresh-ae1",
            expires_in: 86400,
          }),
        );
      }
      if (url.origin === LIGHTROOM_API_ORIGIN) {
        if (url.pathname === "/v2/account") {
          return lrJsonResponse(mockAdobeAccount({ id: accountId, email: "alice@example.com" }));
        }
        if (url.pathname === "/v2/catalog") {
          return lrJsonResponse(mockAdobeCatalog());
        }
        if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/albums` && method === "GET") {
          return lrJsonResponse(mockAdobePage([folder, album]));
        }
        if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets` && method === "GET") {
          return lrJsonResponse(mockAdobePage([asset]));
        }
      }
      return new Response(`Unhandled fetch: ${method} ${url.href}`, { status: 404 });
    });

    // Step 1: Unauthenticated POST /mcp -> 401 + WWW-Authenticate (resource_metadata + scope="lightroom:read")
    const unauth = await SELF.fetch(`${PUBLIC_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Origin: "https://claude.ai",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauth.status).toBe(401);
    const wwwAuth = unauth.headers.get("WWW-Authenticate") ?? "";
    expect(wwwAuth).toContain(
      `resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(wwwAuth).toContain('scope="lightroom:read"');

    // Step 2: RFC 9728 Protected Resource Metadata + RFC 8414 Authorization Server Metadata
    const prmRes = await SELF.fetch(`${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as Record<string, unknown>;
    expect(prm.resource).toBe(`${PUBLIC_ORIGIN}/mcp`);
    expect(prm.resource_name).toBe("Lightroom MCP");
    expect(prm.scopes_supported).toEqual(["lightroom:read"]);
    expect(prm.authorization_servers).toEqual([PUBLIC_ORIGIN]);

    const asRes = await SELF.fetch(`${PUBLIC_ORIGIN}/.well-known/oauth-authorization-server`);
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as Record<string, unknown>;
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
    expect(asMeta.scopes_supported).toEqual(["lightroom:read", "lightroom:write", "lightroom"]);
    expect(asMeta.authorization_endpoint).toBe(`${PUBLIC_ORIGIN}/authorize`);
    expect(asMeta.token_endpoint).toBe(`${PUBLIC_ORIGIN}/oauth/token`);

    // Step 3: Full CIMD + cursor:// consent, approve, /callback, and /oauth/token exchange
    const session = await connectWithCimdCursor({
      accountId,
      cimdUrl,
      redirectUri: cursorRedirect,
    });
    expect(session.scope).toBe("lightroom");

    // Verify consent HTML security headers & expanded read/project/XMP/import disclosure
    expect(session.consentRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(session.consentRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(session.consentRes.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(session.consentRes.headers.get("Cache-Control")).toBe("no-store");
    expect(session.consentRes.headers.get("Content-Security-Policy")).toBe(
      HTML_CSP.replace("form-action 'self';", "form-action 'self' https: cursor:;"),
    );
    expect(session.consentHtml).toContain("verified domain: <strong>cursor.example</strong>");
    expect(session.consentHtml).toContain("Read your entire Lightroom cloud catalog");
    expect(session.consentHtml).toContain("Create, update and delete project albums");
    expect(session.consentHtml).toContain("Overwrite develop (XMP) settings");
    expect(session.consentHtml).toContain("Import new photos into your catalog");
    expect(session.consentHtml).toContain(
      "does not let this app delete photos, remove photos from albums",
    );

    // Step 4: Authenticated POST /mcp with Origin: https://claude.ai and custom-domain Host
    const initRes = await callMcp(
      selfFetch,
      session.accessToken,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "claude-web", version: "1.0.0" },
        },
      },
      { origin: "https://claude.ai", host: HOST },
    );
    expect(initRes.status).toBe(200);
    const initRpc = await parseJsonRpcResponse(initRes);
    const serverInfo = (initRpc.result as { serverInfo: { name: string; title: string } })
      .serverInfo;
    expect(serverInfo.name).toBe("lightroom");
    expect(serverInfo.title).toBe("Lightroom MCP");

    const listToolsRes = await callMcp(
      selfFetch,
      session.accessToken,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { origin: "https://claude.ai", host: HOST },
    );
    expect(listToolsRes.status).toBe(200);
    const toolsRpc = await parseJsonRpcResponse(listToolsRes);
    const toolNames = ((toolsRpc.result as { tools: Array<{ name: string }> }).tools).map(
      (t) => t.name,
    );
    expect(toolNames).toHaveLength(19);
    expect(new Set(toolNames)).toEqual(new Set(EXPECTED_TOOL_NAMES));
    expect(toolNames.some((n) => n.startsWith("lr_"))).toBe(false);

    const albumsRes = await callMcp(
      selfFetch,
      session.accessToken,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_albums", arguments: { query: "busan" } },
      },
      { origin: "https://claude.ai", host: HOST },
    );
    expect(albumsRes.status).toBe(200);
    const albumsRpc = await parseJsonRpcResponse(albumsRes);
    const albumsOut = (
      albumsRpc.result as {
        structuredContent: { albums: Array<{ id: string; path: string }>; total_returned: number };
      }
    ).structuredContent;
    expect(albumsOut.total_returned).toBe(1);
    expect(albumsOut.albums[0].id).toBe(TEST_IDS.albumId);
    expect(albumsOut.albums[0].path).toBe("Trips / Busan");

    const photosRes = await callMcp(
      selfFetch,
      session.accessToken,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "list_photos", arguments: { limit: 10 } },
      },
      { origin: "https://claude.ai", host: HOST },
    );
    expect(photosRes.status).toBe(200);
    const photosRpc = await parseJsonRpcResponse(photosRes);
    const photosOut = (
      photosRpc.result as {
        structuredContent: { items: Array<{ id: string }>; total_returned: number };
      }
    ).structuredContent;
    expect(photosOut.total_returned).toBe(1);
    expect(photosOut.items[0].id).toBe(TEST_IDS.assetId1);

    // Step 5: Origin: null is rejected with 403 (AE1)
    const nullOriginRes = await callMcp(
      selfFetch,
      session.accessToken,
      { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
      { origin: "null", host: HOST },
    );
    expect(nullOriginRes.status).toBe(403);
  });

  // -------------------------------------------------------------------------
  // 2. Mid-session invalid_grant full non-looping cycle (AE2)
  // -------------------------------------------------------------------------

  it("breaks mid-session Adobe invalid_grant loops cleanly across /mcp 401 -> /oauth/token revocation (AE2)", async () => {
    const accountId = randomHex32();
    const cimdUrl = `https://claude.example/oauth/${randomHex32().slice(0, 10)}.json`;
    const redirectUri = "https://claude.example/oauth/callback";
    let adobeRevoked = false;
    let upstreamCallsAfterRevoke = 0;
    let trackingPostRevoke = false;

    mockFetch((url, init, req) => {
      if (url.href === cimdUrl) return cimdDocResponse(cimdUrl, redirectUri, "Claude");
      if (url.origin === ADOBE_IMS_ORIGIN && url.pathname === "/ims/token/v3") {
        if (trackingPostRevoke) upstreamCallsAfterRevoke += 1;
        const bodyText = typeof init?.body === "string" ? init.body : "";
        if (adobeRevoked || bodyText.includes("grant_type=refresh_token")) {
          return Response.json(
            { error: "invalid_grant", error_description: "Refresh token was revoked by user" },
            { status: 400 },
          );
        }
        return Response.json(
          mockImsTokenResponse({
            access_token: "adobe-access-live",
            refresh_token: "adobe-refresh-live",
            expires_in: 86400,
          }),
        );
      }
      if (url.origin === LIGHTROOM_API_ORIGIN && url.pathname === "/v2/account") {
        if (trackingPostRevoke) upstreamCallsAfterRevoke += 1;
        if (adobeRevoked) {
          return new Response("Unauthorized", { status: 401 });
        }
        return lrJsonResponse(mockAdobeAccount({ id: accountId, email: "alice@example.com" }));
      }
      return new Response(`Unhandled: ${req.method} ${url.href}`, { status: 404 });
    });

    const session = await connectWithCimdCursor({ accountId, cimdUrl, redirectUri });

    // Confirm valid session works before upstream revocation
    const okBefore = await callMcp(
      selfFetch,
      session.accessToken,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_account", arguments: {} },
      },
      { origin: "https://claude.ai", accept: "application/json, text/event-stream" },
    );
    expect(okBefore.status).toBe(200);

    // Revoke upstream Adobe session mid-flight
    adobeRevoked = true;

    // 1. POST /mcp (tools/call with standard Accept header) returns HTTP 401 + RFC 9728 WWW-Authenticate
    const reauthRes = await callMcp(
      selfFetch,
      session.accessToken,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_account", arguments: {} },
      },
      { origin: "https://claude.ai", accept: "application/json, text/event-stream" },
    );
    expect(reauthRes.status).toBe(401);
    expect(reauthRes.headers.get("Content-Type")).toContain("application/json");
    const wwwAuth = reauthRes.headers.get("WWW-Authenticate") ?? "";
    expect(wwwAuth).toContain('Bearer realm="OAuth"');
    expect(wwwAuth).toContain('error="invalid_token"');
    expect(wwwAuth).toContain(
      `resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(wwwAuth).toContain('scope="lightroom:read"');
    expect(reauthRes.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");

    // 2. Client follows up with POST /oauth/token (grant_type=refresh_token) -> 400 invalid_grant + grant revoked
    const refreshRes = await SELF.fetch(`${PUBLIC_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: session.refreshToken,
        client_id: session.clientId,
      }),
    });
    expect(refreshRes.status).toBe(400);
    const refreshErr = (await refreshRes.json()) as { error: string };
    expect(refreshErr.error).toBe("invalid_grant");

    // 3. Old MCP access token is now revoked and rejected cleanly (no loop, zero Adobe calls)
    trackingPostRevoke = true;
    const retryMcp = await callMcp(
      selfFetch,
      session.accessToken,
      { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
      { origin: "https://claude.ai" },
    );
    expect(retryMcp.status).toBe(401);

    // Retrying the revoked refresh token also fails cleanly with invalid_grant
    const retryRefresh = await SELF.fetch(`${PUBLIC_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: session.refreshToken,
        client_id: session.clientId,
      }),
    });
    expect(retryRefresh.status).toBe(400);
    expect(((await retryRefresh.json()) as { error: string }).error).toBe("invalid_grant");
    expect(upstreamCallsAfterRevoke).toBe(0);
  });

  // -------------------------------------------------------------------------
  // 3. Transient Adobe 503 resilience
  // -------------------------------------------------------------------------

  it("preserves MCP grant on transient Adobe 503 with Retry-After and recovers cleanly once Adobe returns 200", async () => {
    const accountId = randomHex32();
    const cimdUrl = `https://client.example/oauth/${randomHex32().slice(0, 10)}.json`;
    const redirectUri = "https://client.example/cb";
    let imsOutage = false;

    mockFetch((url, init, req) => {
      if (url.href === cimdUrl) return cimdDocResponse(cimdUrl, redirectUri, "Test Client");
      if (url.origin === ADOBE_IMS_ORIGIN && url.pathname === "/ims/token/v3") {
        const rawBody = init?.body ? String(init.body) : "";
        if (rawBody.includes("grant_type=authorization_code")) {
          // expires_in: 60 puts the Adobe token inside LrVault's 300s proactive refresh window
          return Response.json(
            mockImsTokenResponse({
              access_token: "adobe-short-lived",
              refresh_token: "adobe-refresh-transient",
              expires_in: 60,
            }),
          );
        }
        if (imsOutage) {
          return new Response("Service Unavailable", {
            status: 503,
            headers: { "Retry-After": "45" },
          });
        }
        return Response.json(
          mockImsTokenResponse({
            access_token: "adobe-recovered-token",
            refresh_token: "adobe-recovered-refresh",
            expires_in: 86400,
          }),
        );
      }
      if (url.origin === LIGHTROOM_API_ORIGIN && url.pathname === "/v2/account") {
        return lrJsonResponse(mockAdobeAccount({ id: accountId, email: "alice@example.com" }));
      }
      return new Response(`Unhandled: ${req.method} ${url.href}`, { status: 404 });
    });

    const session = await connectWithCimdCursor({ accountId, cimdUrl, redirectUri });

    // Trigger transient Adobe 503 outage: /mcp surfaces retryable tool error (NOT 401),
    // and /oauth/token returns 503 + Retry-After without revoking the MCP grant
    imsOutage = true;
    const outageMcp = await callMcp(
      selfFetch,
      session.accessToken,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_account", arguments: {} },
      },
      { origin: "https://claude.ai" },
    );
    expect(outageMcp.status).toBe(200);
    const outageMcpRpc = await parseJsonRpcResponse(outageMcp);
    expect((outageMcpRpc.result as { isError?: boolean }).isError).toBe(true);

    const outageRes = await SELF.fetch(`${PUBLIC_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: session.refreshToken,
        client_id: session.clientId,
      }),
    });
    expect(outageRes.status).toBe(503);
    expect(outageRes.headers.get("Retry-After")).toBe("45");
    expect(((await outageRes.json()) as { error: string }).error).toBe("temporarily_unavailable");

    // Adobe IMS recovers: the SAME MCP refresh token succeeds without re-auth
    imsOutage = false;
    const recoveredRes = await SELF.fetch(`${PUBLIC_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: session.refreshToken,
        client_id: session.clientId,
      }),
    });
    expect(recoveredRes.status).toBe(200);
    const recoveredTokens = (await recoveredRes.json()) as {
      access_token: string;
      refresh_token: string;
    };

    // Subsequent get_account tool call succeeds cleanly with the recovered session
    const accountRes = await callMcp(
      selfFetch,
      recoveredTokens.access_token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_account", arguments: {} },
      },
      { origin: "https://claude.ai" },
    );
    expect(accountRes.status).toBe(200);
    const accountRpc = await parseJsonRpcResponse(accountRes);
    const accountOut = (
      accountRpc.result as { structuredContent: { account: { id: string; email: string } } }
    ).structuredContent;
    expect(accountOut.account.id).toBe(accountId);
    expect(accountOut.account.email).toBe("alice@example.com");
  });

  // -------------------------------------------------------------------------
  // 4. 5-way concurrent refresh coalescing across full Worker stack (AE3)
  // -------------------------------------------------------------------------

  it("coalesces 5 simultaneous POST /mcp tools/call requests into exactly 1 Adobe IMS refresh (AE3)", async () => {
    const accountId = randomHex32();
    const cimdUrl = `https://client.example/oauth/${randomHex32().slice(0, 10)}.json`;
    const redirectUri = "https://client.example/cb";

    let refreshCalls = 0;
    const seenBearerTokens: string[] = [];

    mockFetch(async (url, init, req) => {
      if (url.href === cimdUrl) return cimdDocResponse(cimdUrl, redirectUri, "Concurrent Client");
      if (url.origin === ADOBE_IMS_ORIGIN && url.pathname === "/ims/token/v3") {
        const rawBody = init?.body ? String(init.body) : "";
        if (rawBody.includes("grant_type=authorization_code")) {
          // Expiring token (within 300s proactive refresh buffer)
          return Response.json(
            mockImsTokenResponse({
              access_token: "adobe-expiring-token",
              refresh_token: "adobe-refresh-initial",
              expires_in: 60,
            }),
          );
        }
        refreshCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        return Response.json(
          mockImsTokenResponse({
            access_token: "adobe-rotated-5way-token",
            refresh_token: "adobe-rotated-5way-refresh",
            expires_in: 86400,
          }),
        );
      }
      if (url.origin === LIGHTROOM_API_ORIGIN && url.pathname === "/v2/account") {
        const auth = req.headers.get("Authorization") ?? "";
        if (auth) seenBearerTokens.push(auth);
        return lrJsonResponse(mockAdobeAccount({ id: accountId, email: "alice@example.com" }));
      }
      return new Response(`Unhandled: ${req.method} ${url.href}`, { status: 404 });
    });

    const session = await connectWithCimdCursor({ accountId, cimdUrl, redirectUri });
    // Clear the /callback account fetch from seenBearerTokens before measuring the 5 concurrent calls
    seenBearerTokens.length = 0;

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        callMcp(
          selfFetch,
          session.accessToken,
          {
            jsonrpc: "2.0",
            id: idx + 1,
            method: "tools/call",
            params: { name: "get_account", arguments: {} },
          },
          { origin: "https://claude.ai" },
        ),
      ),
    );

    expect(refreshCalls).toBe(1);
    for (const res of responses) {
      expect(res.status).toBe(200);
      const rpc = await parseJsonRpcResponse(res);
      const out = (
        rpc.result as { structuredContent: { account: { id: string; email: string } } }
      ).structuredContent;
      expect(out.account.id).toBe(accountId);
      expect(out.account.email).toBe("alice@example.com");
    }
    expect(seenBearerTokens).toHaveLength(5);
    expect(seenBearerTokens.every((h) => h === "Bearer adobe-rotated-5way-token")).toBe(true);

    // A 6th call reuses the persisted rotated token with zero additional Adobe IMS refreshes
    const sixth = await callMcp(
      selfFetch,
      session.accessToken,
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "get_account", arguments: {} },
      },
      { origin: "https://claude.ai" },
    );
    expect(sixth.status).toBe(200);
    expect(refreshCalls).toBe(1);
    expect(seenBearerTokens).toHaveLength(6);
    expect(seenBearerTokens[5]).toBe("Bearer adobe-rotated-5way-token");
  });

  // -------------------------------------------------------------------------
  // 5. Allowlist removal & restoration across all 4 surfaces (AE4)
  // -------------------------------------------------------------------------

  it("blocks /mcp, /oauth/token, /download/:token, and /upload/:token with 403 on allowlist removal and resumes immediately on restore (AE4)", async () => {
    const accountId = randomHex32();
    const cimdUrl = `https://client.example/oauth/${randomHex32().slice(0, 10)}.json`;
    const redirectUri = "https://client.example/cb";
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

    let upstreamCallsWhileBlocked = 0;
    let isBlockedPhase = false;

    mockFetch((url, init, req) => {
      const method = (init?.method ?? req.method).toUpperCase();
      if (url.href === cimdUrl) return cimdDocResponse(cimdUrl, redirectUri, "Allowlist Client");
      if (url.origin === ADOBE_IMS_ORIGIN && url.pathname === "/ims/token/v3") {
        if (isBlockedPhase) upstreamCallsWhileBlocked += 1;
        return Response.json(
          mockImsTokenResponse({
            access_token: "adobe-allowlist-token",
            refresh_token: "adobe-allowlist-refresh",
            expires_in: 86400,
          }),
        );
      }
      if (url.origin === LIGHTROOM_API_ORIGIN) {
        if (isBlockedPhase) upstreamCallsWhileBlocked += 1;
        if (url.pathname === "/v2/account") {
          return lrJsonResponse(mockAdobeAccount({ id: accountId, email: "alice@example.com" }));
        }
        if (url.pathname === "/v2/catalog") {
          return lrJsonResponse(mockAdobeCatalog());
        }
        if (
          url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/renditions` &&
          method === "POST"
        ) {
          return new Response(null, { status: 202 });
        }
        if (
          url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/renditions/2560` &&
          method === "GET"
        ) {
          return new Response(jpegBytes.slice(), {
            status: 200,
            headers: { "Content-Type": "image/jpeg", "Content-Length": String(jpegBytes.byteLength) },
          });
        }
        if (
          /^\/v2\/catalogs\/[a-f0-9]{32}\/assets\/[a-f0-9]{32}$/.test(url.pathname) &&
          method === "PUT"
        ) {
          return new Response(null, { status: 201 });
        }
        if (
          /^\/v2\/catalogs\/[a-f0-9]{32}\/assets\/[a-f0-9]{32}\/master$/.test(url.pathname) &&
          method === "PUT"
        ) {
          return new Response(null, { status: 200 });
        }
      }
      return new Response(`Unhandled: ${method} ${url.href}`, { status: 404 });
    });

    // Establish real OAuth session + obtain real signed /download/:token and /upload/:token URLs
    const session = await connectWithCimdCursor({ accountId, cimdUrl, redirectUri });

    const exportRes = await callMcp(selfFetch, session.accessToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "request_export", arguments: { asset_id: TEST_IDS.assetId1, kind: "2560" } },
    });
    expect(exportRes.status).toBe(200);
    const downloadUrl = (
      (await parseJsonRpcResponse(exportRes)).result as {
        structuredContent: { download_url: string };
      }
    ).structuredContent.download_url;
    expect(downloadUrl).toMatch(/^https:\/\/lr\.example\.test\/download\//);

    const uploadSessionRes = await callMcp(selfFetch, session.accessToken, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "import_photo",
        arguments: {
          mode: "upload_session",
          filename: "allowlist-test.jpg",
          content_type: "image/jpeg",
        },
      },
    });
    expect(uploadSessionRes.status).toBe(200);
    const uploadUrl = (
      (await parseJsonRpcResponse(uploadSessionRes)).result as {
        structuredContent: { upload_url: string };
      }
    ).structuredContent.upload_url;
    expect(uploadUrl).toMatch(/^https:\/\/lr\.example\.test\/upload\//);

    // Phase 1: Remove alice@example.com from ALLOWED_EMAILS -> 403 across all 4 surfaces
    const restrictedFetch = createWorkerFetch({
      ...testEnv,
      ALLOWED_EMAILS: "bob@example.com",
    });
    isBlockedPhase = true;

    const blockedMcp = await callMcp(restrictedFetch, session.accessToken, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_account", arguments: {} },
    });
    expect(blockedMcp.status).toBe(403);

    const blockedRefresh = await restrictedFetch(`${PUBLIC_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: session.refreshToken,
        client_id: session.clientId,
      }),
    });
    expect(blockedRefresh.status).toBe(403);
    expect(((await blockedRefresh.json()) as { error: string }).error).toBe("access_denied");

    const blockedDownload = await restrictedFetch(downloadUrl, { method: "GET" });
    expect(blockedDownload.status).toBe(403);

    const blockedUpload = await restrictedFetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Length": String(jpegBytes.byteLength),
      },
      body: jpegBytes.slice(),
    });
    expect(blockedUpload.status).toBe(403);

    // Also verify empty/whitespace ALLOWED_EMAILS fails closed on /mcp
    const emptyAllowlistFetch = createWorkerFetch({ ...testEnv, ALLOWED_EMAILS: " , " });
    const emptyBlocked = await callMcp(emptyAllowlistFetch, session.accessToken, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/list",
      params: {},
    });
    expect(emptyBlocked.status).toBe(403);

    // Zero upstream Adobe calls made while blocked, and LrVault token intact
    expect(upstreamCallsWhileBlocked).toBe(0);
    const vaultStub = testEnv.LR_VAULT.get(testEnv.LR_VAULT.idFromName(accountId));
    expect(await vaultStub.getAccessToken()).toBe("adobe-allowlist-token");

    // Phase 2: Restore alice@example.com -> all 4 surfaces resume immediately without re-auth
    isBlockedPhase = false;

    const restoredMcp = await callMcp(selfFetch, session.accessToken, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "get_account", arguments: {} },
    });
    expect(restoredMcp.status).toBe(200);

    const restoredRefresh = await SELF.fetch(`${PUBLIC_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: session.refreshToken,
        client_id: session.clientId,
      }),
    });
    expect(restoredRefresh.status).toBe(200);

    const restoredDownload = await SELF.fetch(downloadUrl, { method: "GET" });
    expect(restoredDownload.status).toBe(200);
    expect(new Uint8Array(await restoredDownload.arrayBuffer())).toEqual(jpegBytes);

    const restoredUpload = await SELF.fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Length": String(jpegBytes.byteLength),
      },
      body: jpegBytes.slice(),
    });
    expect(restoredUpload.status).toBe(200);
    expect(((await restoredUpload.json()) as { status: string }).status).toBe("uploaded");
  });

  // -------------------------------------------------------------------------
  // 6. End-to-end streaming export & upload transfers + SSRF rejection (AE7, AE8)
  // -------------------------------------------------------------------------

  it(
    "streams async C2PA export downloads, defers upload_session asset creation until PUT /upload/:token, and rejects SSRF source_url without orphans (AE7, AE8)",
    async () => {
      const accountId = randomHex32();
      const cimdUrl = `https://client.example/oauth/${randomHex32().slice(0, 10)}.json`;
      const redirectUri = "https://client.example/cb";

      const exportJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x16, 0x45, 0x78, 0x69, 0x66, 0xff, 0xd9]);
      const uploadJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0x04, 0xff, 0xd9]);

      let exportReady = false;
      const lrWriteEvents: string[] = [];
      let uploadedMasterBytes: Uint8Array | null = null;
      let selfOriginFetched = false;

      mockFetch(async (url, init, req) => {
        const method = (init?.method ?? req.method).toUpperCase();
        if (url.href === cimdUrl) return cimdDocResponse(cimdUrl, redirectUri, "Transfer Client");
        if (url.origin === ADOBE_IMS_ORIGIN && url.pathname === "/ims/token/v3") {
          return Response.json(
            mockImsTokenResponse({
              access_token: "adobe-transfer-token",
              refresh_token: "adobe-transfer-refresh",
              expires_in: 86400,
            }),
          );
        }
        if (url.origin === PUBLIC_ORIGIN) {
          selfOriginFetched = true;
          return new Response("should never self-fetch", { status: 500 });
        }
        if (url.origin === "https://photos.example" && url.pathname === "/downgrade.jpg") {
          return new Response(null, {
            status: 302,
            headers: { Location: "http://photos.example/insecure.jpg" },
          });
        }
        if (url.origin === LIGHTROOM_API_ORIGIN) {
          if (url.pathname === "/v2/account") {
            return lrJsonResponse(mockAdobeAccount({ id: accountId, email: "alice@example.com" }));
          }
          if (url.pathname === "/v2/catalog") {
            return lrJsonResponse(mockAdobeCatalog());
          }
          if (
            url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/exports` &&
            method === "POST"
          ) {
            return lrJsonResponse({ id: "c2pa-exp-9001" }, 202);
          }
          if (
            url.pathname ===
              `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/exports/c2pa-exp-9001` &&
            method === "GET"
          ) {
            if (!exportReady) {
              return new Response("Not ready yet", { status: 404 });
            }
            return new Response(exportJpeg.slice(), {
              status: 200,
              headers: {
                "Content-Type": "image/jpeg",
                "Content-Length": String(exportJpeg.byteLength),
              },
            });
          }
          if (
            /^\/v2\/catalogs\/[a-f0-9]{32}\/assets\/[a-f0-9]{32}$/.test(url.pathname) &&
            method === "PUT"
          ) {
            lrWriteEvents.push(`PUT ${url.pathname}`);
            return new Response(null, { status: 201 });
          }
          if (
            /^\/v2\/catalogs\/[a-f0-9]{32}\/assets\/[a-f0-9]{32}\/master$/.test(url.pathname) &&
            method === "PUT"
          ) {
            lrWriteEvents.push(`PUT ${url.pathname}`);
            uploadedMasterBytes = new Uint8Array(await req.arrayBuffer());
            return new Response(null, { status: 200 });
          }
        }
        return new Response(`Unhandled: ${method} ${url.href}`, { status: 404 });
      });

      const session = await connectWithCimdCursor({ accountId, cimdUrl, redirectUri });

      // (a) request_export -> pending -> get_export -> ready -> GET /download/:token streams JPEG
      const reqExportRes = await callMcp(selfFetch, session.accessToken, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "request_export",
          arguments: {
            asset_id: TEST_IDS.assetId1,
            kind: "c2pa_export",
            long_side: "4096",
            include_actions: true,
          },
        },
      });
      expect(reqExportRes.status).toBe(200);
      const reqExportOut = (
        (await parseJsonRpcResponse(reqExportRes)).result as {
          structuredContent: { status: string; export_handle: string; download_url?: string };
        }
      ).structuredContent;
      expect(reqExportOut.status).toBe("pending");
      expect(reqExportOut.export_handle).toBeTruthy();
      expect(reqExportOut.download_url).toBeUndefined();

      exportReady = true;

      const getExportRes = await callMcp(selfFetch, session.accessToken, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "get_export",
          arguments: { export_handle: reqExportOut.export_handle, filename: "harbour-c2pa.jpg" },
        },
      });
      expect(getExportRes.status).toBe(200);
      const getExportOut = (
        (await parseJsonRpcResponse(getExportRes)).result as {
          structuredContent: { status: string; download_url: string };
        }
      ).structuredContent;
      expect(getExportOut.status).toBe("ready");
      expect(getExportOut.download_url).toMatch(/^https:\/\/lr\.example\.test\/download\//);

      const downloadRes = await SELF.fetch(getExportOut.download_url);
      expect(downloadRes.status).toBe(200);
      expect(downloadRes.headers.get("Content-Type")).toBe("image/jpeg");
      expect(downloadRes.headers.get("Cache-Control")).toBe("private, no-store");
      expect(downloadRes.headers.get("Content-Disposition")).toBe(
        'attachment; filename="harbour-c2pa.jpg"',
      );
      expect(downloadRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(new Uint8Array(await downloadRes.arrayBuffer())).toEqual(exportJpeg);

      // Forged download token is rejected at the edge with 403
      const forgedDownload = await SELF.fetch(`${PUBLIC_ORIGIN}/download/forged-token-payload.sig`);
      expect(forgedDownload.status).toBe(403);

      // (b) import_photo (upload_session) defers PUT /assets/{id} until PUT /upload/:token arrives
      const uploadInitRes = await callMcp(selfFetch, session.accessToken, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "import_photo",
          arguments: {
            mode: "upload_session",
            filename: "busan-sunset.jpg",
            content_type: "image/jpeg",
          },
        },
      });
      expect(uploadInitRes.status).toBe(200);
      const uploadInitOut = (
        (await parseJsonRpcResponse(uploadInitRes)).result as {
          structuredContent: {
            status: string;
            asset_id: string;
            upload_url: string;
            max_chunk_bytes: number;
          };
        }
      ).structuredContent;
      expect(uploadInitOut.status).toBe("upload_ready");
      expect(uploadInitOut.asset_id).toMatch(/^[a-f0-9]{32}$/);
      expect(uploadInitOut.upload_url).toMatch(/^https:\/\/lr\.example\.test\/upload\//);
      expect(uploadInitOut.max_chunk_bytes).toBe(95 * 1024 * 1024);

      // Zero asset creation calls happened before the upload bytes arrived!
      expect(lrWriteEvents).toEqual([]);

      const uploadPutRes = await SELF.fetch(uploadInitOut.upload_url, {
        method: "PUT",
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": String(uploadJpeg.byteLength),
        },
        body: uploadJpeg.slice(),
      });
      expect(uploadPutRes.status).toBe(200);
      const uploadPutJson = (await uploadPutRes.json()) as {
        status: string;
        asset_id: string;
        complete: boolean;
      };
      expect(uploadPutJson).toEqual({
        status: "uploaded",
        asset_id: uploadInitOut.asset_id,
        complete: true,
      });

      const assetPath = `/v2/catalogs/${TEST_IDS.catalogId}/assets/${uploadInitOut.asset_id}`;
      expect(lrWriteEvents).toEqual([`PUT ${assetPath}`, `PUT ${assetPath}/master`]);
      expect(uploadedMasterBytes).toEqual(uploadJpeg);

      // (c) import_photo (source_url) rejects HTTP redirect downgrade & PUBLIC_ORIGIN self-fetch without creating an orphan asset
      lrWriteEvents.length = 0;

      const downgradeRes = await callMcp(selfFetch, session.accessToken, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "import_photo",
          arguments: {
            mode: "source_url",
            source_url: "https://photos.example/downgrade.jpg",
            filename: "downgrade.jpg",
          },
        },
      });
      expect(downgradeRes.status).toBe(200);
      const downgradeOut = (
        (await parseJsonRpcResponse(downgradeRes)).result as {
          structuredContent: { status: string };
        }
      ).structuredContent;
      expect(downgradeOut.status).toBe("rejected");

      const selfFetchRes = await callMcp(selfFetch, session.accessToken, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "import_photo",
          arguments: {
            mode: "source_url",
            source_url: `${PUBLIC_ORIGIN}/icon.png`,
            filename: "icon.png",
          },
        },
      });
      expect(selfFetchRes.status).toBe(200);
      const selfFetchOut = (
        (await parseJsonRpcResponse(selfFetchRes)).result as {
          structuredContent: { status: string };
        }
      ).structuredContent;
      expect(selfFetchOut.status).toBe("rejected");

      expect(selfOriginFetched).toBe(false);
      expect(lrWriteEvents).toEqual([]);
    },
    15_000,
  );

  // -------------------------------------------------------------------------
  // 7. Scheduled KV purge (scheduled handler)
  // -------------------------------------------------------------------------

  it("executes exported scheduled() KV purge handler cleanly without throwing", async () => {
    const controller = createScheduledController({
      scheduledTime: Date.now(),
      cron: "0 3 * * *",
    });

    await expect(worker.scheduled(controller, testEnv)).resolves.toBeUndefined();

    // After a complete sweep, no stale cursor remains in OAUTH_KV
    expect(await testEnv.OAUTH_KV.get(PURGE_CURSOR_KEY)).toBeNull();
  });

  // -------------------------------------------------------------------------
  // 8. End-to-end MCP 2026-07-28 incremental scope step-up & stateless confirmation
  // -------------------------------------------------------------------------

  it("supports end-to-end 2026-07-28 cacheHints, incremental scope step-up, progress SSE, and two-round confirmation", async () => {
    const accountId = randomHex32();
    const cimdUrl = `https://modern.example/oauth/${randomHex32().slice(0, 10)}.json`;
    const redirectUri = "https://modern.example/oauth/callback";
    let deleteCalls = 0;

    mockFetch((url, init, req) => {
      const method = (init?.method ?? req.method).toUpperCase();
      if (url.href === cimdUrl) return cimdDocResponse(cimdUrl, redirectUri, "Modern MCP Client");
      if (url.origin === ADOBE_IMS_ORIGIN && url.pathname === "/ims/token/v3") {
        return Response.json(
          mockImsTokenResponse({
            access_token: "adobe-modern-token",
            refresh_token: "adobe-modern-refresh",
            expires_in: 86400,
          }),
        );
      }
      if (url.origin === LIGHTROOM_API_ORIGIN) {
        if (url.pathname === "/v2/account") {
          return lrJsonResponse(mockAdobeAccount({ id: accountId, email: "alice@example.com" }));
        }
        if (url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog());
        if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets` && method === "GET") {
          return lrJsonResponse(mockAdobePage([mockAdobeAsset({ id: TEST_IDS.assetId1 })]));
        }
        if (
          url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/renditions` &&
          method === "POST"
        ) {
          return new Response(null, { status: 202 });
        }
        if (
          url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/renditions/2560` &&
          method === "GET"
        ) {
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
            status: 200,
            headers: { "Content-Type": "image/jpeg" },
          });
        }
        if (
          url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/albums/${TEST_IDS.projectAlbumId}` &&
          method === "DELETE"
        ) {
          deleteCalls += 1;
          return new Response(null, { status: 204 });
        }
      }
      return new Response(`Unhandled: ${method} ${url.href}`, { status: 404 });
    });

    const post2026 = (
      token: string,
      method: string,
      params: Record<string, unknown> = {},
      extra: {
        clientCapabilities?: Record<string, unknown>;
        progressToken?: string;
        requestState?: string;
        inputResponses?: Record<string, unknown>;
      } = {},
    ) => {
      const headers = new Headers({
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: HOST,
        Origin: "https://claude.ai",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
      });
      if (method === "tools/call" && typeof params.name === "string") {
        headers.set("Mcp-Name", params.name);
      }
      return SELF.fetch(`${PUBLIC_ORIGIN}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
              [CLIENT_CAPABILITIES_META_KEY]: extra.clientCapabilities ?? {},
              ...(extra.progressToken ? { progressToken: extra.progressToken } : {}),
            },
            ...(extra.requestState ? { requestState: extra.requestState } : {}),
            ...(extra.inputResponses ? { inputResponses: extra.inputResponses } : {}),
          },
        }),
      });
    };

    // 1. Connect with baseline read-only scope (`lightroom:read`)
    const readSession = await connectWithCimdCursor({
      accountId,
      cimdUrl,
      redirectUri,
      scope: "lightroom:read",
    });
    expect(readSession.scope).toBe("lightroom:read");

    // 2. server/discover returns cacheHints
    const discoverRes = await post2026(readSession.accessToken, "server/discover");
    expect(discoverRes.status).toBe(200);
    expect(discoverRes.headers.get("content-type")).toContain("application/json");
    const discoverRpc = await parseJsonRpcResponse(discoverRes);
    expect(discoverRpc.result).toMatchObject({
      resultType: "complete",
      ttlMs: 300_000,
      cacheScope: "private",
    });

    // 3. list_photos with progressToken streams notifications/progress over live SSE
    const progressRes = await post2026(
      readSession.accessToken,
      "tools/call",
      { name: "list_photos", arguments: { limit: 10 } },
      { progressToken: "e2e-prog" },
    );
    expect(progressRes.status).toBe(200);
    expect(progressRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await progressRes.text();
    expect(sseText).toContain('"notifications/progress"');
    expect(sseText).toContain('"e2e-prog"');

    // 4. request_export is allowed under lightroom:read
    const readExport = await post2026(readSession.accessToken, "tools/call", {
      name: "request_export",
      arguments: { asset_id: TEST_IDS.assetId1, kind: "2560" },
    });
    expect(readExport.status).toBe(200);

    // 5. Write tool (delete_project_album) triggers 403 insufficient_scope step-up challenge
    const challenged = await post2026(readSession.accessToken, "tools/call", {
      name: "delete_project_album",
      arguments: { album_id: TEST_IDS.projectAlbumId },
    });
    expect(challenged.status).toBe(403);
    const challengeHeader = challenged.headers.get("WWW-Authenticate") ?? "";
    expect(challengeHeader).toContain('error="insufficient_scope"');
    expect(challengeHeader).toContain('scope="lightroom:read lightroom:write"');
    expect(challengeHeader).toContain(
      `resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(deleteCalls).toBe(0);

    // 6. Step up to `lightroom:read lightroom:write` and complete two-round confirmation
    const writeSession = await connectWithCimdCursor({
      accountId,
      cimdUrl,
      redirectUri,
      scope: "lightroom:read lightroom:write",
    });
    expect(writeSession.scope.split(" ").sort()).toEqual(["lightroom:read", "lightroom:write"]);

    const elicitCaps = { elicitation: { form: {} } };
    const round1 = await parseJsonRpcResponse(
      await post2026(
        writeSession.accessToken,
        "tools/call",
        { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
        { clientCapabilities: elicitCaps },
      ),
    );
    const prompt = round1.result as { resultType: string; requestState: string };
    expect(prompt.resultType).toBe("input_required");
    expect(deleteCalls).toBe(0);

    const round2 = await parseJsonRpcResponse(
      await post2026(
        writeSession.accessToken,
        "tools/call",
        { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
        {
          clientCapabilities: elicitCaps,
          requestState: prompt.requestState,
          inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
        },
      ),
    );
    expect(round2.result).toMatchObject({
      resultType: "complete",
      structuredContent: { album_id: TEST_IDS.projectAlbumId, deleted: true },
    });
    expect(deleteCalls).toBe(1);
  });
});
