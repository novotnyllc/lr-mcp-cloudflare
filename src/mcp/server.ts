import type { OAuthResourceAuth } from "@cloudflare/workers-oauth-provider";
import {
  hostHeaderValidationResponse,
  isLegacyRequest,
  McpServer,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { isEmailAllowed } from "../auth/allowlist.ts";
import {
  hasReadScope,
  hasWriteScope,
  OAUTH_SCOPE_READ,
} from "../auth/oauth.ts";
import { LightroomClient } from "../lightroom/client.ts";
import {
  isAdobeReauthRequiredError,
  type Env,
  type Props,
} from "../types.ts";
import { createConfirmationCodec } from "./confirmation.ts";
import {
  buildServerIcons,
  buildServerInfo,
  SERVER_INSTRUCTIONS,
  WRITE_TOOL_NAMES,
  type ReauthSentinel,
  type ToolContext,
} from "./metadata.ts";
import { registerAlbumTools } from "./tools/albums.ts";
import { registerDevelopAndImportTools } from "./tools/develop-and-import.ts";
import { registerExportTools } from "./tools/exports.ts";
import { registerReadTools } from "./tools/read.ts";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Hard 4 MiB ceiling on MCP JSON-RPC POST request bodies (matches MCP SDK limit). */
export const MAX_MCP_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

/** SEP-2549 cache hints for static per-user discovery and tool metadata. */
export const SERVER_CACHE_HINTS = {
  "server/discover": { ttlMs: 300_000, cacheScope: "private" },
  "tools/list": { ttlMs: 300_000, cacheScope: "private" },
} as const;

/**
 * Validates browser `Origin` headers before delegating to `createMcpHandler` (KTD1, AE1).
 *
 * - Absent `Origin` -> allowed (native MCP clients such as Claude Code, Cursor, Antigravity, MCP Portal).
 * - Present `Origin`:
 *   - Rejects empty, `"null"`, malformed URLs, or strings with path/query/userinfo (`403`).
 *   - Allows `https:` origins and loopback `http:` origins (`localhost`, `127.0.0.1`, `[::1]`) for MCP Inspector.
 *   - Rejects remote plain `http:` and non-HTTP schemes (`403`).
 */
export function validateMcpOrigin(req: Request): Response | null {
  const rawOrigin = req.headers.get("Origin");
  if (rawOrigin === null) return null;

  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return Response.json(
      { error: "forbidden_origin", error_description: "Origin header is not allowed." },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return Response.json(
      { error: "forbidden_origin", error_description: "Malformed Origin header." },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (
    parsed.origin !== trimmed ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    !parsed.hostname
  ) {
    return Response.json(
      { error: "forbidden_origin", error_description: "Malformed Origin header." },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (parsed.protocol === "https:") return null;
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }

  return Response.json(
    {
      error: "forbidden_origin",
      error_description: "Only HTTPS or loopback HTTP origins are allowed.",
    },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * Builds the deterministic HTTP 401 response with RFC 9728 `WWW-Authenticate`
 * when Adobe authentication permanently requires re-sign-in (KTD4, AE2).
 */
export function buildReauthRequiredResponse(env: Env, req: Request): Response {
  const origin = env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  const wwwAuthenticate =
    `Bearer realm="OAuth", error="invalid_token", ` +
    `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="${OAUTH_SCOPE_READ}"`;
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "WWW-Authenticate": wwwAuthenticate,
    "Access-Control-Expose-Headers": "WWW-Authenticate",
    "Access-Control-Allow-Origin": req.headers.get("Origin") || "*",
  });
  if (req.headers.has("Origin")) {
    headers.set("Vary", "Origin");
  }
  return new Response(
    JSON.stringify({
      error: "invalid_token",
      error_description: "Adobe Lightroom session expired; please sign in again.",
    }),
    { status: 401, headers },
  );
}

function isProps(value: unknown): value is Props {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.accountId === "string" &&
    candidate.accountId.length > 0 &&
    typeof candidate.email === "string"
  );
}

function payloadTooLargeResponse(): Response {
  return Response.json(
    {
      error: "payload_too_large",
      error_description: `MCP request body exceeds ${MAX_MCP_REQUEST_BODY_BYTES} byte limit.`,
    },
    { status: 413, headers: { "Cache-Control": "no-store" } },
  );
}

function insufficientScopeResponse(env: Env, req: Request): Response {
  const origin = env.PUBLIC_ORIGIN.replace(/\/+$/, "");
  const headers = new Headers({
    "Cache-Control": "no-store",
    "WWW-Authenticate":
      `Bearer error="insufficient_scope", scope="${OAUTH_SCOPE_READ}", ` +
      `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    "Access-Control-Expose-Headers": "WWW-Authenticate",
    "Access-Control-Allow-Origin": req.headers.get("Origin") || "*",
  });
  if (req.headers.has("Origin")) {
    headers.set("Vary", "Origin");
  }
  return Response.json(
    {
      error: "insufficient_scope",
      error_description: `Token is missing required '${OAUTH_SCOPE_READ}' scope.`,
    },
    {
      status: 403,
      headers,
    },
  );
}

function hasToolsCallMethod(parsed: unknown): boolean {
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  return messages.some(
    (msg) =>
      typeof msg === "object" &&
      msg !== null &&
      (msg as { method?: unknown }).method === "tools/call",
  );
}

function hasWriteToolCall(parsed: unknown): boolean {
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  return messages.some((msg) => {
    if (typeof msg !== "object" || msg === null) return false;
    const record = msg as { method?: unknown; params?: unknown };
    if (record.method !== "tools/call") return false;
    if (typeof record.params !== "object" || record.params === null) return false;
    const toolName = (record.params as { name?: unknown }).name;
    return typeof toolName === "string" && WRITE_TOOL_NAMES.has(toolName);
  });
}

/**
 * Reads a POST request body once under a hard byte ceiling (checking both
 * `Content-Length` and the stream) so oversized requests get `413` before
 * cloning or JSON parsing.
 */
async function readBoundedMcpBody(
  req: Request,
): Promise<
  | { ok: true; bytes: Uint8Array<ArrayBuffer>; isToolsCall: boolean; parsedBody?: unknown }
  | { ok: false; response: Response }
> {
  const rawLength = req.headers.get("Content-Length");
  if (rawLength !== null && /^\d+$/.test(rawLength.trim())) {
    const declared = Number(rawLength.trim());
    if (!Number.isSafeInteger(declared) || declared > MAX_MCP_REQUEST_BODY_BYTES) {
      await req.body?.cancel().catch(() => {});
      return { ok: false, response: payloadTooLargeResponse() };
    }
  }

  if (!req.body) {
    return { ok: true, bytes: new Uint8Array(0), isToolsCall: false };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (total + value.byteLength > MAX_MCP_REQUEST_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, response: payloadTooLargeResponse() };
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let parsedBody: unknown = undefined;
  let isToolsCall = false;
  try {
    const text = new TextDecoder("utf-8").decode(bytes);
    if (text.trim()) {
      parsedBody = JSON.parse(text);
      isToolsCall = hasToolsCallMethod(parsedBody);
    }
  } catch {
    parsedBody = undefined;
    isToolsCall = false;
  }

  return { ok: true, bytes, isToolsCall, parsedBody };
}

/**
 * Constructs a fresh per-request `McpServer` registering all 19 Lightroom
 * Partner API v2 tools with full metadata, icons, annotations, cache hints,
 * signed `requestState` verification, and schemas.
 */
export async function createLightroomMcpServer(
  env: Env,
  props: Props,
  reauthSentinel: ReauthSentinel,
  era: "modern" | "legacy" = "modern",
  grantedScopes?: readonly string[],
): Promise<McpServer> {
  const confirmationCodec = await createConfirmationCodec(
    env.ADOBE_CLIENT_SECRET,
    props.accountId,
  );

  const server = new McpServer(buildServerInfo(env.PUBLIC_ORIGIN), {
    instructions: SERVER_INSTRUCTIONS,
    cacheHints: SERVER_CACHE_HINTS,
    requestState: {
      verify: (state, reqCtx) => confirmationCodec.verify(state, reqCtx),
    },
    capabilities: {
      tools: {
        listChanged: false,
      },
    },
  });

  const vault = env.LR_VAULT.get(env.LR_VAULT.idFromName(props.accountId));
  const client = new LightroomClient({
    env,
    vault,
    accountId: props.accountId,
  });

  const toolCtx: ToolContext = {
    env,
    props,
    client,
    icons: buildServerIcons(env.PUBLIC_ORIGIN),
    reauthSentinel,
    confirmationCodec,
    era,
    grantedScopes,
  };

  registerReadTools(server, toolCtx);
  registerAlbumTools(server, toolCtx);
  registerExportTools(server, toolCtx);
  registerDevelopAndImportTools(server, toolCtx);

  return server;
}

/**
 * Authenticated `/mcp` HTTP request handler invoked by `OAuthProvider.apiHandler`
 * with verified OAuth `ctx.props`.
 */
export async function handleMcpRequest(
  req: Request,
  env: Env,
  ctx: ExecutionContext & { props?: unknown; auth?: OAuthResourceAuth },
): Promise<Response> {
  const originRejection = validateMcpOrigin(req);
  if (originRejection) return originRejection;

  const allowedHostname = new URL(env.PUBLIC_ORIGIN).hostname;
  const hostRejection = hostHeaderValidationResponse(req, [allowedHostname]);
  if (hostRejection) return hostRejection;

  if (ctx.auth && !hasReadScope(ctx.auth.scope)) {
    return insufficientScopeResponse(env, req);
  }

  if (!isProps(ctx.props) || !isEmailAllowed(env.ALLOWED_EMAILS, ctx.props.email)) {
    return Response.json(
      { error: "access_denied", error_description: "Account is not allowed to access this server." },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }
  const props = ctx.props;

  let forwardReq = req;
  let isToolsCall = false;
  let parsedBody: unknown = undefined;
  if (req.method === "POST") {
    const bounded = await readBoundedMcpBody(req);
    if (!bounded.ok) return bounded.response;
    isToolsCall = bounded.isToolsCall;
    parsedBody = bounded.parsedBody;
    forwardReq = new Request(req.url, {
      method: req.method,
      headers: req.headers,
      body: bounded.bytes,
      signal: req.signal,
    });
  }

  const legacyRequest =
    req.method === "POST" && (await isLegacyRequest(forwardReq, parsedBody));

  // Skip Adobe preflight when a read-only token invokes a write tool so the
  // authoritative 403 insufficient_scope challenge is returned first instead of
  // masking it behind a read-scope 401 reauth challenge.
  const needsWriteScopeChallenge =
    ctx.auth !== undefined &&
    !hasWriteScope(ctx.auth.scope) &&
    hasWriteToolCall(parsedBody);

  // Preflight Adobe token status before delegating `tools/call` so dead/expired
  // Adobe sessions deterministically escape with HTTP 401 before response streaming.
  if (isToolsCall && !needsWriteScopeChallenge) {
    try {
      const vault = env.LR_VAULT.get(env.LR_VAULT.idFromName(props.accountId));
      await vault.getAccessToken();
    } catch (err) {
      if (isAdobeReauthRequiredError(err)) {
        return buildReauthRequiredResponse(env, req);
      }
      // Transient Adobe IMS errors (e.g. 503) proceed so the tool surfaces a
      // retryable error without falsely triggering OAuth 401 grant revocation.
    }
  }

  const reauthSentinel: ReauthSentinel = { triggered: false };
  const corsOrigin = req.headers.get("Origin") || "*";
  const handler = createMcpHandler(
    ({ era }) =>
      createLightroomMcpServer(
        env,
        props,
        reauthSentinel,
        era,
        ctx.auth?.scope,
      ),
    {
      route: "/mcp",
      legacy: "stateless",
      allowedHostnames: [allowedHostname],
      allowedOriginHostnames: "*",
      corsOptions: {
        origin: corsOrigin,
        exposeHeaders: "mcp-session-id, WWW-Authenticate",
      },
      authContext: { props: props as unknown as Record<string, unknown> },
    },
  );

  let response = await handler(forwardReq, env, ctx);

  // On legacy 2025-era POST `tools/call` exchanges ONLY, the Agents compatibility transport
  // may open a single-message SSE stream before the tool handler settles. Drain ONLY
  // legacy finite `tools/call` SSE bodies so a mid-tool reactive 401 -> invalid_grant
  // escapes deterministically as HTTP 401 without buffering live 2026-07-28 progress streams.
  if (
    legacyRequest &&
    req.method === "POST" &&
    isToolsCall &&
    response.headers.get("content-type")?.includes("text/event-stream")
  ) {
    const bodyText = await response.text();
    if (reauthSentinel.triggered) {
      return buildReauthRequiredResponse(env, req);
    }
    response = new Response(bodyText, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  if (reauthSentinel.triggered) {
    await response.body?.cancel().catch(() => {});
    return buildReauthRequiredResponse(env, req);
  }

  return response;
}
