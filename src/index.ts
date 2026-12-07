import OAuthProvider from "@cloudflare/workers-oauth-provider";
import {
  createOAuthProviderOptions,
  handleAuthorize,
  handleCallback,
  runScheduledPurge,
} from "./auth/oauth.ts";
import { renderLandingPage } from "./auth/pages.ts";
import { handleMcpRequest, validateMcpOrigin } from "./mcp/server.ts";
import { handleSignedDownload, handleSignedUpload } from "./routes/transfers.ts";
import type { Env } from "./types.ts";

export { LrVault } from "./vault/lr-vault-do.ts";

const DOWNLOAD_ROUTE = /^\/download\/([^/]+)$/;
const UPLOAD_ROUTE = /^\/upload\/([^/]+)$/;

const apiHandler = {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleMcpRequest(req, env, ctx);
  },
};

const defaultHandler = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);

    if (pathname === "/authorize") {
      return handleAuthorize(req, env);
    }
    if (pathname === "/callback") {
      return handleCallback(req, env);
    }

    const downloadMatch = DOWNLOAD_ROUTE.exec(pathname);
    if (downloadMatch) {
      return handleSignedDownload(req, env, downloadMatch[1]);
    }

    const uploadMatch = UPLOAD_ROUTE.exec(pathname);
    if (uploadMatch) {
      return handleSignedUpload(req, env, uploadMatch[1]);
    }

    if (pathname === "/") {
      if (req.method === "GET") return renderLandingPage(env.PUBLIC_ORIGIN);
      if (req.method === "HEAD") {
        const res = renderLandingPage(env.PUBLIC_ORIGIN);
        await res.body?.cancel();
        return new Response(null, { status: res.status, headers: res.headers });
      }
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
};

let cachedProvider: OAuthProvider<Env> | undefined;
let cachedOrigin: string | undefined;

function getProvider(env: Env): OAuthProvider<Env> {
  if (!cachedProvider || cachedOrigin !== env.PUBLIC_ORIGIN) {
    cachedOrigin = env.PUBLIC_ORIGIN;
    cachedProvider = new OAuthProvider<Env>(
      createOAuthProviderOptions(env, apiHandler, defaultHandler),
    );
  }
  return cachedProvider;
}

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
      const originRejection = validateMcpOrigin(req);
      if (originRejection) return Promise.resolve(originRejection);
    }
    return getProvider(env).fetch(req, env, ctx);
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    await runScheduledPurge(getProvider(env), env);
  },
} satisfies ExportedHandler<Env>;
