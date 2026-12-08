import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without a separate .d.ts declaration
import { formatReport, normalizeOrigin, verifyLiveDeployment } from "../scripts/smoke-live.mjs";

interface SmokeCheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

interface SmokeVerificationReport {
  ok: boolean;
  origin: string;
  checks: SmokeCheckResult[];
}

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const verify = verifyLiveDeployment as (
  origin: string,
  fetchImpl?: FetchFn,
) => Promise<SmokeVerificationReport>;
const normalize = normalizeOrigin as (rawOrigin: string) => string;
const renderReport = formatReport as (report: SmokeVerificationReport) => string;

const ORIGIN = "https://lr.example.test";
const CLAUDE_ORIGIN = "https://claude.ai";

interface MockOverrides {
  protectedResource?: (req: Request) => Response;
  authorizationServer?: (req: Request) => Response;
  mcpUnauthPost?: (req: Request) => Response;
  mcpOptions?: (req: Request) => Response;
  mcpOriginNullPost?: (req: Request) => Response;
  iconSvg?: (req: Request) => Response;
  iconPng?: (req: Request) => Response;
  landing?: (req: Request) => Response;
}

function createCompliantMockFetch(overrides: MockOverrides = {}): FetchFn {
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const originHeader = req.headers.get("Origin");

    if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      if (overrides.protectedResource) return overrides.protectedResource(req);
      return Response.json({
        resource: `${ORIGIN}/mcp`,
        authorization_servers: [ORIGIN],
        scopes_supported: ["lightroom:read"],
        resource_name: "Lightroom MCP",
      });
    }

    if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      if (overrides.authorizationServer) return overrides.authorizationServer(req);
      return Response.json({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/authorize`,
        token_endpoint: `${ORIGIN}/oauth/token`,
        registration_endpoint: `${ORIGIN}/oauth/register`,
        scopes_supported: ["lightroom:read", "lightroom:write", "lightroom"],
        client_id_metadata_document_supported: true,
      });
    }

    if (req.method === "OPTIONS" && url.pathname === "/mcp") {
      if (overrides.mcpOptions) return overrides.mcpOptions(req);
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": originHeader ?? "",
          "Access-Control-Allow-Methods": "*",
          "Access-Control-Allow-Headers": "Authorization, *",
        },
      });
    }

    if (req.method === "POST" && url.pathname === "/mcp" && originHeader === "null") {
      if (overrides.mcpOriginNullPost) return overrides.mcpOriginNullPost(req);
      return Response.json({ error: "forbidden_origin" }, { status: 403 });
    }

    if (req.method === "POST" && url.pathname === "/mcp") {
      if (overrides.mcpUnauthPost) return overrides.mcpUnauthPost(req);
      return new Response("Unauthorized", {
        status: 401,
        headers: {
          "WWW-Authenticate":
            `Bearer realm="OAuth", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="lightroom:read"`,
        },
      });
    }

    if (req.method === "GET" && url.pathname === "/icon.svg") {
      if (overrides.iconSvg) return overrides.iconSvg(req);
      return new Response("<svg xmlns='http://www.w3.org/2000/svg'></svg>", {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    if (req.method === "GET" && url.pathname === "/icon.png") {
      if (overrides.iconPng) return overrides.iconPng(req);
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Access-Control-Allow-Origin": "*",
        },
      });
    }

    if (req.method === "GET" && url.pathname === "/") {
      if (overrides.landing) return overrides.landing(req);
      return new Response("<!doctype html><title>Lightroom MCP</title>", {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "X-Frame-Options": "DENY",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy":
            "default-src 'none'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'",
        },
      });
    }

    return new Response(`Unexpected route: ${req.method} ${url.pathname}`, { status: 404 });
  };
}

describe("scripts/smoke-live.mjs (U8)", () => {
  it("normalizes trailing slashes and rejects malformed origin inputs", () => {
    expect(normalize("https://lr.example.com/")).toBe("https://lr.example.com");
    expect(normalize("  https://lr.example.com///  ")).toBe("https://lr.example.com");
    expect(() => normalize("")).toThrow(TypeError);
    expect(() => normalize("ftp://lr.example.com")).toThrow(TypeError);
    expect(() => normalize("https://lr.example.com/mcp")).toThrow(TypeError);
  });

  it("passes all checks against a compliant mock deployment and formats a crisp checklist", async () => {
    const report = await verify(`${ORIGIN}/`, createCompliantMockFetch());

    expect(report.ok).toBe(true);
    expect(report.origin).toBe(ORIGIN);
    expect(report.checks).toHaveLength(8);
    expect(report.checks.every((c) => c.ok)).toBe(true);

    const rendered = renderReport(report);
    expect(rendered).toContain(`Live smoke check for ${ORIGIN}:`);
    expect(rendered).toContain("Summary: 8/8 checks passed.");
    expect(rendered).not.toContain("[FAIL]");
  });

  it("passes all Worker-served checks against the real workerd entrypoint via SELF.fetch", async () => {
    const hybridFetch: FetchFn = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      // Cloudflare static assets + public/_headers are served by the Assets layer in production;
      // simulate only those two static files while exercising the real Worker for all other routes.
      if (url.pathname === "/icon.svg") {
        return new Response("<svg xmlns='http://www.w3.org/2000/svg'></svg>", {
          status: 200,
          headers: {
            "Content-Type": "image/svg+xml",
            "Access-Control-Allow-Origin": "*",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      if (url.pathname === "/icon.png") {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Access-Control-Allow-Origin": "*",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      return SELF.fetch(req);
    };

    const report = await verify(ORIGIN, hybridFetch);
    expect(report.checks.filter((c) => !c.ok)).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("fails when /icon.svg is missing Access-Control-Allow-Origin: *", async () => {
    const report = await verify(
      ORIGIN,
      createCompliantMockFetch({
        iconSvg: () =>
          new Response("<svg></svg>", {
            status: 200,
            headers: { "Content-Type": "image/svg+xml" },
          }),
      }),
    );

    expect(report.ok).toBe(false);
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.name).toContain("/icon.svg");
    expect(failed[0]!.detail).toContain('Access-Control-Allow-Origin "*"');
  });

  it("fails when /icon.png has empty body or wrong Content-Type", async () => {
    const report = await verify(
      ORIGIN,
      createCompliantMockFetch({
        iconPng: () =>
          new Response(new Uint8Array(0), {
            status: 200,
            headers: {
              "Content-Type": "text/plain",
              "Access-Control-Allow-Origin": "*",
            },
          }),
      }),
    );

    expect(report.ok).toBe(false);
    const failed = report.checks.find((c) => c.name.includes("/icon.png"));
    expect(failed?.ok).toBe(false);
    expect(failed?.detail).toContain("image/png");
    expect(failed?.detail).toContain("non-empty");
  });

  it("fails when client_id_metadata_document_supported is missing or false", async () => {
    const report = await verify(
      ORIGIN,
      createCompliantMockFetch({
        authorizationServer: () =>
          Response.json({
            issuer: ORIGIN,
            authorization_endpoint: `${ORIGIN}/authorize`,
            token_endpoint: `${ORIGIN}/oauth/token`,
            registration_endpoint: `${ORIGIN}/oauth/register`,
          }),
      }),
    );

    expect(report.ok).toBe(false);
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.name).toContain("oauth-authorization-server");
    expect(failed[0]!.detail).toContain("client_id_metadata_document_supported");
  });

  it("fails when unauthenticated POST /mcp omits 401 or required WWW-Authenticate fields", async () => {
    const report = await verify(
      ORIGIN,
      createCompliantMockFetch({
        mcpUnauthPost: () =>
          new Response("Unauthorized", {
            status: 401,
            headers: { "WWW-Authenticate": 'Bearer realm="OAuth"' },
          }),
      }),
    );

    expect(report.ok).toBe(false);
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.name).toContain("401");
    expect(failed[0]!.detail).toContain("resource_metadata=");
    expect(failed[0]!.detail).toContain('scope="lightroom:read"');

    const non401 = await verify(
      ORIGIN,
      createCompliantMockFetch({
        mcpUnauthPost: () => new Response("OK", { status: 200 }),
      }),
    );
    expect(non401.ok).toBe(false);
    expect(non401.checks.find((c) => c.name.includes("401"))?.detail).toContain("expected status 401");
  });

  it("fails a legacy deployment that only advertises the full-access 'lightroom' scope", async () => {
    const report = await verify(
      ORIGIN,
      createCompliantMockFetch({
        protectedResource: () =>
          Response.json({
            resource: `${ORIGIN}/mcp`,
            authorization_servers: [ORIGIN],
            scopes_supported: ["lightroom"],
            resource_name: "Lightroom MCP",
          }),
        mcpUnauthPost: () =>
          new Response("Unauthorized", {
            status: 401,
            headers: {
              "WWW-Authenticate":
                `Bearer realm="OAuth", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="lightroom"`,
            },
          }),
      }),
    );

    expect(report.ok).toBe(false);
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toHaveLength(2);
    const prm = failed.find((c) => c.name.includes("oauth-protected-resource"));
    expect(prm?.detail).toContain('"lightroom:read"');
    const unauth = failed.find((c) => c.name.includes("401"));
    expect(unauth?.detail).toContain('scope="lightroom:read"');
  });

  it("fails when POST /mcp with Origin: null does not return 403", async () => {
    const report = await verify(
      ORIGIN,
      createCompliantMockFetch({
        mcpOriginNullPost: () => new Response("Unauthorized", { status: 401 }),
      }),
    );

    expect(report.ok).toBe(false);
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.name).toContain("Origin: null");
    expect(failed[0]!.detail).toContain("expected status 403, got 401");
  });

  it("fails when OPTIONS /mcp CORS preflight rejects claude.ai or returns wrong status", async () => {
    const report = await verify(
      ORIGIN,
      createCompliantMockFetch({
        mcpOptions: () =>
          new Response(null, {
            status: 204,
            headers: { "Access-Control-Allow-Origin": "https://other.example" },
          }),
      }),
    );

    expect(report.ok).toBe(false);
    const failed = report.checks.find((c) => c.name.includes("OPTIONS /mcp"));
    expect(failed?.ok).toBe(false);
    expect(failed?.detail).toContain(CLAUDE_ORIGIN);
  });

  it("fails when protected resource metadata or landing page security headers are incomplete", async () => {
    const report = await verify(
      ORIGIN,
      createCompliantMockFetch({
        protectedResource: () =>
          Response.json({
            resource: `${ORIGIN}/mcp`,
            authorization_servers: [ORIGIN],
            scopes_supported: [],
            resource_name: "Wrong Name",
          }),
        landing: () =>
          new Response("<html></html>", {
            status: 200,
            headers: {
              "Content-Type": "text/html",
              "X-Frame-Options": "SAMEORIGIN",
              "Content-Security-Policy": "default-src 'none'",
            },
          }),
      }),
    );

    expect(report.ok).toBe(false);
    const failedNames = report.checks.filter((c) => !c.ok).map((c) => c.name);
    expect(failedNames).toHaveLength(2);
    expect(failedNames.some((n) => n.includes("oauth-protected-resource"))).toBe(true);
    expect(failedNames.some((n) => n.includes("GET /"))).toBe(true);
    const rendered = renderReport(report);
    expect(rendered).toContain("[FAIL]");
    expect(rendered).toContain("Summary: 6/8 checks passed.");
  });

  it("records network errors cleanly per check without throwing", async () => {
    const report = await verify(ORIGIN, async () => {
      throw new Error("ECONNREFUSED");
    });

    expect(report.ok).toBe(false);
    expect(report.checks).toHaveLength(8);
    expect(report.checks.every((c) => !c.ok && c.detail.includes("ECONNREFUSED"))).toBe(true);
  });
});
