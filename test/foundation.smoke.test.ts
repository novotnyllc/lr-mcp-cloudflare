import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { signToken, verifyToken } from "../src/crypto/hmac.ts";
import {
  isAdobeReauthRequiredError,
  LR_HEX_ID_REGEX,
  type CursorPayload,
  type Env,
} from "../src/types.ts";
import {
  lrJsonResponse,
  mockAdobeAccount,
  mockAdobeAsset,
  mockDevelopXmp,
  TEST_IDS,
} from "./helpers/mock-adobe.ts";

const testEnv = env as unknown as Env;

describe("U1 foundation smoke", () => {
  it("boots workerd with offline synthetic bindings and SQLite LrVault DO", async () => {
    expect(testEnv.PUBLIC_ORIGIN).toBe("https://lr.example.test");
    expect(testEnv.ADOBE_CLIENT_ID).toBe("test-client-id");
    expect(testEnv.ADOBE_CLIENT_SECRET).toBe("test-client-secret");
    expect(testEnv.ALLOWED_EMAILS).toBe("alice@example.com");

    const id = testEnv.LR_VAULT.idFromName(TEST_IDS.accountId);
    const stub = testEnv.LR_VAULT.get(id);

    // Uninitialized DO throws AdobeReauthRequiredError detectable across RPC boundary
    let caught: unknown;
    try {
      await stub.getAccessToken();
    } catch (err) {
      caught = err;
    }
    expect(isAdobeReauthRequiredError(caught)).toBe(true);

    // SQLite storage persists token and metadata cache cleanly
    await stub.putTokens({
      access_token: "smoke-access-token",
      refresh_token: "smoke-refresh-token",
      expires_in: 3600,
      obtained_at: Math.floor(Date.now() / 1000),
    });
    expect(await stub.getAccessToken()).toBe("smoke-access-token");

    await stub.setCachedValue("catalog:id", TEST_IDS.catalogId, 60);
    expect(await stub.getCachedValue("catalog:id")).toBe(TEST_IDS.catalogId);
  });

  it("signs, verifies, and domain-separates HKDF-HMAC tokens", async () => {
    const now = 1_800_000_000;
    const payload: CursorPayload = {
      v: 1,
      accountId: TEST_IDS.accountId,
      catalogId: TEST_IDS.catalogId,
      queryHash: "abc123",
      currentHref: "assets?limit=500",
      nextHref: "assets?limit=500&captured_after=2024-05-01",
      resumeAfterAssetId: TEST_IDS.assetId1,
      direction: "asc",
      exp: now + 600,
    };

    const token = await signToken(
      testEnv.ADOBE_CLIENT_SECRET,
      "lr-mcp:cursor-v1",
      payload,
    );

    const ok = await verifyToken<CursorPayload>(
      testEnv.ADOBE_CLIENT_SECRET,
      "lr-mcp:cursor-v1",
      token,
      now + 10,
    );
    expect(ok).toEqual({ ok: true, payload });

    // Cross-domain reuse must fail signature check
    const crossDomain = await verifyToken<CursorPayload>(
      testEnv.ADOBE_CLIENT_SECRET,
      "lr-mcp:transfer-v1",
      token,
      now + 10,
    );
    expect(crossDomain).toEqual({ ok: false, reason: "invalid_signature" });

    // Tampered token must fail signature check
    const tampered = `${token.slice(0, -2)}${token.endsWith("AA") ? "BB" : "AA"}`;
    const badSig = await verifyToken<CursorPayload>(
      testEnv.ADOBE_CLIENT_SECRET,
      "lr-mcp:cursor-v1",
      tampered,
      now + 10,
    );
    expect(badSig).toEqual({ ok: false, reason: "invalid_signature" });

    // Expired token must fail with expired
    const expired = await verifyToken<CursorPayload>(
      testEnv.ADOBE_CLIENT_SECRET,
      "lr-mcp:cursor-v1",
      token,
      now + 600,
    );
    expect(expired).toEqual({ ok: false, reason: "expired" });

    // Malformed token must fail with malformed
    expect(
      await verifyToken(testEnv.ADOBE_CLIENT_SECRET, "lr-mcp:cursor-v1", "not-a-token"),
    ).toEqual({ ok: false, reason: "malformed" });
  });

  it("provides Adobe while(1){} JSON helpers and realistic mock builders", async () => {
    const account = mockAdobeAccount();
    const asset = mockAdobeAsset();
    expect(LR_HEX_ID_REGEX.test(String(account.id))).toBe(true);
    expect(LR_HEX_ID_REGEX.test(String(asset.id))).toBe(true);

    const res = lrJsonResponse(account);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body.startsWith("while (1) {}\n")).toBe(true);
    expect(JSON.parse(body.replace(/^while\s*\(1\)\s*\{\}\s*/, ""))).toEqual(account);

    const xmp = mockDevelopXmp({ includeCrop: true, includeMasks: true });
    expect(xmp).toContain("crs:Exposure2012");
    expect(xmp).toContain("crs:HasCrop");
    expect(xmp).toContain("crs:MaskGroupBasedCorrections");
  });

  it("loads @modelcontextprotocol/server, agents/mcp/server, and zod cleanly in workerd", () => {
    const handler = createMcpHandler(
      () => {
        const server = new McpServer({ name: "lightroom", version: "1.0.0" });
        server.registerTool(
          "ping",
          {
            title: "Ping",
            description: "Sanity check tool",
            inputSchema: z.object({ msg: z.string().optional() }),
          },
          async ({ msg }) => ({
            content: [{ type: "text", text: msg ?? "pong" }],
          }),
        );
        return server;
      },
      {
        responseMode: "json",
        allowedHostnames: ["lr.example.test"],
        allowedOriginHostnames: "*",
      },
    );
    expect(typeof handler).toBe("function");
    expect(typeof handler.fetch).toBe("function");
  });
});
