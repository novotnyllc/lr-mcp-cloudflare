import { env, SELF } from "cloudflare:test";
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO_META_KEY,
} from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConfirmationCodec } from "../src/mcp/confirmation.ts";
import {
  SERVER_DESCRIPTION,
  TOOL_ANNOTATIONS,
  TOOL_NAMES,
  TOOL_PREFIX,
} from "../src/mcp/metadata.ts";
import {
  handleMcpRequest,
  MAX_MCP_REQUEST_BODY_BYTES,
  SERVER_CACHE_HINTS,
} from "../src/mcp/server.ts";
import { openToken } from "../src/crypto/hmac.ts";
import { MAX_VIEW_BASE64_BYTES } from "../src/mcp/tools/exports.ts";
import {
  ADOBE_IMS_ORIGIN,
  LIGHTROOM_API_ORIGIN,
  type Env,
  type Props,
} from "../src/types.ts";
import {
  lrJsonResponse,
  mockAdobeAccount,
  mockAdobeAlbum,
  mockAdobeAsset,
  mockAdobeCatalog,
  mockAdobePage,
  mockDevelopXmp,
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

let accountCounter = 0;
function uniqueAccountId(): string {
  accountCounter += 1;
  return `a00000000000000000000000${String(accountCounter).padStart(8, "0")}`;
}

function makeCtx(
  props: Props,
  auth?: {
    token: string;
    audience: string;
    scope: string[];
    clientId: string;
    expiresAt?: number;
  },
): ExecutionContext & {
  props: Props;
  auth?: {
    token: string;
    audience: string;
    scope: string[];
    clientId: string;
    expiresAt?: number;
  };
} {
  return {
    props,
    ...(auth ? { auth } : {}),
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext & {
    props: Props;
    auth?: {
      token: string;
      audience: string;
      scope: string[];
      clientId: string;
      expiresAt?: number;
    };
  };
}

async function seedVault(
  accountId: string,
  overrides?: {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    obtained_at?: number;
  },
) {
  const stub = testEnv.LR_VAULT.get(testEnv.LR_VAULT.idFromName(accountId));
  await stub.putTokens({
    access_token: overrides?.access_token ?? "valid-adobe-token",
    refresh_token: overrides?.refresh_token ?? "valid-adobe-refresh",
    expires_in: overrides?.expires_in ?? 86400,
    obtained_at: overrides?.obtained_at ?? Math.floor(Date.now() / 1000),
  });
  return stub;
}

function mockFetch(
  handler: (url: URL, init: RequestInit | undefined, request: Request) => Response | Promise<Response>,
) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return await handler(new URL(req.url), init, req);
  });
}

function mcpRequest(
  body: Record<string, unknown>,
  opts: {
    headers?: Record<string, string>;
    host?: string;
    origin?: string | null;
    accept?: string;
    signal?: AbortSignal;
  } = {},
): Request {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: opts.accept ?? "application/json, text/event-stream",
    Host: opts.host ?? HOST,
    ...(opts.headers ?? {}),
  });
  if (opts.origin !== undefined && opts.origin !== null) {
    headers.set("Origin", opts.origin);
  }
  return new Request(`${PUBLIC_ORIGIN}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

function mcp2026Request(
  method: string,
  params: Record<string, unknown> = {},
  opts: {
    id?: number | string;
    clientCapabilities?: Record<string, unknown>;
    progressToken?: string | number;
    requestState?: string;
    inputResponses?: Record<string, unknown>;
    origin?: string | null;
    accept?: string;
    signal?: AbortSignal;
  } = {},
): Request {
  const meta: Record<string, unknown> = {
    [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
    [CLIENT_CAPABILITIES_META_KEY]: opts.clientCapabilities ?? {},
    ...(opts.progressToken !== undefined ? { progressToken: opts.progressToken } : {}),
  };
  const fullParams: Record<string, unknown> = {
    ...params,
    _meta: meta,
    ...(opts.requestState !== undefined ? { requestState: opts.requestState } : {}),
    ...(opts.inputResponses !== undefined ? { inputResponses: opts.inputResponses } : {}),
  };
  const headers: Record<string, string> = {
    "MCP-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
  };
  if (method === "tools/call" && typeof params.name === "string") {
    headers["Mcp-Name"] = params.name;
  }
  return mcpRequest(
    {
      jsonrpc: "2.0",
      id: opts.id ?? 1,
      method,
      params: fullParams,
    },
    {
      headers,
      origin: opts.origin,
      accept: opts.accept,
      signal: opts.signal,
    },
  );
}

async function parseSseMessages(res: Response): Promise<Array<Record<string, unknown>>> {
  const text = await res.text();
  const messages: Array<Record<string, unknown>> = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim();
      if (payload) {
        messages.push(JSON.parse(payload) as Record<string, unknown>);
      }
    }
  }
  return messages;
}

async function parseJsonRpcResponse(res: Response): Promise<{
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
}> {
  const ct = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (ct.includes("application/json")) {
    return JSON.parse(text) as { result?: Record<string, unknown>; error?: Record<string, unknown> };
  }
  if (ct.includes("text/event-stream")) {
    const dataLine = text
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:"));
    if (!dataLine) throw new Error(`No data line in SSE response: ${text}`);
    return JSON.parse(dataLine.slice(5).trim()) as {
      result?: Record<string, unknown>;
      error?: Record<string, unknown>;
    };
  }
  throw new Error(`Unexpected Content-Type ${ct}: ${text}`);
}

async function callMcpTool(
  accountId: string,
  name: string,
  args: Record<string, unknown> = {},
  opts: { envOverride?: Env; origin?: string | null; accept?: string } = {},
) {
  const props: Props = {
    accountId,
    email: "alice@example.com",
    grantCreatedAt: Math.floor(Date.now() / 1000),
  };
  const req = mcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
    { origin: opts.origin, accept: opts.accept },
  );
  return handleMcpRequest(req, opts.envOverride ?? testEnv, makeCtx(props));
}

describe("MCP protocol, metadata, 19-tool surface, and 401 escape (U6)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("advertises full serverInfo, icons, and 3-layer steering on initialize", async () => {
    const accountId = uniqueAccountId();
    const props: Props = {
      accountId,
      email: "alice@example.com",
      grantCreatedAt: Math.floor(Date.now() / 1000),
    };
    const res = await handleMcpRequest(
      mcpRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      }),
      testEnv,
      makeCtx(props),
    );
    expect(res.status).toBe(200);
    const body = await parseJsonRpcResponse(res);
    const result = body.result as {
      serverInfo: {
        name: string;
        title?: string;
        version: string;
        description?: string;
        websiteUrl?: string;
        icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }>;
      };
      capabilities?: { tools?: { listChanged?: boolean } };
      instructions?: string;
    };

    expect(result.capabilities?.tools?.listChanged).toBe(false);
    expect(result.serverInfo.name).toBe("lightroom");
    expect(result.serverInfo.title).toBe("Lightroom MCP");
    expect(result.serverInfo.version).toBe("1.0.0");
    expect(result.serverInfo.description).toBe(SERVER_DESCRIPTION);
    expect(result.serverInfo.websiteUrl).toBe(PUBLIC_ORIGIN);
    expect(result.serverInfo.icons).toEqual([
      { src: `${PUBLIC_ORIGIN}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
      { src: `${PUBLIC_ORIGIN}/icon.png`, mimeType: "image/png", sizes: ["512x512"] },
    ]);

    const instructions = result.instructions ?? "";
    expect(instructions).toContain("Lightroom (cloud) catalog");
    expect(instructions).toContain("Creative Cloud");
    expect(instructions).toContain("Firefly");
    expect(instructions).toContain("Express");
    expect(instructions).toContain("Stock");
    expect(instructions).toContain("Fonts");
    expect(instructions).toContain("list_albums");
    expect(instructions).toContain("list_photos");
    expect(instructions).toContain("view_photos");
    expect(instructions).toContain("set_develop_xmp");
    expect(instructions).toContain("import_photo");
    expect(instructions).toContain("does NOT support deleting catalog assets");
    expect(instructions).not.toMatch(/\blr_[a-z_]+\b/);
    expect(instructions).not.toContain("lr_login");
    expect(instructions).not.toContain("lr_download_photos");
  });

  it("lists all 19 idiomatic tools with explicit 4-boolean annotations, icons, prefixes, and outputSchemas", async () => {
    const accountId = uniqueAccountId();
    const props: Props = {
      accountId,
      email: "alice@example.com",
      grantCreatedAt: Math.floor(Date.now() / 1000),
    };
    const res = await handleMcpRequest(
      mcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      testEnv,
      makeCtx(props),
    );
    expect(res.status).toBe(200);
    const body = await parseJsonRpcResponse(res);
    const tools = (body.result as {
      tools: Array<{
        name: string;
        title?: string;
        description?: string;
        inputSchema?: { type?: string; properties?: Record<string, { description?: string }> };
        outputSchema?: { type?: string };
        annotations?: Record<string, unknown>;
        icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }>;
      }>;
    }).tools;

    expect(tools).toHaveLength(19);
    const names = tools.map((t) => t.name);
    expect(new Set(names)).toEqual(new Set(EXPECTED_TOOL_NAMES));
    expect(new Set(names)).toEqual(new Set(TOOL_NAMES));

    // Zero legacy lr_* or nonexistent Partner API tool names
    for (const name of names) {
      expect(name.startsWith("lr_")).toBe(false);
    }
    expect(names).not.toContain("lr_login");
    expect(names).not.toContain("lr_download_photos");
    expect(names).not.toContain("delete_photo");
    expect(names).not.toContain("remove_from_album");

    for (const tool of tools) {
      const expectedAnn = TOOL_ANNOTATIONS[tool.name as keyof typeof TOOL_ANNOTATIONS];
      expect(tool.title).toBe(expectedAnn.title);
      expect(tool.title).toContain("Lightroom");
      expect(tool.description?.startsWith(TOOL_PREFIX)).toBe(true);
      expect(tool.description).not.toMatch(/\blr_[a-z_]+\b/);
      expect(tool.icons).toEqual([
        { src: `${PUBLIC_ORIGIN}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
        { src: `${PUBLIC_ORIGIN}/icon.png`, mimeType: "image/png", sizes: ["512x512"] },
      ]);

      // All 4 booleans explicitly declared (never omitted/undefined)
      expect(tool.annotations).toEqual({
        title: expectedAnn.title,
        readOnlyHint: expectedAnn.readOnlyHint,
        destructiveHint: expectedAnn.destructiveHint,
        idempotentHint: expectedAnn.idempotentHint,
        openWorldHint: expectedAnn.openWorldHint,
      });

      // Every input property has a description
      expect(tool.inputSchema?.type).toBe("object");
      for (const [param, schema] of Object.entries(tool.inputSchema?.properties ?? {})) {
        expect(schema.description, `${tool.name}.${param} missing description`).toBeTruthy();
      }

      // 18 non-image tools define outputSchema; view_photos omits it per KTD7
      if (tool.name === "view_photos") {
        expect(tool.outputSchema).toBeUndefined();
      } else {
        expect(tool.outputSchema?.type, `${tool.name} missing outputSchema`).toBe("object");
      }
    }
  });

  describe("custom-domain Host, Origin, and ALLOWED_EMAILS validation (AE1, AE4)", () => {
    const props = (): Props => ({
      accountId: uniqueAccountId(),
      email: "alice@example.com",
      grantCreatedAt: Math.floor(Date.now() / 1000),
    });
    const listBody = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

    it("allows absent Origin, HTTPS origins, and loopback HTTP origins", async () => {
      for (const origin of [
        null,
        "https://claude.ai",
        "https://chatgpt.com",
        "http://localhost:6274",
        "http://127.0.0.1:6274",
        "http://[::1]:6274",
      ]) {
        const res = await handleMcpRequest(
          mcpRequest(listBody, { origin }),
          testEnv,
          makeCtx(props()),
        );
        expect(res.status, `origin=${origin}`).toBe(200);
        expect(res.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
      }
    });

    it("rejects Origin: null, remote plain http:, malformed origins, and spoofed Host with 403", async () => {
      for (const origin of [
        "null",
        "",
        "http://evil.example",
        "http://192.168.1.5:8080",
        "https://claude.ai/extra-path",
        "javascript:alert(1)",
        "not-a-url",
      ]) {
        const res = await handleMcpRequest(
          mcpRequest(listBody, { origin }),
          testEnv,
          makeCtx(props()),
        );
        expect(res.status, `origin=${origin}`).toBe(403);
      }

      const badHost = await handleMcpRequest(
        mcpRequest(listBody, { host: "evil.example", origin: "https://claude.ai" }),
        testEnv,
        makeCtx(props()),
      );
      expect(badHost.status).toBe(403);
    });

    it("enforces fail-closed ALLOWED_EMAILS on /mcp without wiping DO tokens", async () => {
      const accountId = uniqueAccountId();
      const stub = await seedVault(accountId);
      const restrictedEnv: Env = { ...testEnv, ALLOWED_EMAILS: "bob@example.com" };
      const res = await handleMcpRequest(
        mcpRequest(listBody),
        restrictedEnv,
        makeCtx({
          accountId,
          email: "alice@example.com",
          grantCreatedAt: Math.floor(Date.now() / 1000),
        }),
      );
      expect(res.status).toBe(403);
      expect(await stub.getAccessToken()).toBe("valid-adobe-token");
    });
  });

  it("isolates partial failures, bounds concurrency <= 4, and enforces 3.5 MB base64 budget in view_photos (AE5)", async () => {
    const accountId = uniqueAccountId();
    await seedVault(accountId);

    const id1 = "11111111111111111111111111111101";
    const id2 = "11111111111111111111111111111102";
    const idMissing = "11111111111111111111111111111103";
    const idVideo = "11111111111111111111111111111104";
    const id3 = "11111111111111111111111111111105";
    const id4 = "11111111111111111111111111111106";

    // ~1.2 MB raw each -> ~1.6 MB base64 each -> 2 fit within 3.5 MB, 3rd would exceed 3.5 MB
    const bigJpeg = new Uint8Array(1_200_000);
    bigJpeg.fill(0xab);

    let inFlight = 0;
    let maxInFlight = 0;

    mockFetch(async (url) => {
      if (url.origin !== LIGHTROOM_API_ORIGIN) {
        return new Response("unexpected origin", { status: 500 });
      }
      if (url.pathname === "/v2/catalog") {
        return lrJsonResponse(mockAdobeCatalog());
      }
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await Promise.resolve();
        if (url.pathname.includes(idMissing)) {
          return lrJsonResponse({ code: 404, description: "Not found" }, 404);
        }
        if (url.pathname.includes(idVideo)) {
          return lrJsonResponse({ code: 404, description: "No 2048 rendition for video" }, 404);
        }
        return new Response(bigJpeg.slice(), {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      } finally {
        inFlight -= 1;
      }
    });

    const res = await callMcpTool(accountId, "view_photos", {
      asset_ids: [id1, idMissing, idVideo, id2, id3, id4],
      size: "2048",
    });
    expect(res.status).toBe(200);
    expect(maxInFlight).toBeLessThanOrEqual(4);

    const rpc = await parseJsonRpcResponse(res);
    const toolResult = rpc.result as {
      isError?: boolean;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
    expect(toolResult.isError).not.toBe(true);

    const images = toolResult.content.filter((c) => c.type === "image");
    const texts = toolResult.content.filter((c) => c.type === "text");
    expect(images).toHaveLength(2);
    const totalBase64 = images.reduce((sum, img) => sum + (img.data?.length ?? 0), 0);
    expect(totalBase64).toBeLessThanOrEqual(MAX_VIEW_BASE64_BYTES);
    expect(totalBase64).toBeGreaterThan(3_000_000);

    const summary = texts.map((t) => t.text ?? "").join("\n");
    expect(summary).toContain(id1);
    expect(summary).toContain(id2);
    expect(summary).toContain(idMissing);
    expect(summary).toContain(idVideo);
    expect(summary).toContain("omitted_asset_ids");
    expect(summary).toContain(id3);
    expect(summary).toContain(id4);
    expect(summary).toContain("view_photos");
    expect(summary).not.toContain("lr_view_photos");
  });

  it("returns conforming structuredContent + TextContent across read, album, and export tools", async () => {
    const accountId = uniqueAccountId();
    await seedVault(accountId);

    const folder = mockAdobeAlbum({
      id: TEST_IDS.projectSetId,
      subtype: "collection_set",
      payload: { name: "Trips" },
    });
    const child = mockAdobeAlbum({
      id: TEST_IDS.albumId,
      subtype: "collection",
      payload: { name: "Busan", parent: { id: TEST_IDS.projectSetId } },
    });

    mockFetch((url, init, req) => {
      const method = (init?.method ?? req.method).toUpperCase();
      if (url.pathname === "/v2/account") {
        return lrJsonResponse(mockAdobeAccount({ id: accountId }));
      }
      if (url.pathname === "/v2/catalog") {
        return lrJsonResponse(mockAdobeCatalog());
      }
      if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/albums` && method === "GET") {
        return lrJsonResponse(mockAdobePage([folder, child]));
      }
      if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets` && method === "GET") {
        return lrJsonResponse(mockAdobePage([mockAdobeAsset({ id: TEST_IDS.assetId1 })]));
      }
      if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}` && method === "GET") {
        return lrJsonResponse(mockAdobeAsset({ id: TEST_IDS.assetId1 }));
      }
      if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/xmp/develop` && method === "GET") {
        return new Response(mockDevelopXmp({ exposure: "+0.75" }), {
          status: 200,
          headers: { "Content-Type": "application/rdf+xml" },
        });
      }
      if (/^\/v2\/catalogs\/[a-f0-9]{32}\/albums\/[a-f0-9]{32}$/.test(url.pathname) && method === "PUT") {
        return new Response(null, { status: 201 });
      }
      if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/exports` && method === "POST") {
        return lrJsonResponse({ id: "exp-123" }, 202);
      }
      if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/exports/exp-123` && method === "GET") {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      return new Response(`Unhandled mock: ${method} ${url.href}`, { status: 404 });
    });

    // 1. get_account
    const accountRes = await parseJsonRpcResponse(await callMcpTool(accountId, "get_account"));
    const accountOut = (accountRes.result as { structuredContent: { account: { email: string } } }).structuredContent;
    expect(accountOut.account.email).toBe("alice@example.com");

    // 2. list_albums (with nested folder path)
    const albumsRes = await parseJsonRpcResponse(await callMcpTool(accountId, "list_albums", { query: "busan" }));
    const albumsOut = (albumsRes.result as {
      structuredContent: { albums: Array<{ id: string; path: string }>; total_returned: number };
    }).structuredContent;
    expect(albumsOut.total_returned).toBe(1);
    expect(albumsOut.albums[0].path).toBe("Trips / Busan");

    // 3. list_photos
    const photosRes = await parseJsonRpcResponse(await callMcpTool(accountId, "list_photos", { limit: 10 }));
    const photosOut = (photosRes.result as {
      structuredContent: { items: Array<{ id: string }>; total_returned: number; has_more: boolean };
    }).structuredContent;
    expect(photosOut.total_returned).toBe(1);
    expect(photosOut.items[0].id).toBe(TEST_IDS.assetId1);
    expect(photosOut.has_more).toBe(false);

    // 4. get_photo
    const photoRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "get_photo", { asset_id: TEST_IDS.assetId1, develop_mode: "summary" }),
    );
    const photoOut = (photoRes.result as {
      structuredContent: { asset: { id: string; develop: { summary: { Exposure2012: number } } } };
    }).structuredContent;
    expect(photoOut.asset.id).toBe(TEST_IDS.assetId1);
    expect(photoOut.asset.develop.summary.Exposure2012).toBe(0.75);

    // 5. create_project_album
    const createdRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "create_project_album", { name: "Best of 2026" }),
    );
    const createdOut = (createdRes.result as {
      structuredContent: { album: { name: string; subtype: string } };
    }).structuredContent;
    expect(createdOut.album.name).toBe("Best of 2026");
    expect(createdOut.album.subtype).toBe("project");

    // 6. request_export (C2PA export ready on probe) + get_export
    const exportRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "request_export", {
        asset_id: TEST_IDS.assetId1,
        kind: "c2pa_export",
        long_side: "4096",
        include_actions: true,
      }),
    );
    const exportOut = (exportRes.result as {
      structuredContent: { status: string; export_handle: string; download_url: string };
    }).structuredContent;
    expect(exportOut.status).toBe("ready");
    expect(exportOut.export_handle).toBeTruthy();
    expect(exportOut.download_url).toMatch(/^https:\/\/lr\.example\.test\/download\//);

    const getExportRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "get_export", { export_handle: exportOut.export_handle }),
    );
    const getExportOut = (getExportRes.result as {
      structuredContent: { status: string; download_url: string };
    }).structuredContent;
    expect(getExportOut.status).toBe("ready");
    expect(getExportOut.download_url).toMatch(/^https:\/\/lr\.example\.test\/download\//);
  });

  it("enforces XMP guardrails in get_develop_xmp and set_develop_xmp (AE8)", async () => {
    const accountId = uniqueAccountId();
    await seedVault(accountId);

    const sourceXmp = mockDevelopXmp({
      exposure: "+1.25",
      includeCrop: true,
      includeUpright: true,
      includeMasks: true,
      includeRetouch: true,
    });
    const targetXmp = mockDevelopXmp({ exposure: "0.0", includeCrop: true }).replace(
      'crs:CropAngle="1.5"',
      'crs:CropAngle="4.25"',
    );
    let putCalls = 0;
    let uploadedXml = "";

    mockFetch(async (url, init, req) => {
      const method = (init?.method ?? req.method).toUpperCase();
      if (url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog());
      if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId2}/xmp/develop` && method === "GET") {
        return new Response(sourceXmp, { status: 200 });
      }
      if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/xmp/develop` && method === "GET") {
        return new Response(targetXmp, { status: 200 });
      }
      if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/xmp/develop` && method === "PUT") {
        putCalls += 1;
        uploadedXml = await req.text();
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    });

    // Partial XML snippet rejected without calling PUT /xmp/develop
    const badRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "set_develop_xmp", {
        asset_id: TEST_IDS.assetId1,
        xmp_xml: "<crs:Exposure2012>+1.0</crs:Exposure2012>",
      }),
    );
    expect((badRes.result as { isError?: boolean }).isError).toBe(true);
    expect(putCalls).toBe(0);

    // Copy-from-asset strips source crop/upright/spot/mask geometry by default while preserving target crop
    const copyRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "set_develop_xmp", {
        asset_id: TEST_IDS.assetId1,
        copy_from_asset_id: TEST_IDS.assetId2,
      }),
    );
    const copyOut = (copyRes.result as {
      structuredContent: { updated: boolean; mode: string; geometry_stripped: boolean };
    }).structuredContent;
    expect(copyOut.updated).toBe(true);
    expect(copyOut.mode).toBe("copy_from_asset");
    expect(copyOut.geometry_stripped).toBe(true);
    expect(putCalls).toBe(1);
    expect(uploadedXml).toContain('crs:Exposure2012="+1.25"');
    expect(uploadedXml).toContain('crs:CropAngle="4.25"'); // target crop preserved
    expect(uploadedXml).not.toContain("MaskGroupBasedCorrections");
    expect(uploadedXml).not.toContain("RetouchAreas");
    expect(uploadedXml).not.toContain("PerspectiveUpright");
  });

  it("enforces SSRF, content-type, quota, and orphan-free upload_session guardrails in import_photo (AE8)", async () => {
    const accountId = uniqueAccountId();
    await seedVault(accountId);

    let storageUsed = 125_000_000_000;
    const storageLimit = 1_000_000_000_000;
    let putAssetCalls = 0;

    mockFetch((url, init, req) => {
      const method = (init?.method ?? req.method).toUpperCase();
      if (url.origin === LIGHTROOM_API_ORIGIN) {
        if (url.pathname === "/v2/account") {
          return lrJsonResponse(
            mockAdobeAccount({
              id: accountId,
              entitlement: { status: "subscriber", storage: { limit: storageLimit, used: storageUsed } },
            }),
          );
        }
        if (url.pathname === "/v2/catalog") {
          return lrJsonResponse(mockAdobeCatalog());
        }
        if (/^\/v2\/catalogs\/[a-f0-9]{32}\/assets\/[a-f0-9]{32}$/.test(url.pathname) && method === "PUT") {
          putAssetCalls += 1;
          return new Response(null, { status: 201 });
        }
      }
      if (url.origin === "https://photos.example") {
        if (url.pathname === "/redirect.jpg") {
          return new Response(null, {
            status: 302,
            headers: { Location: "http://photos.example/insecure.jpg" },
          });
        }
        if (url.pathname === "/page.html") {
          return new Response("<html>not an image</html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }
        if (url.pathname === "/oversized.jpg") {
          return new Response(new Uint8Array(2048), {
            status: 200,
            headers: { "Content-Type": "image/jpeg" },
          });
        }
      }
      return new Response("unexpected", { status: 404 });
    });

    // 1. Rejects HTTP redirect downgrade without creating an asset
    const downgradeRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "import_photo", {
        mode: "source_url",
        source_url: "https://photos.example/redirect.jpg",
        filename: "photo.jpg",
      }),
    );
    expect((downgradeRes.result as { structuredContent: { status: string } }).structuredContent.status).toBe("rejected");

    // 2. Rejects self-origin URL (PUBLIC_ORIGIN)
    const selfOriginRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "import_photo", {
        mode: "source_url",
        source_url: `${PUBLIC_ORIGIN}/icon.png`,
        filename: "icon.png",
      }),
    );
    expect((selfOriginRes.result as { structuredContent: { status: string } }).structuredContent.status).toBe("rejected");

    // 3. Rejects disallowed Content-Type
    const badTypeRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "import_photo", {
        mode: "source_url",
        source_url: "https://photos.example/page.html",
        filename: "page.jpg",
      }),
    );
    expect((badTypeRes.result as { structuredContent: { status: string } }).structuredContent.status).toBe("rejected");

    // 4. Rejects stream exceeding max_bytes
    const oversizedRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "import_photo", {
        mode: "source_url",
        source_url: "https://photos.example/oversized.jpg",
        filename: "big.jpg",
        max_bytes: 512,
      }),
    );
    expect((oversizedRes.result as { structuredContent: { status: string } }).structuredContent.status).toBe("rejected");

    // 5. Rejects upload_session when storage quota is exhausted
    storageUsed = storageLimit;
    const fullRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "import_photo", {
        mode: "upload_session",
        filename: "new.jpg",
        content_type: "image/jpeg",
      }),
    );
    expect((fullRes.result as { structuredContent: { status: string } }).structuredContent.status).toBe("rejected");

    // 6. upload_session with headroom mints 10-min signed PUT /upload/:token WITHOUT calling PUT /assets/{id}
    //    and ALWAYS caps sealed maxBytes to 500 MiB when max_bytes is omitted.
    storageUsed = 125_000_000_000;
    const sessionRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "import_photo", {
        mode: "upload_session",
        filename: "sunset.jpg",
        content_type: "image/jpeg",
      }),
    );
    const sessionOut = (sessionRes.result as {
      structuredContent: { status: string; asset_id: string; upload_url: string; max_chunk_bytes: number };
    }).structuredContent;
    expect(sessionOut.status).toBe("upload_ready");
    expect(sessionOut.asset_id).toMatch(/^[a-f0-9]{32}$/);
    expect(sessionOut.upload_url).toMatch(/^https:\/\/lr\.example\.test\/upload\//);
    expect(sessionOut.max_chunk_bytes).toBe(95 * 1024 * 1024);

    // Confirm token enforces 500 MiB ceiling even when max_bytes is omitted and Adobe headroom > 500 MiB
    const sealedToken = sessionOut.upload_url.split("/upload/")[1] ?? "";
    const opened = await openToken<{ exp: number; maxBytes?: number }>(
      testEnv.ADOBE_CLIENT_SECRET,
      "lr-mcp:transfer-v1",
      sealedToken,
    );
    expect(opened.ok).toBe(true);
    if (opened.ok) expect(opened.payload.maxBytes).toBe(500 * 1024 * 1024);

    const oversizedChunkRes = await SELF.fetch(sessionOut.upload_url, {
      method: "PUT",
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Range": `bytes 0-9/${500 * 1024 * 1024 + 1}`,
      },
      body: new Uint8Array(10),
    });
    expect(oversizedChunkRes.status).toBe(413);

    // Zero orphan PUT /assets/{id} calls across all rejections and deferred upload_session!
    expect(putAssetCalls).toBe(0);
  });

  it("caps upload_session at 500 MiB when max_bytes is omitted and Adobe omits storage entitlement", async () => {
    const accountId = uniqueAccountId();
    await seedVault(accountId);
    mockFetch((url) => {
      if (url.origin === LIGHTROOM_API_ORIGIN) {
        if (url.pathname === "/v2/account") {
          return lrJsonResponse({ id: accountId, email: "alice@example.com" });
        }
        if (url.pathname === "/v2/catalog") {
          return lrJsonResponse(mockAdobeCatalog());
        }
      }
      return new Response("unexpected", { status: 404 });
    });

    const sessionRes = await parseJsonRpcResponse(
      await callMcpTool(accountId, "import_photo", {
        mode: "upload_session",
        filename: "nostorage.jpg",
        content_type: "image/jpeg",
      }),
    );
    const sessionOut = (sessionRes.result as {
      structuredContent: { status: string; upload_url: string };
    }).structuredContent;
    expect(sessionOut.status).toBe("upload_ready");

    const sealedToken = sessionOut.upload_url.split("/upload/")[1] ?? "";
    const opened = await openToken<{ exp: number; maxBytes?: number }>(
      testEnv.ADOBE_CLIENT_SECRET,
      "lr-mcp:transfer-v1",
      sealedToken,
    );
    expect(opened.ok).toBe(true);
    if (opened.ok) expect(opened.payload.maxBytes).toBe(500 * 1024 * 1024);

    const oversizedChunkRes = await SELF.fetch(sessionOut.upload_url, {
      method: "PUT",
      headers: {
        "Content-Type": "image/jpeg",
        "Content-Range": `bytes 0-9/${500 * 1024 * 1024 + 1}`,
      },
      body: new Uint8Array(10),
    });
    expect(oversizedChunkRes.status).toBe(413);
  });

  describe("deterministic JSON-mode 401 escape under Accept: application/json, text/event-stream (AE2)", () => {
    it("returns HTTP 401 + RFC 9728 WWW-Authenticate when DO has no Adobe tokens (preflight)", async () => {
      const accountId = uniqueAccountId();
      const res = await callMcpTool(accountId, "get_account", {}, {
        origin: "https://claude.ai",
        accept: "application/json, text/event-stream",
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("Content-Type")).toContain("application/json");
      const wwwAuth = res.headers.get("WWW-Authenticate") ?? "";
      expect(wwwAuth).toContain('Bearer realm="OAuth"');
      expect(wwwAuth).toContain('error="invalid_token"');
      expect(wwwAuth).toContain(`resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
      expect(wwwAuth).toContain('scope="lightroom:read"');
      expect(res.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("invalid_token");
    });

    it("returns HTTP 401 + RFC 9728 WWW-Authenticate when reactive mid-tool 401 hits Adobe invalid_grant", async () => {
      const accountId = uniqueAccountId();
      await seedVault(accountId, { access_token: "revoked-at-adobe" });

      mockFetch((url) => {
        if (url.origin === LIGHTROOM_API_ORIGIN && url.pathname === "/v2/account") {
          return new Response("Unauthorized", { status: 401 });
        }
        if (url.origin === ADOBE_IMS_ORIGIN && url.pathname === "/ims/token/v3") {
          return new Response(
            JSON.stringify({ error: "invalid_grant", error_description: "Refresh token revoked" }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 404 });
      });

      const res = await callMcpTool(accountId, "get_account", {}, {
        origin: "https://claude.ai",
        accept: "application/json, text/event-stream",
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("Content-Type")).toContain("application/json");
      const wwwAuth = res.headers.get("WWW-Authenticate") ?? "";
      expect(wwwAuth).toContain(`resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
      expect(wwwAuth).toContain('scope="lightroom:read"');
      expect(res.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
    });
  });

  it("wires Worker entrypoint routes (/, RFC 9728 discovery, unauthenticated /mcp 401)", async () => {
    const landing = await SELF.fetch(`${PUBLIC_ORIGIN}/`);
    expect(landing.status).toBe(200);
    expect(landing.headers.get("X-Frame-Options")).toBe("DENY");
    expect(landing.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(await landing.text()).toContain(`${PUBLIC_ORIGIN}/mcp`);

    const prm = await SELF.fetch(`${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(prm.status).toBe(200);
    const prmJson = (await prm.json()) as {
      resource: string;
      resource_name: string;
      scopes_supported: string[];
    };
    expect(prmJson.resource).toBe(`${PUBLIC_ORIGIN}/mcp`);
    expect(prmJson.resource_name).toBe("Lightroom MCP");
    expect(prmJson.scopes_supported).toEqual(["lightroom:read"]);

    const unauth = await SELF.fetch(`${PUBLIC_ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("WWW-Authenticate")).toContain("oauth-protected-resource");

    // Pre-OAuth Origin validation rejects invalid origins with 403 even unauthenticated & on OPTIONS
    const badUnauthOrigin = await SELF.fetch(`${PUBLIC_ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(badUnauthOrigin.status).toBe(403);

    const badPreflightOrigin = await SELF.fetch(`${PUBLIC_ORIGIN}/mcp`, {
      method: "OPTIONS",
      headers: { Origin: "http://evil.example" },
    });
    expect(badPreflightOrigin.status).toBe(403);
  });

  describe("pre-ship hardening regressions", () => {
    it("enforces 4 MiB request cap (413) and lightroom scope check (403 insufficient_scope) on /mcp", async () => {
      const accountId = uniqueAccountId();
      const props: Props = {
        accountId,
        email: "alice@example.com",
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };

      // Missing lightroom:read scope in ctx.auth -> 403 insufficient_scope
      const wrongScopeCtx = makeCtx(props, {
        token: "tok",
        clientId: "test-client",
        audience: `${PUBLIC_ORIGIN}/mcp`,
        scope: ["other"],
      });
      const scopeRes = await handleMcpRequest(
        mcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        testEnv,
        wrongScopeCtx,
      );
      expect(scopeRes.status).toBe(403);
      const scopeWwwAuth = scopeRes.headers.get("WWW-Authenticate") ?? "";
      expect(scopeWwwAuth).toContain('error="insufficient_scope"');
      expect(scopeWwwAuth).toContain('scope="lightroom:read"');
      expect(scopeWwwAuth).toContain(
        `resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
      );

      // Legacy full-access `lightroom` scope still passes baseline read gate
      const legacyScopeCtx = makeCtx(props, {
        token: "tok-legacy",
        clientId: "test-client",
        audience: `${PUBLIC_ORIGIN}/mcp`,
        scope: ["lightroom"],
      });
      const legacyScopeRes = await handleMcpRequest(
        mcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        testEnv,
        legacyScopeCtx,
      );
      expect(legacyScopeRes.status).toBe(200);

      // Declared Content-Length > 4 MiB -> 413
      const declaredTooLarge = new Request(`${PUBLIC_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: HOST,
          "Content-Length": String(MAX_MCP_REQUEST_BODY_BYTES + 1),
        },
        body: "{}",
      });
      const res1 = await handleMcpRequest(declaredTooLarge, testEnv, makeCtx(props));
      expect(res1.status).toBe(413);

      // Chunked stream > 4 MiB without Content-Length -> 413
      const chunk = new Uint8Array(1024 * 1024).fill(0x20);
      const bigStream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 5; i++) controller.enqueue(chunk);
          controller.close();
        },
      });
      const streamedTooLarge = new Request(`${PUBLIC_ORIGIN}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Host: HOST },
        body: bigStream,
      });
      const res2 = await handleMcpRequest(streamedTooLarge, testEnv, makeCtx(props));
      expect(res2.status).toBe(413);
    });

    it("does not enter a 401 reauth loop when IMS refresh succeeds but Lightroom still returns 401", async () => {
      const accountId = uniqueAccountId();
      await seedVault(accountId, { access_token: "stale-tok" });

      mockFetch((url) => {
        if (url.origin === ADOBE_IMS_ORIGIN && url.pathname === "/ims/token/v3") {
          return Response.json({
            access_token: "fresh-ims-tok",
            refresh_token: "fresh-ims-rt",
            expires_in: 86400,
          });
        }
        if (url.origin === LIGHTROOM_API_ORIGIN && url.pathname === "/v2/account") {
          return new Response("Unauthorized", { status: 401 });
        }
        return new Response("unexpected", { status: 404 });
      });

      const res = await callMcpTool(accountId, "get_account");
      expect(res.status).toBe(200);
      const rpc = await parseJsonRpcResponse(res);
      expect((rpc.result as { isError?: boolean }).isError).toBe(true);
    });

    it("list_albums with include_counts filters, sorts by full path, and slices BEFORE counting", async () => {
      const accountId = uniqueAccountId();
      await seedVault(accountId);
      const albumZ = mockAdobeAlbum({ id: TEST_IDS.assetId1, subtype: "collection", payload: { name: "Zebra" } });
      const albumA = mockAdobeAlbum({ id: TEST_IDS.assetId2, subtype: "collection", payload: { name: "Alpha" } });
      const countedIds: string[] = [];

      mockFetch((url) => {
        if (url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog());
        if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/albums`) {
          return lrJsonResponse(mockAdobePage([albumZ, albumA]));
        }
        const match = /^\/v2\/catalogs\/[a-f0-9]{32}\/albums\/([a-f0-9]{32})\/assets$/.exec(url.pathname);
        if (match) {
          countedIds.push(match[1]);
          return lrJsonResponse(mockAdobePage([mockAdobeAsset()]));
        }
        return new Response("unexpected", { status: 404 });
      });

      const res = await parseJsonRpcResponse(
        await callMcpTool(accountId, "list_albums", { include_counts: true, limit: 1 }),
      );
      const out = (res.result as {
        structuredContent: { albums: Array<{ id: string; name: string; assetCount: number }> };
      }).structuredContent;
      expect(out.albums).toHaveLength(1);
      expect(out.albums[0].name).toBe("Alpha");
      expect(out.albums[0].assetCount).toBe(1);
      expect(countedIds).toEqual([TEST_IDS.assetId2]);
    });

    it("view_photos keeps smaller subsequent images after an oversized first image and returns isError when all fail", async () => {
      const accountId = uniqueAccountId();
      await seedVault(accountId);
      const hugeId = "22222222222222222222222222222201";
      const smallId = "22222222222222222222222222222202";
      const cancelHuge = vi.fn();

      mockFetch((url) => {
        if (url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog());
        if (url.pathname.includes(hugeId)) {
          return new Response(new ReadableStream({ cancel: cancelHuge }), {
            status: 200,
            headers: {
              "Content-Type": "image/jpeg",
              "Content-Length": String(4_000_000),
            },
          });
        }
        if (url.pathname.includes(smallId)) {
          return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
            status: 200,
            headers: { "Content-Type": "image/jpeg" },
          });
        }
        return new Response("not found", { status: 404 });
      });

      const mixedRpc = await parseJsonRpcResponse(
        await callMcpTool(accountId, "view_photos", { asset_ids: [hugeId, smallId], size: "2048" }),
      );
      const mixed = mixedRpc.result as {
        isError?: boolean;
        content: Array<{ type: string; text?: string }>;
      };
      expect(mixed.isError).not.toBe(true);
      expect(mixed.content.filter((c) => c.type === "image")).toHaveLength(1);
      expect(mixed.content[0].text).toContain(smallId);
      expect(mixed.content[0].text).toContain(hugeId);
      expect(cancelHuge).toHaveBeenCalledTimes(1);

      // All requested photos fail -> isError: true
      const failRpc = await parseJsonRpcResponse(
        await callMcpTool(accountId, "view_photos", {
          asset_ids: ["22222222222222222222222222222203", "22222222222222222222222222222204"],
        }),
      );
      expect((failRpc.result as { isError?: boolean }).isError).toBe(true);
    });

    it("enforces album input validation, preserves filename across pending export_handle, and emits JSON text fallback", async () => {
      const accountId = uniqueAccountId();
      await seedVault(accountId);
      let probeCalls = 0;

      mockFetch((url, init, req) => {
        const method = (init?.method ?? req.method).toUpperCase();
        if (url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog());
        if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets` && method === "GET") {
          return lrJsonResponse(
            mockAdobePage([mockAdobeAsset({ id: TEST_IDS.assetId1 }), mockAdobeAsset({ id: TEST_IDS.assetId2 })]),
          );
        }
        if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/exports` && method === "POST") {
          return lrJsonResponse({ id: "exp-pending" }, 202);
        }
        if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/exports/exp-pending` && method === "GET") {
          probeCalls += 1;
          // Stay pending during request_export polling, ready on get_export
          return new Response(null, { status: probeCalls <= 4 ? 202 : 200 });
        }
        if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId2}/xmp/develop` && method === "GET") {
          return new Response(JSON.stringify({ code: 1000, errors: { asset: ["not found"] } }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("unexpected", { status: 404 });
      });

      // 1. Rejects javascript: remote_href
      const badHref = await parseJsonRpcResponse(
        await callMcpTool(accountId, "create_project_album", {
          name: "Bad",
          remote_href: "javascript:alert(1)",
        }),
      );
      expect((badHref.result as { isError?: boolean }).isError).toBe(true);

      // 2. Rejects both items and asset_ids in add_photos_to_project_album
      const bothInputs = await parseJsonRpcResponse(
        await callMcpTool(accountId, "add_photos_to_project_album", {
          album_id: TEST_IDS.projectAlbumId,
          asset_ids: [TEST_IDS.assetId1],
          items: [{ asset_id: TEST_IDS.assetId2 }],
        }),
      );
      expect((bothInputs.result as { isError?: boolean }).isError).toBe(true);

      // 3. Rejects invalid non-lex64 order key
      const badOrder = await parseJsonRpcResponse(
        await callMcpTool(accountId, "add_photos_to_project_album", {
          album_id: TEST_IDS.projectAlbumId,
          items: [{ asset_id: TEST_IDS.assetId1, order: "bad order!" }],
        }),
      );
      expect((badOrder.result as { isError?: boolean }).isError).toBe(true);

      // 4. list_photos includes next_cursor in text summary AND serialized JSON fallback
      const listRes = await parseJsonRpcResponse(
        await callMcpTool(accountId, "list_photos", { limit: 1 }),
      );
      const listResult = listRes.result as {
        content: Array<{ type: string; text: string }>;
        structuredContent: { next_cursor: string };
      };
      expect(listResult.structuredContent.next_cursor).toBeTruthy();
      expect(listResult.content[0].text).toContain(listResult.structuredContent.next_cursor);
      expect(listResult.content.length).toBeGreaterThanOrEqual(2);
      expect(JSON.parse(listResult.content[1].text)).toEqual(listResult.structuredContent);

      // 5. get_develop_xmp returns isError on errors.asset 404
      const missingXmp = await parseJsonRpcResponse(
        await callMcpTool(accountId, "get_develop_xmp", { asset_id: TEST_IDS.assetId2 }),
      );
      expect((missingXmp.result as { isError?: boolean }).isError).toBe(true);

      // 6. Pending request_export preserves filename inside export_handle -> get_export download token
      const reqExp = await parseJsonRpcResponse(
        await callMcpTool(accountId, "request_export", {
          asset_id: TEST_IDS.assetId1,
          kind: "c2pa_export",
          filename: "SunsetPrint.jpg",
        }),
      );
      const reqOut = (reqExp.result as {
        structuredContent: { status: string; export_handle: string };
      }).structuredContent;
      expect(reqOut.status).toBe("pending");

      const getExp = await parseJsonRpcResponse(
        await callMcpTool(accountId, "get_export", { export_handle: reqOut.export_handle }),
      );
      const getOut = (getExp.result as {
        structuredContent: { status: string; download_url: string };
      }).structuredContent;
      expect(getOut.status).toBe("ready");
      const token = getOut.download_url.split("/download/")[1]!;
      const opened = await openToken<{ filename?: string; exp: number }>(
        testEnv.ADOBE_CLIENT_SECRET,
        "lr-mcp:transfer-v1",
        token,
      );
      expect(opened.ok).toBe(true);
      if (opened.ok) expect(opened.payload.filename).toBe("SunsetPrint.jpg");
    });
  });

  describe("MCP 2026-07-28 protocol upgrades (cacheHints, progress SSE, AbortSignal, scopeChallenge, inputRequired)", () => {
    it("emits SEP-2549 cacheHints on server/discover and tools/list over 2026-07-28", async () => {
      const accountId = uniqueAccountId();
      const props: Props = {
        accountId,
        email: "alice@example.com",
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };

      const discoverRes = await handleMcpRequest(
        mcp2026Request("server/discover"),
        testEnv,
        makeCtx(props),
      );
      expect(discoverRes.status).toBe(200);
      expect(discoverRes.headers.get("content-type")).toContain("application/json");
      const discoverBody = await parseJsonRpcResponse(discoverRes);
      const discoverResult = discoverBody.result as {
        resultType: string;
        ttlMs?: number;
        cacheScope?: string;
        _meta?: Record<string, unknown>;
      };
      expect(discoverResult.resultType).toBe("complete");
      expect(discoverResult.ttlMs).toBe(SERVER_CACHE_HINTS["server/discover"].ttlMs);
      expect(discoverResult.cacheScope).toBe(SERVER_CACHE_HINTS["server/discover"].cacheScope);
      const serverInfo = discoverResult._meta?.[SERVER_INFO_META_KEY] as { name: string } | undefined;
      expect(serverInfo?.name).toBe("lightroom");

      const listRes = await handleMcpRequest(
        mcp2026Request("tools/list"),
        testEnv,
        makeCtx(props),
      );
      expect(listRes.status).toBe(200);
      expect(listRes.headers.get("content-type")).toContain("application/json");
      const listBody = await parseJsonRpcResponse(listRes);
      const listResult = listBody.result as {
        resultType: string;
        ttlMs?: number;
        cacheScope?: string;
        tools: Array<{ name: string }>;
      };
      expect(listResult.resultType).toBe("complete");
      expect(listResult.ttlMs).toBe(300_000);
      expect(listResult.cacheScope).toBe("private");
      expect(listResult.tools).toHaveLength(19);
    });

    it("returns application/json on 2026-07-28 tools/call and preserves reactive 401 escape", async () => {
      const accountId = uniqueAccountId();
      await seedVault(accountId);
      const props: Props = {
        accountId,
        email: "alice@example.com",
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };

      let revoked = false;
      mockFetch((url) => {
        if (url.origin === LIGHTROOM_API_ORIGIN && url.pathname === "/v2/account") {
          if (revoked) return new Response("Unauthorized", { status: 401 });
          return lrJsonResponse(mockAdobeAccount({ id: accountId, email: "alice@example.com" }));
        }
        if (url.origin === ADOBE_IMS_ORIGIN && url.pathname === "/ims/token/v3") {
          return Response.json(
            { error: "invalid_grant", error_description: "Refresh token revoked" },
            { status: 400 },
          );
        }
        return new Response("unexpected", { status: 404 });
      });

      const okRes = await handleMcpRequest(
        mcp2026Request("tools/call", { name: "get_account", arguments: {} }),
        testEnv,
        makeCtx(props),
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("content-type")).toContain("application/json");
      const okRpc = await parseJsonRpcResponse(okRes);
      const okResult = okRpc.result as {
        resultType: string;
        structuredContent: { account: { id: string } };
      };
      expect(okResult.resultType).toBe("complete");
      expect(okResult.structuredContent.account.id).toBe(accountId);

      // Reactive 401 -> invalid_grant escapes as HTTP 401 JSON with lightroom:read scope
      revoked = true;
      const reauthRes = await handleMcpRequest(
        mcp2026Request("tools/call", { name: "get_account", arguments: {} }),
        testEnv,
        makeCtx(props),
      );
      expect(reauthRes.status).toBe(401);
      expect(reauthRes.headers.get("content-type")).toContain("application/json");
      const wwwAuth = reauthRes.headers.get("WWW-Authenticate") ?? "";
      expect(wwwAuth).toContain('error="invalid_token"');
      expect(wwwAuth).toContain('scope="lightroom:read"');
      expect(wwwAuth).toContain(
        `resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
      );
    });

    it("streams notifications/progress over SSE on 2026-07-28 when progressToken is set and stays JSON when omitted", async () => {
      const accountId = uniqueAccountId();
      await seedVault(accountId);
      const props: Props = {
        accountId,
        email: "alice@example.com",
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };

      const tinyJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      mockFetch((url, init, req) => {
        const method = (init?.method ?? req.method).toUpperCase();
        if (url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog());
        if (url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets` && method === "GET") {
          const assetIdsParam = url.searchParams.get("asset_ids");
          if (assetIdsParam) {
            return lrJsonResponse(
              mockAdobePage([
                mockAdobeAsset({ id: TEST_IDS.assetId1 }),
                mockAdobeAsset({ id: TEST_IDS.assetId2 }),
              ]),
            );
          }
          const page2 = url.searchParams.get("captured_after") === "2026-01-02T00:00:00";
          if (!page2) {
            return lrJsonResponse(
              mockAdobePage([mockAdobeAsset({ id: TEST_IDS.assetId1 })], {
                prevHref: "assets?captured_after=2026-01-02T00:00:00",
              }),
            );
          }
          return lrJsonResponse(mockAdobePage([mockAdobeAsset({ id: TEST_IDS.assetId2 })]));
        }
        if (url.pathname.includes("/renditions/640") && method === "GET") {
          return new Response(tinyJpeg.slice(), {
            status: 200,
            headers: { "Content-Type": "image/jpeg" },
          });
        }
        if (
          url.pathname === `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/exports` &&
          method === "POST"
        ) {
          return lrJsonResponse({ id: "exp-prog-1" }, 202);
        }
        if (
          url.pathname ===
            `/v2/catalogs/${TEST_IDS.catalogId}/assets/${TEST_IDS.assetId1}/exports/exp-prog-1` &&
          method === "GET"
        ) {
          return new Response(tinyJpeg.slice(), {
            status: 200,
            headers: { "Content-Type": "image/jpeg" },
          });
        }
        return new Response(`Unhandled: ${method} ${url.href}`, { status: 404 });
      });

      // 1. list_photos WITHOUT progressToken -> plain application/json
      const listJsonRes = await handleMcpRequest(
        mcp2026Request("tools/call", { name: "list_photos", arguments: { limit: 10 } }),
        testEnv,
        makeCtx(props),
      );
      expect(listJsonRes.status).toBe(200);
      expect(listJsonRes.headers.get("content-type")).toContain("application/json");

      // 2. list_photos WITH progressToken -> text/event-stream with notifications/progress + final result
      const listSseRes = await handleMcpRequest(
        mcp2026Request(
          "tools/call",
          { name: "list_photos", arguments: { limit: 10 } },
          { progressToken: "prog-list-1" },
        ),
        testEnv,
        makeCtx(props),
      );
      expect(listSseRes.status).toBe(200);
      expect(listSseRes.headers.get("content-type")).toContain("text/event-stream");
      const listEvents = await parseSseMessages(listSseRes);
      const listProgress = listEvents.filter((m) => m.method === "notifications/progress");
      expect(listProgress.length).toBeGreaterThanOrEqual(2);
      expect((listProgress[0].params as { progressToken: string; progress: number }).progressToken).toBe("prog-list-1");
      expect((listProgress[0].params as { progress: number }).progress).toBe(1);
      expect((listProgress[1].params as { progress: number }).progress).toBe(2);
      const listFinal = listEvents.find((m) => "result" in m);
      expect((listFinal?.result as { structuredContent: { total_returned: number } }).structuredContent.total_returned).toBe(2);

      // 3. get_photos (>1 asset) WITH progressToken -> streams progress
      const batchSseRes = await handleMcpRequest(
        mcp2026Request(
          "tools/call",
          { name: "get_photos", arguments: { asset_ids: [TEST_IDS.assetId1, TEST_IDS.assetId2] } },
          { progressToken: "prog-batch-1" },
        ),
        testEnv,
        makeCtx(props),
      );
      expect(batchSseRes.status).toBe(200);
      expect(batchSseRes.headers.get("content-type")).toContain("text/event-stream");
      const batchEvents = await parseSseMessages(batchSseRes);
      const batchProgress = batchEvents.filter((m) => m.method === "notifications/progress");
      expect(batchProgress.length).toBeGreaterThanOrEqual(1);
      expect((batchProgress[batchProgress.length - 1].params as { progress: number; total: number })).toMatchObject({
        progressToken: "prog-batch-1",
        progress: 2,
        total: 2,
      });

      // 4. view_photos WITH progressToken -> streams per-slot progress up to total
      const viewSseRes = await handleMcpRequest(
        mcp2026Request(
          "tools/call",
          { name: "view_photos", arguments: { asset_ids: [TEST_IDS.assetId1, TEST_IDS.assetId2], size: "640" } },
          { progressToken: "prog-view-1" },
        ),
        testEnv,
        makeCtx(props),
      );
      expect(viewSseRes.status).toBe(200);
      expect(viewSseRes.headers.get("content-type")).toContain("text/event-stream");
      const viewEvents = await parseSseMessages(viewSseRes);
      const viewProgress = viewEvents.filter((m) => m.method === "notifications/progress");
      expect(viewProgress).toHaveLength(2);
      expect(viewProgress.map((e) => (e.params as { progress: number }).progress)).toEqual([1, 2]);
      expect((viewProgress[1].params as { total: number }).total).toBe(2);

      // 5. request_export WITH progressToken -> streams readiness progress; WITHOUT -> JSON
      const expJsonRes = await handleMcpRequest(
        mcp2026Request("tools/call", {
          name: "request_export",
          arguments: { asset_id: TEST_IDS.assetId1, kind: "c2pa_export" },
        }),
        testEnv,
        makeCtx(props),
      );
      expect(expJsonRes.status).toBe(200);
      expect(expJsonRes.headers.get("content-type")).toContain("application/json");

      const expSseRes = await handleMcpRequest(
        mcp2026Request(
          "tools/call",
          {
            name: "request_export",
            arguments: { asset_id: TEST_IDS.assetId1, kind: "c2pa_export" },
          },
          { progressToken: "prog-exp-1" },
        ),
        testEnv,
        makeCtx(props),
      );
      expect(expSseRes.status).toBe(200);
      expect(expSseRes.headers.get("content-type")).toContain("text/event-stream");
      const expEvents = await parseSseMessages(expSseRes);
      const expProgress = expEvents.filter((m) => m.method === "notifications/progress");
      expect(expProgress.length).toBeGreaterThanOrEqual(2);
      expect((expProgress[0].params as { progressToken: string }).progressToken).toBe("prog-exp-1");
    });

    it("propagates client AbortSignal cancellation to in-flight Adobe fetches and stops view_photos queue", async () => {
      const accountId = uniqueAccountId();
      await seedVault(accountId);
      const props: Props = {
        accountId,
        email: "alice@example.com",
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };

      const controller = new AbortController();
      const observedSignals: AbortSignal[] = [];
      let renditionCalls = 0;

      mockFetch(async (url, init, req) => {
        if (url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog());
        renditionCalls += 1;
        const sig = init?.signal ?? req.signal;
        if (sig) observedSignals.push(sig);
        return await new Promise<Response>((_resolve, reject) => {
          if (sig?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          sig?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
          if (renditionCalls === 1) {
            queueMicrotask(() => controller.abort(new DOMException("Client disconnected", "AbortError")));
          }
        });
      });

      const ids = Array.from({ length: 8 }, (_, i) => `3333333333333333333333333333330${i + 1}`);
      const res = await handleMcpRequest(
        mcp2026Request(
          "tools/call",
          { name: "view_photos", arguments: { asset_ids: ids, size: "640" } },
          { signal: controller.signal },
        ),
        testEnv,
        makeCtx(props),
      );

      expect(res.status).toBe(499);
      expect(observedSignals.length).toBeGreaterThan(0);
      expect(observedSignals.every((s) => s.aborted)).toBe(true);
      // Stopped spawning remaining queued fetches (8 requested, bounded concurrency <= 4)
      expect(renditionCalls).toBeLessThanOrEqual(4);
    });

    it("enforces incremental OAuth scopeChallenge across all 7 write tools in both 2026-07-28 and 2025 eras", async () => {
      const accountId = uniqueAccountId();
      await seedVault(accountId);
      const props: Props = {
        accountId,
        email: "alice@example.com",
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };

      let adobeCalls = 0;
      mockFetch((url, init, req) => {
        adobeCalls += 1;
        const method = (init?.method ?? req.method).toUpperCase();
        if (url.pathname === "/v2/account") {
          return lrJsonResponse(mockAdobeAccount({ id: accountId, email: "alice@example.com" }));
        }
        if (url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog());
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
        if (/^\/v2\/catalogs\/[a-f0-9]{32}\/albums\/[a-f0-9]{32}$/.test(url.pathname) && method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        return new Response(`Unhandled: ${method} ${url.href}`, { status: 404 });
      });

      const readOnlyCtx = makeCtx(props, {
        token: "tok-read-only",
        clientId: "test-client",
        audience: `${PUBLIC_ORIGIN}/mcp`,
        scope: ["lightroom:read"],
      });
      const writeCtx = makeCtx(props, {
        token: "tok-write",
        clientId: "test-client",
        audience: `${PUBLIC_ORIGIN}/mcp`,
        scope: ["lightroom:read", "lightroom:write"],
      });
      const legacyCtx = makeCtx(props, {
        token: "tok-legacy",
        clientId: "test-client",
        audience: `${PUBLIC_ORIGIN}/mcp`,
        scope: ["lightroom"],
      });

      // Read-only token succeeds on read tools and request_export
      const readRes = await handleMcpRequest(
        mcp2026Request("tools/call", { name: "get_account", arguments: {} }),
        testEnv,
        readOnlyCtx,
      );
      expect(readRes.status).toBe(200);

      const exportRes = await handleMcpRequest(
        mcp2026Request("tools/call", {
          name: "request_export",
          arguments: { asset_id: TEST_IDS.assetId1, kind: "2560" },
        }),
        testEnv,
        readOnlyCtx,
      );
      expect(exportRes.status).toBe(200);

      // All 7 write tools return 403 insufficient_scope with step-up scope + resource_metadata in BOTH eras
      const writeCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [
        { name: "create_project_set", arguments: { name: "Folder" } },
        { name: "create_project_album", arguments: { name: "Album" } },
        { name: "update_project_album", arguments: { album_id: TEST_IDS.projectAlbumId, name: "Renamed" } },
        { name: "add_photos_to_project_album", arguments: { album_id: TEST_IDS.projectAlbumId, asset_ids: [TEST_IDS.assetId1] } },
        { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
        { name: "set_develop_xmp", arguments: { asset_id: TEST_IDS.assetId1, xmp_xml: mockDevelopXmp() } },
        { name: "import_photo", arguments: { mode: "upload_session", filename: "shot.jpg" } },
      ];

      adobeCalls = 0;
      for (const call of writeCalls) {
        const res2026 = await handleMcpRequest(
          mcp2026Request("tools/call", call),
          testEnv,
          readOnlyCtx,
        );
        expect(res2026.status, `2026 ${call.name}`).toBe(403);
        const h2026 = res2026.headers.get("WWW-Authenticate") ?? "";
        expect(h2026).toContain('error="insufficient_scope"');
        expect(h2026).toContain('scope="lightroom:read lightroom:write"');
        expect(h2026).toContain(
          `resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
        );

        const res2025 = await handleMcpRequest(
          mcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: call }),
          testEnv,
          readOnlyCtx,
        );
        expect(res2025.status, `2025 ${call.name}`).toBe(403);
        const h2025 = res2025.headers.get("WWW-Authenticate") ?? "";
        expect(h2025).toContain('error="insufficient_scope"');
        expect(h2025).toContain('scope="lightroom:read lightroom:write"');
        expect(h2025).toContain(
          `resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
        );
      }
      expect(adobeCalls).toBe(0);

      // Write scope & legacy `lightroom` scope both pass on write tools
      const writeOk = await handleMcpRequest(
        mcp2026Request("tools/call", {
          name: "delete_project_album",
          arguments: { album_id: TEST_IDS.projectAlbumId },
        }),
        testEnv,
        writeCtx,
      );
      expect(writeOk.status).toBe(200);

      const legacyOk = await handleMcpRequest(
        mcp2026Request("tools/call", {
          name: "delete_project_album",
          arguments: { album_id: TEST_IDS.projectAlbumId },
        }),
        testEnv,
        legacyCtx,
      );
      expect(legacyOk.status).toBe(200);
    });

    it("enforces stateless inputRequired.elicit confirmation on delete_project_album and set_develop_xmp, and proceeds directly on import_photo", async () => {
      const accountId = uniqueAccountId();
      await seedVault(accountId);
      const otherAccountId = uniqueAccountId();
      await seedVault(otherAccountId);

      const props: Props = {
        accountId,
        email: "alice@example.com",
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };
      const otherProps: Props = {
        accountId: otherAccountId,
        email: "alice@example.com",
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };

      const adobeMutations: string[] = [];
      const outboundFetches: string[] = [];
      mockFetch((url, init, req) => {
        const method = (init?.method ?? req.method).toUpperCase();
        outboundFetches.push(`${method} ${url.href}`);
        if (url.pathname === "/v2/account") {
          return lrJsonResponse(mockAdobeAccount({ id: accountId, email: "alice@example.com" }));
        }
        if (url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog());
        if (/^\/v2\/catalogs\/[a-f0-9]{32}\/albums\/[a-f0-9]{32}$/.test(url.pathname) && method === "DELETE") {
          adobeMutations.push(`DELETE ${url.pathname}`);
          return new Response(null, { status: 204 });
        }
        if (/^\/v2\/catalogs\/[a-f0-9]{32}\/assets\/[a-f0-9]{32}\/xmp\/develop$/.test(url.pathname) && method === "PUT") {
          adobeMutations.push(`PUT ${url.pathname}`);
          return new Response(null, { status: 204 });
        }
        return new Response(`Unhandled: ${method} ${url.href}`, { status: 404 });
      });

      const elicitCaps = { elicitation: { form: {} } };

      // --- 1. delete_project_album ---
      // Round 1: prompts without calling Adobe
      const delRound1 = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
            { clientCapabilities: elicitCaps },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      const delPrompt = delRound1.result as {
        resultType: string;
        requestState: string;
        inputRequests: { confirm: { method: string; params: { message: string } } };
      };
      expect(delPrompt.resultType).toBe("input_required");
      expect(typeof delPrompt.requestState).toBe("string");
      expect(delPrompt.inputRequests.confirm.method).toBe("elicitation/create");
      expect(delPrompt.inputRequests.confirm.params.message).toContain(TEST_IDS.projectAlbumId);
      expect(adobeMutations).toEqual([]);

      // Round 2: decline cancels cleanly without calling Adobe
      const delDecline = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
            {
              clientCapabilities: elicitCaps,
              requestState: delPrompt.requestState,
              inputResponses: { confirm: { action: "decline" } },
            },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      expect((delDecline.result as { isError?: boolean }).isError).toBe(true);
      expect(adobeMutations).toEqual([]);

      // Round 2: accept with confirm: false also cancels cleanly without calling Adobe
      const delFalse = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
            {
              clientCapabilities: elicitCaps,
              requestState: delPrompt.requestState,
              inputResponses: { confirm: { action: "accept", content: { confirm: false } } },
            },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      expect((delFalse.result as { isError?: boolean }).isError).toBe(true);
      expect(adobeMutations).toEqual([]);

      // Tampered requestState rejected at protocol seam (-32602), zero Adobe calls
      // Flip the FIRST character of the base64url MAC segment (last char carries discarded padding bits).
      const macDot = delPrompt.requestState.lastIndexOf(".");
      const firstMacChar = delPrompt.requestState[macDot + 1]!;
      const tamperedState =
        delPrompt.requestState.slice(0, macDot + 1) +
        (firstMacChar === "A" ? "B" : "A") +
        delPrompt.requestState.slice(macDot + 2);
      const delTampered = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
            {
              clientCapabilities: elicitCaps,
              requestState: tamperedState,
              inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
            },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      expect((delTampered.error as { code?: number })?.code).toBe(-32602);
      expect(adobeMutations).toEqual([]);

      // Cross-account replay rejected (-32602), zero Adobe calls
      const delWrongAccount = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
            {
              clientCapabilities: elicitCaps,
              requestState: delPrompt.requestState,
              inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
            },
          ),
          testEnv,
          makeCtx(otherProps),
        ),
      );
      expect((delWrongAccount.error as { code?: number })?.code).toBe(-32602);
      expect(adobeMutations).toEqual([]);

      // Swapped target album_id re-prompts instead of executing!
      const delSwapped = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "delete_project_album", arguments: { album_id: TEST_IDS.albumId } },
            {
              clientCapabilities: elicitCaps,
              requestState: delPrompt.requestState,
              inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
            },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      expect((delSwapped.result as { resultType?: string }).resultType).toBe("input_required");
      expect(adobeMutations).toEqual([]);

      // Round 2: matching state + confirm: true executes DELETE!
      const delConfirm = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
            {
              clientCapabilities: elicitCaps,
              requestState: delPrompt.requestState,
              inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
            },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      expect((delConfirm.result as { resultType?: string }).resultType).toBe("complete");
      expect(
        (delConfirm.result as { structuredContent: { deleted: boolean } }).structuredContent.deleted,
      ).toBe(true);
      expect(adobeMutations).toHaveLength(1);

      // Non-elicitation 2026 client & URL-only elicitation client proceed directly
      adobeMutations.length = 0;
      const noElicitRes = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
            { clientCapabilities: { elicitation: { url: {} } } },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      expect((noElicitRes.result as { resultType?: string }).resultType).toBe("complete");
      expect(adobeMutations).toHaveLength(1);

      // Legacy 2025 client proceeds directly without prompting
      adobeMutations.length = 0;
      const legacyDel = await parseJsonRpcResponse(
        await callMcpTool(accountId, "delete_project_album", { album_id: TEST_IDS.projectAlbumId }),
      );
      expect(
        (legacyDel.result as { structuredContent: { deleted: boolean } }).structuredContent.deleted,
      ).toBe(true);
      expect(adobeMutations).toHaveLength(1);

      // --- 2. set_develop_xmp ---
      adobeMutations.length = 0;
      const validXmp = mockDevelopXmp({ exposure: "+0.50" });
      const xmpRound1 = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "set_develop_xmp", arguments: { asset_id: TEST_IDS.assetId1, xmp_xml: validXmp } },
            { clientCapabilities: elicitCaps },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      const xmpPrompt = xmpRound1.result as { resultType: string; requestState: string };
      expect(xmpPrompt.resultType).toBe("input_required");
      expect(adobeMutations).toEqual([]);

      const xmpConfirm = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "set_develop_xmp", arguments: { asset_id: TEST_IDS.assetId1, xmp_xml: validXmp } },
            {
              clientCapabilities: elicitCaps,
              requestState: xmpPrompt.requestState,
              inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
            },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      expect((xmpConfirm.result as { resultType?: string }).resultType).toBe("complete");
      expect(adobeMutations).toHaveLength(1);

      // --- 3. import_photo proceeds directly without elicitation confirmation ---
      const importDirect = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            {
              name: "import_photo",
              arguments: { mode: "upload_session", filename: "direct.jpg", content_type: "image/jpeg" },
            },
            { clientCapabilities: elicitCaps },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      expect((importDirect.result as { resultType?: string }).resultType).toBe("complete");
      expect(
        (importDirect.result as { structuredContent: { status: string } }).structuredContent.status,
      ).toBe("upload_ready");

      // In-flight cancellation retries carrying a pre-deploy signed requestState are still honored
      // for both upload_session and source_url without making any Adobe or source_url fetches.
      const preDeployCodec = await createConfirmationCodec(
        testEnv.ADOBE_CLIENT_SECRET,
        accountId,
      );
      const preDeployRequestState = await preDeployCodec.mint(
        { tool: "import_photo", argsHash: "0".repeat(64) },
        {} as Parameters<typeof preDeployCodec.mint>[1],
      );
      const fetchesBeforeCancels = outboundFetches.length;
      for (const importArgs of [
        { mode: "upload_session", filename: "cancelled.jpg", content_type: "image/jpeg" },
        {
          mode: "source_url",
          source_url: "https://cdn.example.com/cancelled.jpg",
          filename: "cancelled.jpg",
          content_type: "image/jpeg",
        },
      ]) {
        for (const responsePayload of [
          { action: "cancel" },
          { action: "decline" },
          { action: "accept", content: { confirm: false } },
        ]) {
          const cancelledImport = await parseJsonRpcResponse(
            await handleMcpRequest(
              mcp2026Request(
                "tools/call",
                {
                  name: "import_photo",
                  arguments: importArgs,
                },
                {
                  clientCapabilities: elicitCaps,
                  requestState: preDeployRequestState,
                  inputResponses: { confirm: responsePayload },
                },
              ),
              testEnv,
              makeCtx(props),
            ),
          );
          const cancelledResult = cancelledImport.result as {
            isError?: boolean;
            content?: Array<{ type: string; text?: string }>;
          };
          expect(cancelledResult.isError).toBe(true);
          expect(cancelledResult.content?.[0]?.text).toContain("Action cancelled by user");
        }
      }
      expect(outboundFetches.slice(fetchesBeforeCancels)).toEqual([]);
    });

    it("hardens confirmation retries, legacy era separation, write-scope preflight ordering, and progress 401 escape", async () => {
      const accountId = uniqueAccountId();
      await seedVault(accountId);
      const props: Props = {
        accountId,
        email: "alice@example.com",
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };
      const adobeCalls: string[] = [];
      mockFetch((url, init, req) => {
        const method = (init?.method ?? req.method).toUpperCase();
        adobeCalls.push(`${method} ${url.pathname}`);
        if (url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog());
        if (method === "DELETE" && url.pathname.includes("/albums/")) {
          return new Response(null, { status: 204 });
        }
        return new Response("Not Found", { status: 404 });
      });

      const elicitCaps = { elicitation: { form: {} } };

      // 1. Declined retry that strips elicitation capabilities MUST still cancel (never execute!)
      const round1 = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
            { clientCapabilities: elicitCaps },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      const state = (round1.result as { requestState: string }).requestState;
      const declinedNoCaps = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
            {
              clientCapabilities: {},
              requestState: state,
              inputResponses: { confirm: { action: "decline" } },
            },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      expect((declinedNoCaps.result as { isError?: boolean }).isError).toBe(true);
      expect(adobeCalls).toEqual([]);

      // 2. Malformed `accept` payload re-elicits instead of reporting user cancellation
      const malformedAccept = await parseJsonRpcResponse(
        await handleMcpRequest(
          mcp2026Request(
            "tools/call",
            { name: "delete_project_album", arguments: { album_id: TEST_IDS.projectAlbumId } },
            {
              clientCapabilities: elicitCaps,
              requestState: state,
              inputResponses: { confirm: { action: "accept", content: { confirm: "yes" } } },
            },
          ),
          testEnv,
          makeCtx(props),
        ),
      );
      expect((malformedAccept.result as { resultType?: string }).resultType).toBe("input_required");
      expect(adobeCalls).toEqual([]);

      // 3. 2025 legacy request carrying reserved clientCapabilities _meta key must NOT trigger inputRequired
      const legacyWithMetaRes = await handleMcpRequest(
        mcpRequest(
          {
            jsonrpc: "2.0",
            id: 77,
            method: "tools/call",
            params: {
              name: "delete_project_album",
              arguments: { album_id: TEST_IDS.projectAlbumId },
              _meta: { [CLIENT_CAPABILITIES_META_KEY]: elicitCaps },
            },
          },
          { headers: { "MCP-Protocol-Version": "2025-11-25" } },
        ),
        testEnv,
        makeCtx(props),
      );
      expect(legacyWithMetaRes.status).toBe(200);
      const legacyParsed = await parseJsonRpcResponse(legacyWithMetaRes);
      expect((legacyParsed.result as { isError?: boolean }).isError).not.toBe(true);
      expect((legacyParsed.result as { structuredContent?: { deleted: boolean } }).structuredContent?.deleted).toBe(true);

      // 4. Read-only token calling a write tool with a DEAD Adobe vault gets 403 insufficient_scope (not 401!)
      const emptyVaultAccount = uniqueAccountId();
      const emptyProps: Props = {
        accountId: emptyVaultAccount,
        email: "alice@example.com",
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };
      const readOnlyAuth = {
        token: "ro-token",
        audience: `${PUBLIC_ORIGIN}/mcp`,
        scope: ["lightroom:read"],
        userId: emptyVaultAccount,
        clientId: "test-client",
      };
      const modernWriteDenied = await handleMcpRequest(
        mcp2026Request("tools/call", {
          name: "delete_project_album",
          arguments: { album_id: TEST_IDS.projectAlbumId },
        }),
        testEnv,
        makeCtx(emptyProps, readOnlyAuth),
      );
      expect(modernWriteDenied.status).toBe(403);
      expect(modernWriteDenied.headers.get("WWW-Authenticate")).toContain('error="insufficient_scope"');

      const legacyWriteDenied = await handleMcpRequest(
        mcpRequest({
          jsonrpc: "2.0",
          id: 78,
          method: "tools/call",
          params: {
            name: "delete_project_album",
            arguments: { album_id: TEST_IDS.projectAlbumId },
          },
        }),
        testEnv,
        makeCtx(emptyProps, readOnlyAuth),
      );
      expect(legacyWriteDenied.status).toBe(403);
      expect(legacyWriteDenied.headers.get("WWW-Authenticate")).toContain('error="insufficient_scope"');

      // 5. get_photos WITH progressToken still escapes as HTTP 401 when first Adobe fetch hits invalid_grant
      const expiredAccount = uniqueAccountId();
      await seedVault(expiredAccount, { access_token: "revoked-at-adobe" });
      const expiredProps: Props = {
        accountId: expiredAccount,
        email: "alice@example.com",
        grantCreatedAt: Math.floor(Date.now() / 1000),
      };
      mockFetch((url) => {
        if (url.origin === LIGHTROOM_API_ORIGIN) return new Response("Unauthorized", { status: 401 });
        if (url.origin === ADOBE_IMS_ORIGIN && url.pathname === "/ims/token/v3") {
          return new Response(
            JSON.stringify({ error: "invalid_grant", error_description: "Revoked" }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("unexpected", { status: 404 });
      });
      const getPhotosReauth = await handleMcpRequest(
        mcp2026Request(
          "tools/call",
          { name: "get_photos", arguments: { asset_ids: [TEST_IDS.assetId1, TEST_IDS.assetId2] } },
          { progressToken: "prog-reauth-1" },
        ),
        testEnv,
        makeCtx(expiredProps),
      );
      expect(getPhotosReauth.status).toBe(401);
      expect(getPhotosReauth.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
      expect(getPhotosReauth.headers.get("Vary")).toBeNull();
    });
  });
});
