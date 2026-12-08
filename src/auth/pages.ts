import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
// Circular with oauth.ts (which imports the renderers); only used at call time, so safe in ESM.
import { hasWriteScope, OAUTH_SCOPE_READ } from "./oauth.ts";

/**
 * Baseline Content-Security-Policy for every HTML response (R5, KTD5).
 * Non-form pages restrict `form-action` to `'self'`; the consent page appends
 * `https:` (covering Adobe IMS and its `auth.services.adobe.com` / federated
 * HTTPS SSO redirects, plus HTTPS client cancel redirects) and any non-HTTPS
 * client redirect source (e.g. `http://127.0.0.1:...` or `cursor:`).
 */
export const HTML_CSP =
  "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; " +
  "form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

/** Escapes a value for safe interpolation into HTML text and quoted attributes. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"'`]/g, (c) => ESCAPE_MAP[c] ?? c);
}

/**
 * Applies the full HTML security header set (anti-clickjacking, strict CSP,
 * no sniffing, no referrer leakage, no caching) to `headers` in place.
 */
export function applyHtmlSecurityHeaders(
  headers: Headers,
  opts: { extraFormActionSources?: string[] } = {},
): Headers {
  const extra = (opts.extraFormActionSources ?? []).filter(isSafeCspSource);
  const csp = extra.length
    ? HTML_CSP.replace(
        "form-action 'self'",
        `form-action 'self' ${[...new Set(extra)].join(" ")}`,
      )
    : HTML_CSP;
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Content-Security-Policy", csp);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", "no-store");
  return headers;
}

/** A CSP host-source (`https://host[:port]`) or scheme-source (`cursor:`) with no separators. */
function isSafeCspSource(source: string): boolean {
  return (
    /^https?:\/\/[A-Za-z0-9.\-[\]:]+$/.test(source) ||
    /^[a-z][a-z0-9+.-]*:$/.test(source)
  );
}

/**
 * The CSP source matching an OAuth client's redirect URI, so a "Cancel" on the
 * consent form can 302 back to the client without `form-action` blocking it.
 */
export function cspSourceForRedirect(redirectUri: string): string | undefined {
  try {
    const url = new URL(redirectUri);
    if (url.protocol === "https:" || url.protocol === "http:") {
      return url.origin;
    }
    return url.protocol.toLowerCase();
  } catch {
    return undefined;
  }
}

const STYLE =
  "body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1d1d1f}" +
  "header{display:flex;align-items:center;gap:.75rem}header img{width:48px;height:48px}" +
  "h1{font-size:1.5rem;margin:.5rem 0}code{background:#f2f2f2;padding:.1rem .3rem;border-radius:4px;word-break:break-all}" +
  ".warn{background:#fff4e5;border:1px solid #f5c26b;padding:.75rem;border-radius:6px}" +
  ".muted{color:#555;font-size:.9rem}ul{padding-left:1.25rem}li{margin:.25rem 0}" +
  "button{font:inherit;padding:.5rem 1rem;border-radius:6px;border:1px solid #888;cursor:pointer}" +
  "button.primary{background:#1473e6;color:#fff;border-color:#1473e6}";

/** Renders a full HTML page with security headers. `bodyHtml` MUST already be escaped. */
export function renderPage(
  title: string,
  bodyHtml: string,
  status = 200,
  headers: Headers = new Headers(),
  opts: { extraFormActionSources?: string[] } = {},
): Response {
  applyHtmlSecurityHeaders(headers, opts);
  const t = escapeHtml(title);
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="referrer" content="no-referrer">` +
    `<link rel="icon" href="/icon.svg" type="image/svg+xml">` +
    `<link rel="icon" href="/favicon.png" sizes="32x32">` +
    `<link rel="apple-touch-icon" href="/icon.png">` +
    `<title>${t}</title><style>${STYLE}</style></head><body>` +
    `<header><img src="/icon.svg" alt=""><h1>${t}</h1></header>${bodyHtml}</body></html>`;
  return new Response(html, { status, headers });
}

/**
 * The OAuth consent page (R6). Every client-supplied string is escaped. Shows the
 * verified CIMD domain (or an "unverified" label for DCR clients), where tokens
 * are sent, a loopback warning, and the exact permission boundary for the
 * requested scopes: read-only (`lightroom:read`, the default) or read + write
 * (`lightroom:write` or the legacy `lightroom` alias).
 */
export function renderConsentPage(
  details: ConsentDescription,
  handle: string,
  headers: Headers,
): Response {
  const name = escapeHtml(details.clientName);
  const who = details.clientDomain
    ? `<strong>${name}</strong> (verified domain: <strong>${escapeHtml(details.clientDomain)}</strong>)`
    : `<strong>${name}</strong> <span class="muted">(unverified: this app registered itself and its name has not been verified)</span>`;
  let nonHttpScheme = false;
  try {
    const scheme = new URL(details.redirectUri).protocol.toLowerCase();
    nonHttpScheme = scheme !== "https:" && scheme !== "http:";
  } catch {
    nonHttpScheme = true;
  }
  const destination = escapeHtml(nonHttpScheme ? details.redirectUri : details.redirectHost);
  const loopback =
    details.redirectIsLoopback || nonHttpScheme
      ? `<p class="warn"><strong>This sends access to an app running on your computer.</strong> ` +
        `Any local program could be listening, whatever name it claims. Continue only if you just started connecting from it.</p>`
      : "";
  const requested = Array.isArray(details.scope) ? details.scope : [];
  const effectiveScopes = requested.length > 0 ? requested : [OAUTH_SCOPE_READ];
  const canWrite = hasWriteScope(effectiveScopes);
  const capabilities = canWrite
    ? `<li><strong>Create, update and delete project albums</strong> (and project sets) owned by this app, and add photos to them. Your regular albums are not modified.</li>` +
      `<li><strong>Overwrite develop (XMP) settings</strong> on photos it edits.</li>` +
      `<li><strong>Import new photos into your catalog</strong>. Imports cannot be undone through this connection.</li>`
    : "";
  const boundary = canWrite
    ? `<p class="muted">Adobe's Lightroom API does not let this app delete photos, remove photos from albums, ` +
      `or edit ratings, flags or keywords.</p>`
    : `<p class="muted"><strong>This is a read-only connection:</strong> this app cannot create, modify, or delete albums, ` +
      `edit develop settings, or import photos.</p>`;
  const body =
    `<p>${who} wants to connect to your Adobe Lightroom account. ` +
    `Access will be sent to <strong>${destination}</strong>.</p>` +
    loopback +
    `<p>If you continue, this app will be able to:</p>` +
    `<ul>` +
    `<li><strong>Read your entire Lightroom cloud catalog</strong>: photos, videos, albums, metadata, locations, renditions and full-resolution exports.</li>` +
    capabilities +
    `</ul>` +
    boundary +
    `<p>Next you sign in with your Adobe account.</p>` +
    `<form method="post" action="/authorize">` +
    `<input type="hidden" name="handle" value="${escapeHtml(handle)}">` +
    `<button class="primary" type="submit" name="decision" value="approve">Continue to Adobe</button> ` +
    `<button type="submit" name="decision" value="deny">Cancel</button></form>`;
  const redirectSource = cspSourceForRedirect(details.redirectUri);
  // Browsers enforce `form-action` across every hop of a form submission redirect
  // chain: POST /authorize -> ims-na1.adobelogin.com -> auth.services.adobe.com
  // (and any federated HTTPS SSO IdP), as well as Cancel -> client redirect_uri.
  const extraFormActionSources = ["https:"];
  if (redirectSource && !redirectSource.startsWith("https://")) {
    extraFormActionSources.push(redirectSource);
  }
  return renderPage("Connect Lightroom", body, 200, headers, {
    extraFormActionSources,
  });
}

/** The landing page at `/`. `publicOrigin` is escaped even though it is operator-controlled. */
export function renderLandingPage(publicOrigin: string): Response {
  return renderPage(
    "Lightroom MCP",
    `<p>Add <code>${escapeHtml(`${publicOrigin}/mcp`)}</code> as a remote MCP server or connector ` +
      `in any AI app or agent, then sign in with your Adobe account.</p>`,
  );
}

/** A friendly, redacted error page. Never pass raw upstream response bodies here. */
export function renderErrorPage(
  title: string,
  message: string,
  status = 400,
  headers: Headers = new Headers(),
): Response {
  return renderPage(title, `<p>${escapeHtml(message)}</p>`, status, headers);
}
