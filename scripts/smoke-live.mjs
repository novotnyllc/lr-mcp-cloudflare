#!/usr/bin/env node
/**
 * Post-deploy live HTTP smoke verifier for lr-mcp-cloudflare (R13, R20, U8).
 *
 * Zero external dependencies; uses only Web-standard Fetch/URL APIs so it runs
 * directly on Node 22+ and can also be imported in `workerd` Vitest tests.
 *
 * Usage:
 *   node scripts/smoke-live.mjs https://lr.example.com
 */

const CLAUDE_ORIGIN = "https://claude.ai";
const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
});

/**
 * Normalizes and validates an origin URL string (strips trailing slashes).
 * @param {string} rawOrigin
 * @returns {string}
 */
export function normalizeOrigin(rawOrigin) {
  if (typeof rawOrigin !== "string" || !rawOrigin.trim()) {
    throw new TypeError("Origin URL is required (e.g. https://lr.example.com).");
  }
  const trimmed = rawOrigin.trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError(`Invalid origin URL: ${rawOrigin}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new TypeError(`Origin URL must use http: or https:, got: ${parsed.protocol}`);
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    throw new TypeError(`Origin URL must not include a path, query, or hash: ${rawOrigin}`);
  }
  return parsed.origin;
}

/**
 * @param {Response} res
 */
async function drainBody(res) {
  try {
    await res.body?.cancel();
  } catch {
    // Ignore body cancellation errors on already-closed streams.
  }
}

/**
 * @param {string} name
 * @param {() => Promise<string[]>} run
 * @returns {Promise<{ name: string, ok: boolean, detail: string }>}
 */
async function runCheck(name, run) {
  try {
    const failures = await run();
    if (failures.length === 0) {
      return { name, ok: true, detail: "ok" };
    }
    return { name, ok: false, detail: failures.join("; ") };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { name, ok: false, detail: `request/parse error: ${message}` };
  }
}

/**
 * Verifies all public OAuth, CIMD, CORS, Origin-guard, icon, and security-header
 * invariants against a deployed `lr-mcp-cloudflare` origin.
 *
 * @param {string} origin
 * @param {typeof globalThis.fetch} [fetchImpl]
 * @returns {Promise<{ ok: boolean, origin: string, checks: Array<{ name: string, ok: boolean, detail: string }> }>}
 */
export async function verifyLiveDeployment(origin, fetchImpl = globalThis.fetch) {
  const base = normalizeOrigin(origin);
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetch implementation must be a function.");
  }

  const checks = [];

  // 1. RFC 9728 OAuth Protected Resource Metadata
  checks.push(
    await runCheck("GET /.well-known/oauth-protected-resource/mcp", async () => {
      const failures = [];
      const res = await fetchImpl(`${base}/.well-known/oauth-protected-resource/mcp`, {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "manual",
      });
      if (res.status !== 200) {
        failures.push(`expected status 200, got ${res.status}`);
        await drainBody(res);
        return failures;
      }
      const data = await res.json();
      if (!data || typeof data !== "object") {
        failures.push("response body is not a JSON object");
        return failures;
      }
      if (data.resource !== `${base}/mcp`) {
        failures.push(`expected resource "${base}/mcp", got ${JSON.stringify(data.resource)}`);
      }
      if (!Array.isArray(data.authorization_servers) || !data.authorization_servers.includes(base)) {
        failures.push(
          `expected authorization_servers to include "${base}", got ${JSON.stringify(data.authorization_servers)}`,
        );
      }
      if (
        !Array.isArray(data.scopes_supported) ||
        data.scopes_supported.length !== 1 ||
        data.scopes_supported[0] !== "lightroom:read"
      ) {
        failures.push(
          `expected scopes_supported to equal ["lightroom:read"], got ${JSON.stringify(data.scopes_supported)}`,
        );
      }
      if (data.resource_name !== "Lightroom MCP") {
        failures.push(
          `expected resource_name "Lightroom MCP", got ${JSON.stringify(data.resource_name)}`,
        );
      }
      return failures;
    }),
  );

  // 2. RFC 8414 OAuth Authorization Server Metadata + CIMD advertisement
  checks.push(
    await runCheck("GET /.well-known/oauth-authorization-server", async () => {
      const failures = [];
      const res = await fetchImpl(`${base}/.well-known/oauth-authorization-server`, {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "manual",
      });
      if (res.status !== 200) {
        failures.push(`expected status 200, got ${res.status}`);
        await drainBody(res);
        return failures;
      }
      const data = await res.json();
      if (!data || typeof data !== "object") {
        failures.push("response body is not a JSON object");
        return failures;
      }
      if (data.client_id_metadata_document_supported !== true) {
        failures.push(
          `expected client_id_metadata_document_supported === true, got ${JSON.stringify(data.client_id_metadata_document_supported)}`,
        );
      }
      if (data.authorization_endpoint !== `${base}/authorize`) {
        failures.push(
          `expected authorization_endpoint "${base}/authorize", got ${JSON.stringify(data.authorization_endpoint)}`,
        );
      }
      if (data.token_endpoint !== `${base}/oauth/token`) {
        failures.push(
          `expected token_endpoint "${base}/oauth/token", got ${JSON.stringify(data.token_endpoint)}`,
        );
      }
      if (data.registration_endpoint !== `${base}/oauth/register`) {
        failures.push(
          `expected registration_endpoint "${base}/oauth/register", got ${JSON.stringify(data.registration_endpoint)}`,
        );
      }
      const requiredAsScopes = ["lightroom:read", "lightroom:write", "lightroom"];
      if (
        !Array.isArray(data.scopes_supported) ||
        requiredAsScopes.some((scope) => !data.scopes_supported.includes(scope))
      ) {
        failures.push(
          `expected scopes_supported to include ${JSON.stringify(requiredAsScopes)}, got ${JSON.stringify(data.scopes_supported)}`,
        );
      }
      return failures;
    }),
  );

  // 3. Unauthenticated POST /mcp -> 401 + RFC 9728 WWW-Authenticate
  checks.push(
    await runCheck("POST /mcp (unauthenticated 401 challenge)", async () => {
      const failures = [];
      const res = await fetchImpl(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: INITIALIZE_BODY,
        redirect: "manual",
      });
      await drainBody(res);
      if (res.status !== 401) {
        failures.push(`expected status 401, got ${res.status}`);
      }
      const wwwAuth = res.headers.get("www-authenticate") ?? "";
      if (!wwwAuth) {
        failures.push("missing WWW-Authenticate header");
      } else {
        if (!/\bBearer\b/.test(wwwAuth)) {
          failures.push(`WWW-Authenticate missing Bearer scheme: ${wwwAuth}`);
        }
        const expectedMeta = `resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`;
        if (!wwwAuth.includes(expectedMeta)) {
          failures.push(`WWW-Authenticate missing ${expectedMeta}: ${wwwAuth}`);
        }
        if (!wwwAuth.includes('scope="lightroom:read"')) {
          failures.push(`WWW-Authenticate missing scope="lightroom:read": ${wwwAuth}`);
        }
      }
      return failures;
    }),
  );

  // 4. OPTIONS /mcp CORS preflight
  checks.push(
    await runCheck("OPTIONS /mcp (CORS preflight)", async () => {
      const failures = [];
      const res = await fetchImpl(`${base}/mcp`, {
        method: "OPTIONS",
        headers: {
          Origin: CLAUDE_ORIGIN,
          "Access-Control-Request-Method": "POST",
        },
        redirect: "manual",
      });
      await drainBody(res);
      if (res.status !== 204) {
        failures.push(`expected status 204, got ${res.status}`);
      }
      const acao = res.headers.get("access-control-allow-origin");
      if (acao !== CLAUDE_ORIGIN) {
        failures.push(
          `expected Access-Control-Allow-Origin "${CLAUDE_ORIGIN}", got ${JSON.stringify(acao)}`,
        );
      }
      return failures;
    }),
  );

  // 5. POST /mcp with Origin: null -> 403 pre-OAuth Origin guard
  checks.push(
    await runCheck("POST /mcp (Origin: null guard)", async () => {
      const failures = [];
      const res = await fetchImpl(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "null",
        },
        body: INITIALIZE_BODY,
        redirect: "manual",
      });
      await drainBody(res);
      if (res.status !== 403) {
        failures.push(`expected status 403, got ${res.status}`);
      }
      return failures;
    }),
  );

  // 6. Static icons with cross-origin CORS headers
  for (const icon of [
    { path: "/icon.svg", contentType: "image/svg+xml" },
    { path: "/icon.png", contentType: "image/png" },
  ]) {
    checks.push(
      await runCheck(`GET ${icon.path} (CORS & asset)`, async () => {
        const failures = [];
        const res = await fetchImpl(`${base}${icon.path}`, {
          method: "GET",
          headers: { Origin: CLAUDE_ORIGIN },
          redirect: "manual",
        });
        if (res.status !== 200) {
          failures.push(`expected status 200, got ${res.status}`);
          await drainBody(res);
          return failures;
        }
        const acao = res.headers.get("access-control-allow-origin");
        if (acao !== "*") {
          failures.push(`expected Access-Control-Allow-Origin "*", got ${JSON.stringify(acao)}`);
        }
        const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
        if (!contentType.includes(icon.contentType)) {
          failures.push(
            `expected Content-Type including "${icon.contentType}", got ${JSON.stringify(res.headers.get("content-type"))}`,
          );
        }
        const body = await res.arrayBuffer();
        if (body.byteLength === 0) {
          failures.push("expected non-empty response body");
        }
        return failures;
      }),
    );
  }

  // 7. GET / landing page & HTML security headers
  checks.push(
    await runCheck("GET / (landing page & security headers)", async () => {
      const failures = [];
      const res = await fetchImpl(`${base}/`, {
        method: "GET",
        headers: { Accept: "text/html" },
        redirect: "manual",
      });
      await drainBody(res);
      if (res.status !== 200) {
        failures.push(`expected status 200, got ${res.status}`);
      }
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      if (!contentType.includes("text/html")) {
        failures.push(
          `expected Content-Type including "text/html", got ${JSON.stringify(res.headers.get("content-type"))}`,
        );
      }
      const xfo = res.headers.get("x-frame-options");
      if (xfo !== "DENY") {
        failures.push(`expected X-Frame-Options "DENY", got ${JSON.stringify(xfo)}`);
      }
      const xcto = res.headers.get("x-content-type-options");
      if (xcto !== "nosniff") {
        failures.push(`expected X-Content-Type-Options "nosniff", got ${JSON.stringify(xcto)}`);
      }
      const rp = res.headers.get("referrer-policy");
      if (rp !== "no-referrer") {
        failures.push(`expected Referrer-Policy "no-referrer", got ${JSON.stringify(rp)}`);
      }
      const csp = res.headers.get("content-security-policy") ?? "";
      if (!csp.includes("frame-ancestors 'none'")) {
        failures.push(
          `expected Content-Security-Policy to include "frame-ancestors 'none'", got ${JSON.stringify(res.headers.get("content-security-policy"))}`,
        );
      }
      return failures;
    }),
  );

  return {
    ok: checks.every((check) => check.ok),
    origin: base,
    checks,
  };
}

/**
 * Formats a verification report into a crisp human-readable checklist.
 * @param {{ ok: boolean, origin: string, checks: Array<{ name: string, ok: boolean, detail: string }> }} report
 * @returns {string}
 */
export function formatReport(report) {
  const lines = [`Live smoke check for ${report.origin}:`];
  for (const check of report.checks) {
    const tag = check.ok ? "PASS" : "FAIL";
    lines.push(`  [${tag}] ${check.name}${check.ok ? "" : ` — ${check.detail}`}`);
  }
  const passed = report.checks.filter((c) => c.ok).length;
  lines.push(`Summary: ${passed}/${report.checks.length} checks passed.`);
  return lines.join("\n");
}

function isDirectCliInvocation() {
  if (typeof process === "undefined" || !Array.isArray(process.argv) || !process.argv[1]) {
    return false;
  }
  if (typeof import.meta.url !== "string" || !import.meta.url.startsWith("file://")) {
    return false;
  }
  const modulePath = decodeURIComponent(new URL(import.meta.url).pathname).replace(
    /^\/([A-Za-z]:\/)/,
    "$1",
  );
  const invokedPath = process.argv[1].replace(/\\/g, "/");
  return modulePath === invokedPath;
}

async function runCli() {
  const rawOrigin = process.argv[2];
  if (!rawOrigin) {
    console.error("Usage: node scripts/smoke-live.mjs <origin-url>");
    process.exitCode = 1;
    return;
  }
  try {
    const report = await verifyLiveDeployment(rawOrigin);
    console.log(formatReport(report));
    if (!report.ok) {
      process.exitCode = 1;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Smoke check aborted: ${message}`);
    process.exitCode = 1;
  }
}

if (isDirectCliInvocation()) {
  await runCli();
}
