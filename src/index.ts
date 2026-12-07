import { Container, getContainer } from "@cloudflare/containers";
import OAuthProvider, {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type ConsentDescription,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";

export { ContainerProxy } from "@cloudflare/containers"; // needed for outbound interception

interface Env {
  LR_MCP: DurableObjectNamespace<LrMcp>;
  STATE: KVNamespace; // Adobe tokens per person, keyed by their container's id
  OAUTH_KV: KVNamespace; // MCP client registrations and grants (workers-oauth-provider)
  OAUTH_PROVIDER: OAuthHelpers;
  ADOBE_CLIENT_ID: string;
  ADOBE_CLIENT_SECRET: string;
  ALLOWED_EMAILS: string; // comma-separated; a secret so the public repo holds no addresses
  PUBLIC_ORIGIN: string; // e.g. https://lr.example.com, from LR_HOSTNAME at deploy time
}

interface Props {
  user: string; // Lightroom account id
  email: string;
}

// Same scopes lr-mcp asks for when it signs in locally.
const ADOBE_SCOPES = "AdobeID,openid,lr_partner_apis,lr_partner_rendition_apis,offline_access";
const IMS = "https://ims-na1.adobelogin.com/ims";

const tokensKey = (containerId: string) => `tokens:${containerId}`;

export class LrMcp extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "15m";

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.envVars = {
      ADOBE_CLIENT_ID: env.ADOBE_CLIENT_ID,
      ADOBE_CLIENT_SECRET: env.ADOBE_CLIENT_SECRET,
      PUBLIC_ORIGIN: env.PUBLIC_ORIGIN, // for the icon URLs the MCP server advertises
    };
  }

  // serve.py reads this person's Adobe tokens from here at start and writes back every refresh.
  // Assigned in a static block: a `static outboundByHost = …` field defines its own property and
  // skips the base class setter that registers handlers, so ContainerProxy would never see it.
  static {
    this.outboundByHost = {
      "state.internal": async (req: Request, env: Env, ctx: { containerId: string }) => {
        if (new URL(req.url).pathname !== "/tokens") return new Response(null, { status: 404 });
        const key = tokensKey(ctx.containerId);
        if (req.method === "GET") {
          const tokens = await env.STATE.get(key);
          return tokens ? new Response(tokens) : new Response(null, { status: 404 });
        }
        if (req.method === "PUT") {
          await env.STATE.put(key, await req.text());
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 405 });
      },
    };
  }
}

function allowed(env: Env, email: string): boolean {
  const list = (env.ALLOWED_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase());
  return list.includes(email.trim().toLowerCase());
}

const mcpHandler = {
  async fetch(req: Request, env: Env, ctx: ExecutionContext & { props: Props }): Promise<Response> {
    // Checked on every call, so removing someone from ALLOWED_EMAILS cuts them off at once.
    if (!allowed(env, ctx.props.email)) return new Response("Forbidden", { status: 403 });
    // One container per person: their own catalog, and only one process refreshing their tokens.
    return getContainer(env.LR_MCP, ctx.props.user).fetch(req);
  },
};

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
      // icon.svg, icon.png and favicon.png are static assets from public/
      `<link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.png" sizes="32x32">` +
      `<link rel="apple-touch-icon" href="/icon.png">` +
      `<title>${escape(title)}</title><style>body{font:16px system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem}` +
      `header{display:flex;align-items:center;gap:.75rem}header img{width:48px;height:48px}</style>` +
      `<header><img src="/icon.svg" alt=""><h1>${escape(title)}</h1></header>${body}`,
    { status, headers },
  );
}

function consentPage(d: ConsentDescription, handle: string, headers: Headers): Response {
  const who = d.clientDomain
    ? `<strong>${escape(d.clientName)}</strong> (published by <strong>${escape(d.clientDomain)}</strong>)`
    : `<strong>${escape(d.clientName)}</strong> (an app that registered itself; its name is not verified)`;
  return page(
    "Connect Lightroom",
    `<p>${who} wants to use your Lightroom catalog. Access will be sent to <strong>${escape(d.redirectHost)}</strong>.</p>` +
      (d.redirectIsLoopback
        ? "<p><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>"
        : "") +
      `<p>Next you sign in with your Adobe account.</p>` +
      `<form method="post"><input type="hidden" name="handle" value="${escape(handle)}">` +
      `<button name="decision" value="approve">Continue to Adobe</button> <button name="decision" value="deny">Cancel</button></form>`,
    200,
    headers,
  );
}

async function adobeAccount(accessToken: string, env: Env): Promise<{ id: string; email: string }> {
  const r = await fetch("https://lr.adobe.io/v2/account", {
    headers: { Authorization: `Bearer ${accessToken}`, "X-API-Key": env.ADOBE_CLIENT_ID },
  });
  if (!r.ok) throw new Error(`Lightroom refused the account (${r.status}). Is it a beta user on the Adobe credential?`);
  const text = (await r.text()).replace(/^while\s*\(1\)\s*\{\}\s*/, ""); // Lightroom's JSON hijacking guard
  const d = JSON.parse(text) as { id: string; email: string };
  return { id: d.id, email: d.email };
}

async function authorize(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  if (req.method === "GET") {
    const request = await oauth.parseAuthRequest(req);
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    return consentPage(details, consent.handle, consent.headers);
  }
  const form = await req.formData();
  const handle = String(form.get("handle"));
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(req, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(req, handle);
  const { state, headers } = await oauth.beginUpstream(approved.request, { headers: approved.headers });
  const url = new URL(`${IMS}/authorize/v2`);
  url.search = new URLSearchParams({
    client_id: env.ADOBE_CLIENT_ID,
    scope: ADOBE_SCOPES,
    response_type: "code",
    redirect_uri: `${env.PUBLIC_ORIGIN}/callback`,
    state,
  }).toString();
  headers.set("Location", url.toString());
  return new Response(null, { status: 302, headers });
}

async function callback(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const { request: original, headers } = await oauth.finishUpstream(req);
  const code = new URL(req.url).searchParams.get("code");
  if (!code) {
    headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
    return new Response(null, { status: 302, headers });
  }
  const r = await fetch(`${IMS}/token/v3`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${env.ADOBE_CLIENT_ID}:${env.ADOBE_CLIENT_SECRET}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code }),
  });
  if (!r.ok) throw new Error(`Adobe token exchange failed (${r.status})`);
  // Stored in lr-mcp's own .tokens.json format, which it reads and refreshes in the container.
  const tokens = { ...((await r.json()) as { access_token: string }), obtained_at: Math.floor(Date.now() / 1000) };
  const account = await adobeAccount(tokens.access_token, env);
  if (!allowed(env, account.email)) {
    return page(
      "Not on the list",
      `<p>${escape(account.email)} is not allowed to use this server. Ask its owner to add you.</p>`,
      403,
      headers,
    );
  }
  const containerId = env.LR_MCP.idFromName(account.id).toString();
  await env.STATE.put(tokensKey(containerId), JSON.stringify(tokens));
  // A running container still holds the old tokens and would write them back; restart it.
  await getContainer(env.LR_MCP, account.id).destroy().catch(() => {});
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: account.id,
    metadata: { email: account.email },
    scope: original.scope,
    props: { user: account.id, email: account.email } satisfies Props,
  });
  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
}

const defaultHandler = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const path = new URL(req.url).pathname;
    try {
      if (path === "/authorize") return await authorize(req, env);
      if (path === "/callback") return await callback(req, env);
    } catch (e) {
      if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
      if (e instanceof AuthorizationError || e instanceof CimdFetchError) {
        const msg = e instanceof AuthorizationError ? e.description : "This app could not be verified.";
        return page("Could not connect", `<p>${escape(msg ?? "Try connecting again.")}</p>`, 400);
      }
      throw e;
    }
    if (path === "/") {
      return page(
        "Lightroom MCP",
        `<p>Add <code>${env.PUBLIC_ORIGIN}/mcp</code> as a remote MCP server or connector in any AI app or agent, then sign in with your Adobe account.</p>`,
      );
    }
    return new Response("Not found", { status: 404 });
  },
};

let provider: OAuthProvider<Env> | undefined;

// Built on the first request because the public origin comes from the deployment's settings, not the code.
export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    provider ??= new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpHandler as never, // props are typed above; the library types them as unknown
      defaultHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: ["lightroom"],
      // Apps whose client id is a URL on their own domain (CIMD) get a verified name on the consent page;
      // Dynamic Client Registration stays on for apps that don't support it yet.
      clientIdMetadataDocumentEnabled: true,
      resourceMetadata: { resource: `${env.PUBLIC_ORIGIN}/mcp`, authorization_servers: [env.PUBLIC_ORIGIN] },
      refreshTokenTTL: 60 * 60 * 24 * 30,
    });
    return provider.fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
