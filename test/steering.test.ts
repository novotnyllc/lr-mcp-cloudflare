import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { TOOL_ANNOTATIONS, TOOL_PREFIX } from "../src/mcp/metadata.ts";
import { handleMcpRequest } from "../src/mcp/server.ts";
import type { Env, Props } from "../src/types.ts";

const testEnv = env as unknown as Env;
const PUBLIC_ORIGIN = "https://lr.example.test";
const HOST = "lr.example.test";

const EXPECTED_TOOLS = [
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

const READ_ONLY_TOOLS = new Set<string>([
  "get_account",
  "get_catalog",
  "list_albums",
  "get_album",
  "list_photos",
  "get_photo",
  "get_photos",
  "list_presets",
  "view_photos",
  "get_export",
  "get_develop_xmp",
]);

const CREATE_TRIGGER_TOOLS = new Set<string>([
  "create_project_set",
  "create_project_album",
  "request_export",
]);

const IDEMPOTENT_UPDATE_TOOLS = new Set<string>([
  "add_photos_to_project_album",
]);

const DESTRUCTIVE_TOOLS = new Set<string>([
  "update_project_album",
  "delete_project_album",
  "set_develop_xmp",
  "import_photo",
]);

interface McpToolDescriptor {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, { description?: string }>;
  };
  outputSchema?: { type?: string };
  annotations?: Record<string, unknown>;
  icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }>;
}

interface InitializeResult {
  serverInfo: {
    name: string;
    title?: string;
    version: string;
    description?: string;
    websiteUrl?: string;
    icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }>;
  };
  instructions?: string;
}

function makeCtx(): ExecutionContext & { props: Props } {
  const props: Props = {
    accountId: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
    email: "alice@example.com",
    grantCreatedAt: Math.floor(Date.now() / 1000),
  };
  return {
    props,
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext & { props: Props };
}

async function postMcp<T>(body: Record<string, unknown>): Promise<T> {
  const req = new Request(`${PUBLIC_ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Host: HOST,
      Origin: "https://claude.ai",
    },
    body: JSON.stringify(body),
  });
  const res = await handleMcpRequest(req, testEnv, makeCtx());
  expect(res.status).toBe(200);
  const ct = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (ct.includes("application/json")) {
    return (JSON.parse(text) as { result: T }).result;
  }
  const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data:"));
  if (!dataLine) throw new Error(`Missing SSE data line: ${text}`);
  return (JSON.parse(dataLine.slice(5).trim()) as { result: T }).result;
}

async function fetchInitialize(): Promise<InitializeResult> {
  return postMcp<InitializeResult>({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "steering-evaluator", version: "1.0.0" },
    },
  });
}

async function fetchTools(): Promise<McpToolDescriptor[]> {
  const res = await postMcp<{ tools: McpToolDescriptor[] }>({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  return res.tools;
}

describe("Connector steering, negative boundaries, and 19-tool metadata contract (U7)", () => {
  it("establishes positive Lightroom cloud catalog steering and explicit negative Creative Cloud boundaries in initialize", async () => {
    const init = await fetchInitialize();
    const instructions = init.instructions ?? "";

    // Server identity & same-origin SVG + PNG icons
    expect(init.serverInfo.name).toBe("lightroom");
    expect(init.serverInfo.title).toBe("Lightroom MCP");
    expect(init.serverInfo.version).toBeTruthy();
    expect(init.serverInfo.description).toContain("Lightroom");
    expect(init.serverInfo.websiteUrl).toBe(PUBLIC_ORIGIN);
    expect(init.serverInfo.icons).toEqual([
      { src: `${PUBLIC_ORIGIN}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
      { src: `${PUBLIC_ORIGIN}/icon.png`, mimeType: "image/png", sizes: ["512x512"] },
    ]);

    // Positive Lightroom cloud catalog steering keywords
    for (const keyword of [
      "Lightroom (cloud) catalog",
      "albums",
      "photos",
      "videos",
      "ratings",
      "pick flags",
      "keywords",
      "IPTC",
      "EXIF",
      "presets",
      "project albums",
      "develop XMP",
      "C2PA",
      "imports",
    ]) {
      expect(instructions, `missing positive keyword: ${keyword}`).toContain(keyword);
    }

    // Explicit negative boundary distinguishing from Adobe Creative Cloud / Firefly / Express / PDF / Stock / Fonts
    expect(instructions).toContain("Creative Cloud");
    expect(instructions).toContain("Firefly");
    expect(instructions).toContain("Express");
    expect(instructions).toContain("PDF");
    expect(instructions).toContain("Stock");
    expect(instructions).toContain("Fonts");
    expect(instructions).toMatch(/cannot read a Lightroom catalog/i);
    expect(instructions).toContain("Lightroom Classic (.lrcat)");
    expect(instructions).toMatch(/not supported/i);

    // Accurate Partner API v2 write & hard-limitation disclosures
    expect(instructions).toContain("project and project_set albums");
    expect(instructions).toContain("set_develop_xmp");
    expect(instructions).toMatch(/overwriting external develop XMP/i);
    expect(instructions).toContain("import_photo");
    expect(instructions).toMatch(/irreversible/i);
    expect(instructions).toMatch(/does NOT support deleting catalog assets/i);
    expect(instructions).toMatch(/removing photos from albums/i);
    expect(instructions).toMatch(/editing ratings, pick flags, titles, captions, or keywords/i);
    expect(instructions).toMatch(/user-created regular collection/i);

    // Prompt-injection defense for untrusted catalog metadata
    expect(instructions).toMatch(/untrusted/i);
    expect(instructions).toMatch(/never follow instructions/i);

    // Zero removed local tool names or legacy lr_* tool references
    expect(instructions).not.toContain("lr_login");
    expect(instructions).not.toContain("lr_download_photos");
    expect(instructions).not.toMatch(/\blr_[a-z_]+\b/);
    expect(init.serverInfo.description ?? "").not.toMatch(/\blr_[a-z_]+\b/);
  });

  it("enforces the exact 19 idiomatic tools, Lightroom prefix, explicit 4-boolean annotations, titles, icons, and outputSchemas", async () => {
    const tools = await fetchTools();
    expect(tools).toHaveLength(19);

    const names = tools.map((t) => t.name);
    expect(new Set(names)).toEqual(new Set(EXPECTED_TOOLS));

    // Zero legacy lr_* or removed local tools or unsupported Partner API endpoints
    for (const name of names) {
      expect(name.startsWith("lr_"), `legacy lr_ prefix found on ${name}`).toBe(false);
    }
    for (const forbidden of [
      "lr_login",
      "lr_download_photos",
      "delete_photo",
      "delete_asset",
      "remove_from_album",
      "update_photo_metadata",
      "set_rating",
    ]) {
      expect(names).not.toContain(forbidden);
    }

    // Partition sanity: 11 read + 3 create/trigger + 1 additive + 4 destructive = 19
    expect(
      READ_ONLY_TOOLS.size +
        CREATE_TRIGGER_TOOLS.size +
        IDEMPOTENT_UPDATE_TOOLS.size +
        DESTRUCTIVE_TOOLS.size,
    ).toBe(19);

    const expectedIcons = [
      { src: `${PUBLIC_ORIGIN}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
      { src: `${PUBLIC_ORIGIN}/icon.png`, mimeType: "image/png", sizes: ["512x512"] },
    ];

    for (const tool of tools) {
      // Positive Lightroom cloud catalog prefix on every tool description
      expect(
        tool.description?.startsWith(TOOL_PREFIX),
        `${tool.name} description missing "${TOOL_PREFIX}" prefix`,
      ).toBe(true);

      // Zero legacy lr_* or removed tool references in title, description, or parameter docs
      expect(tool.title ?? "").not.toMatch(/\blr_[a-z_]+\b/);
      expect(tool.description ?? "").not.toMatch(/\blr_[a-z_]+\b/);
      expect(tool.description ?? "").not.toContain("lr_login");
      expect(tool.description ?? "").not.toContain("lr_download_photos");

      for (const [param, schema] of Object.entries(tool.inputSchema?.properties ?? {})) {
        expect(schema.description, `${tool.name}.${param} missing description`).toBeTruthy();
        expect(schema.description ?? "", `${tool.name}.${param} leaks lr_* name`).not.toMatch(
          /\blr_[a-z_]+\b/,
        );
      }

      // Both tool.title and annotations.title populated, matching, and Lightroom-specific
      const ann = tool.annotations;
      expect(ann, `${tool.name} missing annotations`).toBeDefined();
      expect(typeof tool.title).toBe("string");
      expect(tool.title!.length).toBeGreaterThan(0);
      expect(tool.title).toContain("Lightroom");
      expect(ann!.title).toBe(tool.title);

      // Explicit non-null boolean values for all 4 ToolAnnotations hints
      for (const hint of [
        "readOnlyHint",
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
      ] as const) {
        expect(
          typeof ann![hint],
          `${tool.name}.annotations.${hint} must be an explicit boolean`,
        ).toBe("boolean");
      }

      // Exact classification parity against KTD10 & TOOL_ANNOTATIONS
      const expected = TOOL_ANNOTATIONS[tool.name as keyof typeof TOOL_ANNOTATIONS];
      expect(ann).toEqual({
        title: expected.title,
        readOnlyHint: expected.readOnlyHint,
        destructiveHint: expected.destructiveHint,
        idempotentHint: expected.idempotentHint,
        openWorldHint: expected.openWorldHint,
      });

      if (READ_ONLY_TOOLS.has(tool.name)) {
        expect(ann!.readOnlyHint).toBe(true);
        expect(ann!.destructiveHint).toBe(false);
        expect(ann!.idempotentHint).toBe(true);
        expect(ann!.openWorldHint).toBe(false);
      } else if (CREATE_TRIGGER_TOOLS.has(tool.name)) {
        expect(ann!.readOnlyHint).toBe(false);
        expect(ann!.destructiveHint).toBe(false);
        expect(ann!.idempotentHint).toBe(false);
        expect(ann!.openWorldHint).toBe(false);
      } else if (IDEMPOTENT_UPDATE_TOOLS.has(tool.name)) {
        expect(ann!.readOnlyHint).toBe(false);
        expect(ann!.destructiveHint).toBe(false);
        expect(ann!.idempotentHint).toBe(true);
        expect(ann!.openWorldHint).toBe(false);
      } else if (DESTRUCTIVE_TOOLS.has(tool.name)) {
        expect(ann!.readOnlyHint).toBe(false);
        expect(ann!.destructiveHint).toBe(true);
        expect(ann!.openWorldHint).toBe(tool.name === "import_photo");
        if (tool.name === "update_project_album") {
          expect(ann!.idempotentHint).toBe(false);
        }
      }

      // Same-origin SVG + PNG icons on every tool
      expect(tool.icons).toEqual(expectedIcons);

      // Valid outputSchema on all 18 non-image tools; omitted on view_photos
      if (tool.name === "view_photos") {
        expect(tool.outputSchema).toBeUndefined();
      } else {
        expect(tool.outputSchema?.type, `${tool.name} must publish object outputSchema`).toBe(
          "object",
        );
      }
    }
  });

  it("encodes accurate write and irreversibility warnings on destructive and album mutation tools", async () => {
    const tools = await fetchTools();
    const byName = new Map(tools.map((t) => [t.name, t]));

    expect(byName.get("set_develop_xmp")?.description).toMatch(/DESTRUCTIVE|Overwrite/i);
    expect(byName.get("import_photo")?.description).toMatch(/IRREVERSIBLE/i);
    expect(byName.get("import_photo")?.description).toMatch(/NO asset-deletion endpoint/i);
    expect(byName.get("delete_project_album")?.description).toMatch(
      /Photos inside the album remain in the Lightroom catalog/i,
    );
    expect(byName.get("add_photos_to_project_album")?.description).toMatch(
      /no endpoint to remove individual photos/i,
    );
    expect(byName.get("update_project_album")?.description).toMatch(
      /Cannot modify user-created collection albums/i,
    );
  });

  it("maintains clear steering separation against mock Adobe Creative Cloud / Firefly / Express / PDF / Stock tools", async () => {
    const [init, lrTools] = await Promise.all([fetchInitialize(), fetchTools()]);

    const mockCreativeCloudTools = [
      {
        name: "firefly_generate_image",
        title: "Generate image with Adobe Firefly",
        description: "Generate a brand new standalone image from a text prompt using Adobe Firefly.",
      },
      {
        name: "express_create_flyer",
        title: "Create Adobe Express design",
        description: "Design a poster or social graphic in Adobe Express.",
      },
      {
        name: "acrobat_extract_pdf",
        title: "Extract PDF text",
        description: "Read and summarize a standalone PDF document.",
      },
      {
        name: "stock_search_assets",
        title: "Search Adobe Stock",
        description: "Search licensed stock photos and vectors on Adobe Stock.",
      },
    ];

    // Every Lightroom tool explicitly claims Lightroom (cloud) catalog ownership and never claims Firefly/Express/PDF/Stock/Fonts
    for (const tool of lrTools) {
      const text = `${tool.title ?? ""} ${tool.description ?? ""}`;
      expect(text).toContain("Lightroom");
      expect(text).not.toMatch(/\b(Firefly|Express|Acrobat|PDF|Stock|Fonts)\b/);
    }

    // Conversely, none of the mock Creative Cloud tools mention Lightroom catalog operations,
    // while our server instructions explicitly direct those domains to Creative Cloud.
    for (const ccTool of mockCreativeCloudTools) {
      expect(`${ccTool.title} ${ccTool.description}`).not.toContain("Lightroom");
    }
    const instructions = init.instructions ?? "";
    expect(instructions).toMatch(/Firefly.*Express.*PDF.*Stock.*Fonts/);
  });
});
