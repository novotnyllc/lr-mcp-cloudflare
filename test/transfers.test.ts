import { env, listDurableObjectIds } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isEmailAllowed } from "../src/auth/allowlist.ts";
import { fromBase64Url, openToken, sealToken, signToken } from "../src/crypto/hmac.ts";
import {
  handleSignedDownload,
  handleSignedUpload,
  MAX_UPLOAD_CHUNK_BYTES,
  mintTransferToken,
} from "../src/routes/transfers.ts";
import {
  AdobeReauthRequiredError,
  type BeginUploadPartResult,
  type Env,
  type RecordUploadRangeResult,
  type TransferTokenPayload,
  type UploadPartInput,
} from "../src/types.ts";
import { mockAdobeErrorResponse, TEST_IDS } from "./helpers/mock-adobe.ts";

const testEnv = env as unknown as Env;
const SECRET = testEnv.ADOBE_CLIENT_SECRET;
const DOMAIN = "lr-mcp:transfer-v1";
const { catalogId, assetId1: assetId } = TEST_IDS;
const ASSET_PATH = `/v2/catalogs/${catalogId}/assets/${assetId}`;
const ASSET_URL = `https://lr.adobe.io${ASSET_PATH}`;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
const SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const ADOBE_SECRET_TEXT = "adobe-internal-trace-do-not-leak";

const future = () => Math.floor(Date.now() / 1000) + 600;
const randomAccountId = () => crypto.randomUUID().replaceAll("-", "");

function downloadPayload(overrides: Partial<TransferTokenPayload> = {}): TransferTokenPayload {
  return {
    v: 1,
    kind: "download",
    accountId: TEST_IDS.accountId,
    email: "alice@example.com",
    catalogId,
    assetId,
    targetPath: `${ASSET_PATH}/renditions/fullsize`,
    exp: future(),
    ...overrides,
  };
}

function uploadPayload(overrides: Partial<TransferTokenPayload> = {}): TransferTokenPayload {
  return downloadPayload({ kind: "upload", targetPath: `${ASSET_PATH}/master`, ...overrides });
}

/** Seals without mint-time validation, to prove the handlers re-validate on their own. */
const signRaw = (payload: object) =>
  sealToken(SECRET, DOMAIN, payload as TransferTokenPayload);

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    LR_VAULT: testEnv.LR_VAULT,
    OAUTH_KV: testEnv.OAUTH_KV,
    OAUTH_PROVIDER: testEnv.OAUTH_PROVIDER,
    ADOBE_CLIENT_ID: testEnv.ADOBE_CLIENT_ID,
    ADOBE_CLIENT_SECRET: SECRET,
    ALLOWED_EMAILS: testEnv.ALLOWED_EMAILS,
    PUBLIC_ORIGIN: testEnv.PUBLIC_ORIGIN,
    ...overrides,
  };
}

/** Env with an observable in-memory vault: lets tests assert refresh calls and that no DO was addressed. */
function fakeVault(getAccessTokenImpl?: (opts?: { forceRefreshStaleToken?: string }) => Promise<string>) {
  const getAccessToken = vi.fn(
    getAccessTokenImpl ??
      (async (opts?: { forceRefreshStaleToken?: string }) =>
        opts?.forceRefreshStaleToken ? "adobe-token-fresh" : "adobe-token-stale"),
  );
  const invalidateCatalog = vi.fn(async () => {});
  const sessions = new Map<
    string,
    {
      totalBytes: number;
      assetCreated: boolean;
      ranges: Array<[number, number]>;
      inFlight: Array<[number, number]>;
      completed: boolean;
    }
  >();
  const beginUploadPart = vi.fn(async (input: UploadPartInput): Promise<BeginUploadPartResult> => {
    const existing = sessions.get(input.assetId);
    if (!existing) {
      sessions.set(input.assetId, {
        totalBytes: input.totalBytes,
        assetCreated: false,
        ranges: [],
        inFlight: [[input.start, input.end]],
        completed: false,
      });
      return { ok: true, assetCreated: false };
    }
    if (existing.completed) return { ok: false, reason: "already_completed" };
    if (existing.totalBytes !== input.totalBytes) {
      return { ok: false, reason: "total_bytes_mismatch", expectedTotalBytes: existing.totalBytes };
    }
    if (
      existing.ranges.some(([s, e]) => input.start <= e && input.end >= s) ||
      existing.inFlight.some(([s, e]) => input.start <= e && input.end >= s)
    ) {
      return { ok: false, reason: "overlapping_range" };
    }
    existing.inFlight.push([input.start, input.end]);
    return { ok: true, assetCreated: existing.assetCreated };
  });
  const releaseUploadPart = vi.fn(async (input: UploadPartInput) => {
    const existing = sessions.get(input.assetId);
    if (!existing) return;
    const idx = existing.inFlight.findIndex(([s, e]) => s === input.start && e === input.end);
    if (idx !== -1) existing.inFlight.splice(idx, 1);
  });
  const markUploadAssetCreated = vi.fn(async (id: string) => {
    const existing = sessions.get(id);
    if (existing) existing.assetCreated = true;
  });
  const recordUploadRange = vi.fn(async (input: UploadPartInput): Promise<RecordUploadRangeResult> => {
    const existing = sessions.get(input.assetId);
    if (!existing) return { ok: false, reason: "overlapping_range" };
    if (existing.completed) return { ok: false, reason: "already_completed" };
    if (existing.totalBytes !== input.totalBytes) {
      return { ok: false, reason: "total_bytes_mismatch", expectedTotalBytes: existing.totalBytes };
    }
    if (existing.ranges.some(([s, e]) => input.start <= e && input.end >= s)) {
      return { ok: false, reason: "overlapping_range" };
    }
    const sorted = [...existing.ranges, [input.start, input.end] as [number, number]].sort(
      (a, b) => a[0] - b[0],
    );
    const merged: Array<[number, number]> = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
      const last = merged[merged.length - 1];
      if (sorted[i][0] <= last[1] + 1) last[1] = Math.max(last[1], sorted[i][1]);
      else merged.push(sorted[i]);
    }
    existing.ranges = merged;
    const idx = existing.inFlight.findIndex(([s, e]) => s === input.start && e === input.end);
    if (idx !== -1) existing.inFlight.splice(idx, 1);
    existing.completed = merged.length === 1 && merged[0][0] === 0 && merged[0][1] === input.totalBytes - 1;
    return { ok: true, complete: existing.completed };
  });
  const idFromName = vi.fn((name: string) => name);
  const get = vi.fn(() => ({
    getAccessToken,
    invalidateCatalog,
    beginUploadPart,
    releaseUploadPart,
    markUploadAssetCreated,
    recordUploadRange,
  }));
  const fakeEnv = makeEnv({ LR_VAULT: { idFromName, get } as unknown as Env["LR_VAULT"] });
  return {
    fakeEnv,
    getAccessToken,
    invalidateCatalog,
    beginUploadPart,
    releaseUploadPart,
    markUploadAssetCreated,
    recordUploadRange,
    idFromName,
    get,
  };
}

async function seedRealVault(accountId: string): Promise<void> {
  await testEnv.LR_VAULT.get(testEnv.LR_VAULT.idFromName(accountId)).putTokens({
    access_token: "real-vault-token",
    refresh_token: "real-vault-refresh",
    expires_in: 3600,
    obtained_at: Math.floor(Date.now() / 1000),
  });
}

async function vaultExists(accountId: string): Promise<boolean> {
  const target = testEnv.LR_VAULT.idFromName(accountId);
  return (await listDurableObjectIds(testEnv.LR_VAULT)).some((id) => id.equals(target));
}

interface AdobeCall {
  url: string;
  method: string;
  headers: Headers;
  redirect?: RequestRedirect;
  body: Uint8Array | null;
}

/** Queues Adobe responses in order; any fetch beyond the queue throws (surfacing as a 502). */
function mockAdobe(...responses: Response[]): AdobeCall[] {
  const calls: AdobeCall[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      body: init?.body == null ? null : new Uint8Array(await new Response(init.body).arrayBuffer()),
    });
    const next = responses[calls.length - 1];
    if (!next) throw new Error(`Unexpected Adobe fetch #${calls.length}: ${String(input)}`);
    return next;
  });
  return calls;
}

const jpegResponse = () =>
  new Response(JPEG, {
    status: 200,
    headers: { "Content-Type": "image/jpeg", "Content-Length": String(JPEG.byteLength) },
  });
const adobeError = (status: number) =>
  mockAdobeErrorResponse(status, { description: ADOBE_SECRET_TEXT });
const created = () => new Response(null, { status: 201 });

const downloadReq = (method = "GET") =>
  new Request("https://lr.example.test/download/token", { method });

/** PUT with a truthful Content-Length by default; pass `null` for a header to omit it. */
function uploadReq(
  headers: Record<string, string | null> = {},
  body: Uint8Array<ArrayBuffer> = JPEG,
  method = "PUT",
): Request {
  const merged = new Headers({
    "Content-Type": "image/jpeg",
    "Content-Length": String(body.byteLength),
  });
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) merged.delete(name);
    else merged.set(name, value);
  }
  return new Request("https://lr.example.test/upload/token", {
    method,
    headers: merged,
    body: method === "GET" || method === "HEAD" ? undefined : body,
  });
}

function expectNoSecrets(text: string): void {
  expect(text).not.toContain(ADOBE_SECRET_TEXT);
  expect(text).not.toContain("adobe-token");
  expect(text).not.toContain("real-vault-token");
  expect(text).not.toContain(testEnv.ADOBE_CLIENT_ID);
  expect(text).not.toContain(SECRET);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isEmailAllowed (fail-closed, shared allowlist)", () => {
  it.each(["", " , ", "alice@example.com,"])("allowlist %j never matches empty or unlisted emails", (csv) => {
    expect(isEmailAllowed(csv, "")).toBe(false);
    expect(isEmailAllowed(csv, "   ")).toBe(false);
    expect(isEmailAllowed(csv, "bob@example.com")).toBe(false);
    expect(isEmailAllowed(csv, undefined)).toBe(false);
  });

  it("matches case-insensitively and ignores whitespace and empty entries", () => {
    expect(isEmailAllowed("alice@example.com,", "ALICE@example.com")).toBe(true);
    expect(isEmailAllowed(" alice@example.com , , Bob@Example.com ", "bob@example.com")).toBe(true);
    expect(isEmailAllowed("", "alice@example.com")).toBe(false);
  });
});

describe("mintTransferToken (AES-256-GCM sealed)", () => {
  it.each(["thumbnail2x", "640", "1280", "2048", "2560", "fullsize"])(
    "accepts the %s rendition download path",
    async (size) => {
      const payload = downloadPayload({ targetPath: `${ASSET_PATH}/renditions/${size}` });
      const token = await mintTransferToken(SECRET, payload);
      expect(await openToken(SECRET, DOMAIN, token)).toEqual({ ok: true, payload });
    },
  );

  it("accepts export download paths and /master upload paths without leaking plaintext PII or IDs", async () => {
    const exportPayload = downloadPayload({
      targetPath: `${ASSET_PATH}/exports/c2pa_Export-1.jpg`,
      filename: "SecretVacationPhoto.jpg",
    });
    const exportToken = await mintTransferToken(SECRET, exportPayload);
    expect(await openToken(SECRET, DOMAIN, exportToken)).toEqual({ ok: true, payload: exportPayload });

    const decodedExport = new TextDecoder("utf-8", { fatal: false }).decode(fromBase64Url(exportToken)!);
    for (const secretField of [
      exportPayload.email,
      exportPayload.accountId,
      exportPayload.catalogId,
      exportPayload.assetId,
      "SecretVacationPhoto.jpg",
    ]) {
      expect(exportToken).not.toContain(secretField);
      expect(decodedExport).not.toContain(secretField);
    }

    const upload = uploadPayload({ filename: "DSC0001.ARW", sha256: SHA256, maxBytes: 1024 });
    const uploadToken = await mintTransferToken(SECRET, upload);
    expect(await openToken(SECRET, DOMAIN, uploadToken)).toEqual({ ok: true, payload: upload });
    expect(uploadToken).not.toContain("DSC0001.ARW");
    expect(uploadToken).not.toContain(upload.email);
  });

  it("uses the transfer domain, so cursor-domain decryption fails", async () => {
    const token = await mintTransferToken(SECRET, downloadPayload());
    expect(await openToken(SECRET, "lr-mcp:cursor-v1", token)).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
  });

  it("accepts application/octet-stream;video and rejects image/svg+xml at mint time", async () => {
    const videoUpload = uploadPayload({ contentType: "application/octet-stream;video" });
    const token = await mintTransferToken(SECRET, videoUpload);
    expect(await openToken(SECRET, DOMAIN, token)).toEqual({ ok: true, payload: videoUpload });

    await expect(
      mintTransferToken(SECRET, uploadPayload({ contentType: "image/svg+xml" })),
    ).rejects.toThrow(/Invalid transfer token/);
  });

  it.each<[string, TransferTokenPayload]>([
    ["traversal out of exports", downloadPayload({ targetPath: `${ASSET_PATH}/exports/..` })],
    ["traversal through renditions", downloadPayload({ targetPath: `${ASSET_PATH}/renditions/../master` })],
    ["traversal in the middle", downloadPayload({ targetPath: `/v2/catalogs/${catalogId}/../assets/${assetId}/renditions/640` })],
    ["dot-only export id", downloadPayload({ targetPath: `${ASSET_PATH}/exports/.` })],
    ["upload traversal", uploadPayload({ targetPath: `${ASSET_PATH}/master/..` })],
    ["wrong API prefix", downloadPayload({ targetPath: `/v1/catalogs/${catalogId}/assets/${assetId}/renditions/640` })],
    ["absolute URL", downloadPayload({ targetPath: `https://evil.example${ASSET_PATH}/renditions/640` })],
    ["non-asset path", downloadPayload({ targetPath: "/v2/account" })],
    ["unknown rendition size", downloadPayload({ targetPath: `${ASSET_PATH}/renditions/4096` })],
    ["develop XMP path", downloadPayload({ targetPath: `${ASSET_PATH}/xmp/develop` })],
    ["query string", downloadPayload({ targetPath: `${ASSET_PATH}/renditions/640?x=1` })],
    ["non-hex catalog id", downloadPayload({ catalogId: "z".repeat(32), targetPath: `/v2/catalogs/${"z".repeat(32)}/assets/${assetId}/renditions/640` })],
    ["short asset id", downloadPayload({ assetId: "abc123", targetPath: `/v2/catalogs/${catalogId}/assets/abc123/renditions/640` })],
    ["catalogId not matching targetPath", downloadPayload({ catalogId: TEST_IDS.albumId })],
    ["assetId not matching targetPath", uploadPayload({ assetId: TEST_IDS.assetId2 })],
    ["download kind with /master path", downloadPayload({ targetPath: `${ASSET_PATH}/master` })],
    ["upload kind with rendition path", uploadPayload({ targetPath: `${ASSET_PATH}/renditions/fullsize` })],
    ["unknown kind", downloadPayload({ kind: "delete" as never })],
    ["empty accountId", downloadPayload({ accountId: "" })],
    ["empty email", downloadPayload({ email: " " })],
    ["malformed sha256", uploadPayload({ sha256: "abc" })],
    ["non-positive maxBytes", uploadPayload({ maxBytes: 0 })],
    ["pinned non-media contentType", uploadPayload({ contentType: "text/html" })],
  ])("rejects %s", async (_name, payload) => {
    await expect(mintTransferToken(SECRET, payload)).rejects.toThrow(/Invalid transfer token/);
  });
});

const routes = {
  download: {
    payload: downloadPayload,
    otherPayload: uploadPayload,
    handle: (e: Env, token: string) => handleSignedDownload(downloadReq(), e, token),
  },
  upload: {
    payload: uploadPayload,
    otherPayload: downloadPayload,
    handle: (e: Env, token: string) => handleSignedUpload(uploadReq(), e, token),
  },
};

describe.each(["download", "upload"] as const)("%s route edge rejection (zero DO amplification)", (kind) => {
  const route = routes[kind];

  /** Runs against the real LR_VAULT namespace before any real DO tests and proves zero DOs exist. */
  async function expectEdgeRejection(
    token: string,
    accountId: string,
    status: number,
    envOverrides: Partial<Env> = {},
  ): Promise<void> {
    const calls = mockAdobe();
    const res = await route.handle(makeEnv(envOverrides), token);
    expect(res.status).toBe(status);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expectNoSecrets(await res.text());
    expect(calls).toHaveLength(0);
    expect(await listDurableObjectIds(testEnv.LR_VAULT)).toEqual([]);
    expect(await vaultExists(accountId)).toBe(false);
  }

  it("forged signature returns 403", async () => {
    const accountId = randomAccountId();
    const token = await mintTransferToken(SECRET, route.payload({ accountId }));
    const forged = `${token.slice(0, -2)}${token.endsWith("AA") ? "BB" : "AA"}`;
    await expectEdgeRejection(forged, accountId, 403);
  });

  it("token signed with another secret returns 403", async () => {
    const accountId = randomAccountId();
    const token = await mintTransferToken("attacker-secret", route.payload({ accountId }));
    await expectEdgeRejection(token, accountId, 403);
  });

  it("token signed for the cursor domain returns 403", async () => {
    const accountId = randomAccountId();
    const token = await signToken(SECRET, "lr-mcp:cursor-v1", route.payload({ accountId }));
    await expectEdgeRejection(token, accountId, 403);
  });

  it.each(["not-a-token", "", "a.b.c", "!!!.???"])("malformed token %j returns 403", async (token) => {
    await expectEdgeRejection(token, randomAccountId(), 403);
  });

  it("expired token returns 410", async () => {
    const accountId = randomAccountId();
    const token = await signRaw(
      route.payload({ accountId, exp: Math.floor(Date.now() / 1000) - 1 }),
    );
    await expectEdgeRejection(token, accountId, 410);
  });

  it("email removed from ALLOWED_EMAILS returns 403", async () => {
    const accountId = randomAccountId();
    const token = await mintTransferToken(
      SECRET,
      route.payload({ accountId, email: "bob@example.com" }),
    );
    await expectEdgeRejection(token, accountId, 403);
  });

  it.each(["", " , "])("empty ALLOWED_EMAILS %j fails closed with 403", async (allowed) => {
    const accountId = randomAccountId();
    const token = await mintTransferToken(SECRET, route.payload({ accountId }));
    await expectEdgeRejection(token, accountId, 403, { ALLOWED_EMAILS: allowed });
  });

  it("token of the other kind returns 403", async () => {
    const accountId = randomAccountId();
    const token = await mintTransferToken(SECRET, route.otherPayload({ accountId }));
    await expectEdgeRejection(token, accountId, 403);
  });

  it.each<[string, Record<string, unknown>]>([
    ["path traversal", { targetPath: `${ASSET_PATH}/exports/../../../../account` }],
    ["non-allowlisted path", { targetPath: `${ASSET_PATH}/xmp/develop` }],
    ["another asset's path", { targetPath: `/v2/catalogs/${catalogId}/assets/${TEST_IDS.assetId2}/${kind === "download" ? "renditions/fullsize" : "master"}` }],
    ["non-hex catalogId", { catalogId: "not-a-catalog" }],
    ["unsupported version", { v: 2 }],
    ["blank email", { email: "" }],
  ])("validly signed payload with %s returns 403", async (_name, overrides) => {
    const accountId = randomAccountId();
    const token = await signRaw({ ...route.payload({ accountId }), ...overrides });
    await expectEdgeRejection(token, accountId, 403);
  });

  it("validly signed payload with an empty accountId returns 403 without addressing a vault", async () => {
    const { fakeEnv, idFromName, get } = fakeVault();
    const token = await signRaw(route.payload({ accountId: "" }));

    const res = await route.handle(fakeEnv, token);

    expect(res.status).toBe(403);
    expect(idFromName).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(await listDurableObjectIds(testEnv.LR_VAULT)).toEqual([]);
  });
});

describe("handleSignedDownload", () => {
  it("streams JPEG bytes from Adobe with hardened headers (real LrVault)", async () => {
    await seedRealVault(TEST_IDS.accountId);
    const calls = mockAdobe(jpegResponse());
    const token = await mintTransferToken(SECRET, downloadPayload({ filename: "Busan Harbour.jpg" }));

    const res = await handleSignedDownload(downloadReq(), testEnv, token);

    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="Busan Harbour.jpg"');
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(res.headers.get("Content-Length")).toBe(String(JPEG.byteLength));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${ASSET_URL}/renditions/fullsize`);
    expect(calls[0].method).toBe("GET");
    expect(calls[0].headers.get("Authorization")).toBe("Bearer real-vault-token");
    expect(calls[0].headers.get("X-API-Key")).toBe("test-client-id");
    // Positive control for the zero-DO assertions below.
    expect(await vaultExists(TEST_IDS.accountId)).toBe(true);
  });

  it("answers HEAD with headers only, defaulting Content-Type and filename", async () => {
    const { fakeEnv } = fakeVault();
    const calls = mockAdobe(new Response(JPEG)); // no upstream Content-Type
    const token = await mintTransferToken(
      SECRET,
      downloadPayload({ targetPath: `${ASSET_PATH}/exports/export-123` }),
    );

    const res = await handleSignedDownload(downloadReq("HEAD"), fakeEnv, token);

    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="${assetId}.jpg"`);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(calls[0].url).toBe(`${ASSET_URL}/exports/export-123`);
    expect(calls[0].method).toBe("GET"); // Adobe defines no HEAD on these routes
  });

  it("sanitizes filenames so quotes, CRLF and path segments cannot inject headers", async () => {
    const { fakeEnv } = fakeVault();
    mockAdobe(jpegResponse());
    const token = await mintTransferToken(
      SECRET,
      downloadPayload({ filename: '../../evil"\r\nSet-Cookie: x=1.jpg' }),
    );

    const res = await handleSignedDownload(downloadReq(), fakeEnv, token);

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toBe(
      'attachment; filename="evil_Set-Cookie_ x_1.jpg"',
    );
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });

  it("force-refreshes the stale token and retries once on upstream 401", async () => {
    const { fakeEnv, getAccessToken } = fakeVault();
    const calls = mockAdobe(adobeError(401), jpegResponse());
    const token = await mintTransferToken(SECRET, downloadPayload());

    const res = await handleSignedDownload(downloadReq(), fakeEnv, token);

    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(JPEG);
    expect(getAccessToken).toHaveBeenCalledTimes(2);
    expect(getAccessToken).toHaveBeenNthCalledWith(1);
    expect(getAccessToken).toHaveBeenNthCalledWith(2, {
      forceRefreshStaleToken: "adobe-token-stale",
    });
    expect(calls.map((c) => c.headers.get("Authorization"))).toEqual([
      "Bearer adobe-token-stale",
      "Bearer adobe-token-fresh",
    ]);
  });

  it("returns 401 when Adobe still answers 401 after the single retry", async () => {
    const { fakeEnv } = fakeVault();
    const calls = mockAdobe(adobeError(401), adobeError(401));

    const res = await handleSignedDownload(
      downloadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, downloadPayload()),
    );

    expect(res.status).toBe(401);
    expect(calls).toHaveLength(2);
    expectNoSecrets(await res.text());
  });

  it("returns 401 when the forced refresh requires re-authentication", async () => {
    const { fakeEnv } = fakeVault(async (opts) => {
      if (opts?.forceRefreshStaleToken) throw new AdobeReauthRequiredError();
      return "adobe-token-stale";
    });
    const calls = mockAdobe(adobeError(401));

    const res = await handleSignedDownload(
      downloadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, downloadPayload()),
    );

    expect(res.status).toBe(401);
    expect(calls).toHaveLength(1);
  });

  it("returns 401 when the real vault has no Adobe session (error crosses DO RPC)", async () => {
    const calls = mockAdobe();
    const token = await mintTransferToken(SECRET, downloadPayload({ accountId: randomAccountId() }));

    const res = await handleSignedDownload(downloadReq(), testEnv, token);

    expect(res.status).toBe(401);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(calls).toHaveLength(0);
  });

  it("maps upstream 404 to a pending/expired message", async () => {
    const { fakeEnv } = fakeVault();
    mockAdobe(adobeError(404));

    const res = await handleSignedDownload(
      downloadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, downloadPayload()),
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Export not ready or expired." });
  });

  it("redacts upstream 500 bodies, tokens and API key behind a 502", async () => {
    const { fakeEnv } = fakeVault();
    mockAdobe(adobeError(500));

    const res = await handleSignedDownload(
      downloadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, downloadPayload()),
    );

    expect(res.status).toBe(502);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expectNoSecrets(await res.text());
  });

  it("returns a redacted 502 when the Adobe fetch itself fails", async () => {
    const { fakeEnv } = fakeVault();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error(ADOBE_SECRET_TEXT));

    const res = await handleSignedDownload(
      downloadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, downloadPayload()),
    );

    expect(res.status).toBe(502);
    expectNoSecrets(await res.text());
  });

  it.each(["POST", "PUT", "DELETE"])("rejects %s with 405 before any work", async (method) => {
    const { fakeEnv, idFromName, get } = fakeVault();
    const calls = mockAdobe();

    const res = await handleSignedDownload(
      downloadReq(method),
      fakeEnv,
      await mintTransferToken(SECRET, downloadPayload()),
    );

    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(idFromName).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });
});

describe("handleSignedUpload", () => {
  it("single-shot upload creates the asset, then streams bytes to /master (real LrVault)", async () => {
    await seedRealVault(TEST_IDS.accountId);
    const calls = mockAdobe(created(), created());
    const token = await mintTransferToken(
      SECRET,
      uploadPayload({
        filename: "photos/2024/DSC0001.jpg",
        captureDate: "2024-05-01T10:00:00",
        sha256: SHA256,
        maxBytes: 1024,
      }),
    );

    const res = await handleSignedUpload(uploadReq(), testEnv, token);

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ status: "uploaded", asset_id: assetId, complete: true });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `PUT ${ASSET_URL}`,
      `PUT ${ASSET_URL}/master`,
    ]);
    for (const call of calls) {
      expect(call.headers.get("Authorization")).toBe("Bearer real-vault-token");
      expect(call.headers.get("X-API-Key")).toBe("test-client-id");
    }
    expect(calls[0].headers.get("Content-Type")).toBe("application/json");
    expect(calls[0].headers.get("If-None-Match")).toBe("*");
    expect(calls[0].redirect).toBe("manual");
    expect(calls[1].redirect).toBe("manual");
    expect(JSON.parse(new TextDecoder().decode(calls[0].body!))).toEqual({
      subtype: "image",
      payload: {
        captureDate: "2024-05-01T10:00:00",
        importSource: {
          fileName: "DSC0001.jpg",
          importedOnDevice: "test-client-id",
          importedBy: TEST_IDS.accountId,
          importTimestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
          sha256: SHA256,
        },
      },
    });
    expect(calls[1].headers.get("Content-Type")).toBe("image/jpeg");
    expect(calls[1].headers.get("Content-Length")).toBe(String(JPEG.byteLength));
    expect(calls[1].headers.get("Content-Range")).toBeNull();
    expect(calls[1].body).toEqual(JPEG);
  });

  it("creates a video asset with default captureDate and no sha256", async () => {
    const { fakeEnv } = fakeVault();
    const calls = mockAdobe(created(), created());
    const token = await mintTransferToken(SECRET, uploadPayload());

    const res = await handleSignedUpload(
      uploadReq({ "Content-Type": 'Video/MP4; codecs="avc1"' }),
      fakeEnv,
      token,
    );

    expect(res.status).toBe(200);
    const body = JSON.parse(new TextDecoder().decode(calls[0].body!));
    expect(body.subtype).toBe("video");
    expect(body.payload.captureDate).toBe("0000-00-00T00:00:00");
    expect(body.payload.importSource.fileName).toBe(assetId);
    expect(body.payload.importSource).not.toHaveProperty("sha256");
    expect(calls[1].headers.get("Content-Type")).toBe("video/mp4");
  });

  it("uses the content type pinned on the token for octet-stream uploads", async () => {
    const { fakeEnv } = fakeVault();
    const calls = mockAdobe(created(), created());
    const token = await mintTransferToken(SECRET, uploadPayload({ contentType: "video/quicktime" }));

    const res = await handleSignedUpload(
      uploadReq({ "Content-Type": "application/octet-stream" }),
      fakeEnv,
      token,
    );

    expect(res.status).toBe(200);
    expect(JSON.parse(new TextDecoder().decode(calls[0].body!)).subtype).toBe("video");
    expect(calls[1].headers.get("Content-Type")).toBe("video/quicktime");
  });

  it("multi-chunk upload creates the asset only on the first chunk and forwards Content-Range", async () => {
    const { fakeEnv } = fakeVault();
    const token = await mintTransferToken(SECRET, uploadPayload({ maxBytes: 200 }));
    const chunk1 = new Uint8Array(100).fill(1);
    const chunk2 = new Uint8Array(100).fill(2);

    const firstCalls = mockAdobe(created(), created());
    const first = await handleSignedUpload(
      uploadReq({ "Content-Range": "bytes 0-99/200" }, chunk1),
      fakeEnv,
      token,
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: "uploaded", asset_id: assetId, complete: false });
    expect(firstCalls.map((c) => c.url)).toEqual([ASSET_URL, `${ASSET_URL}/master`]);
    expect(firstCalls[1].headers.get("Content-Range")).toBe("bytes 0-99/200");
    expect(firstCalls[1].headers.get("Content-Length")).toBe("100");
    expect(firstCalls[1].body).toEqual(chunk1);

    vi.restoreAllMocks();
    const secondCalls = mockAdobe(created());
    const second = await handleSignedUpload(
      uploadReq({ "Content-Range": "bytes 100-199/200" }, chunk2),
      fakeEnv,
      token,
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ status: "uploaded", asset_id: assetId, complete: true });
    expect(secondCalls.map((c) => `${c.method} ${c.url}`)).toEqual([`PUT ${ASSET_URL}/master`]);
    expect(secondCalls[0].headers.get("Content-Range")).toBe("bytes 100-199/200");
    expect(secondCalls[0].body).toEqual(chunk2);
  });

  it("retries asset creation once with a force-refreshed token on 401", async () => {
    const { fakeEnv, getAccessToken } = fakeVault();
    const calls = mockAdobe(adobeError(401), created(), created());

    const res = await handleSignedUpload(
      uploadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, uploadPayload()),
    );

    expect(res.status).toBe(200);
    expect(getAccessToken).toHaveBeenNthCalledWith(2, {
      forceRefreshStaleToken: "adobe-token-stale",
    });
    expect(calls.map((c) => [c.url, c.headers.get("Authorization")])).toEqual([
      [ASSET_URL, "Bearer adobe-token-stale"],
      [ASSET_URL, "Bearer adobe-token-fresh"],
      [`${ASSET_URL}/master`, "Bearer adobe-token-fresh"],
    ]);
    expect(calls[1].body).toEqual(calls[0].body);
  });

  it("returns 401 without calling /master when asset creation stays 401", async () => {
    const { fakeEnv } = fakeVault();
    const calls = mockAdobe(adobeError(401), adobeError(401));

    const res = await handleSignedUpload(
      uploadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, uploadPayload()),
    );

    expect(res.status).toBe(401);
    expect(calls.map((c) => c.url)).toEqual([ASSET_URL, ASSET_URL]);
    expectNoSecrets(await res.text());
  });

  it("returns 401 without replaying the streamed body when /master answers 401", async () => {
    const { fakeEnv, getAccessToken } = fakeVault();
    const calls = mockAdobe(created(), adobeError(401));

    const res = await handleSignedUpload(
      uploadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, uploadPayload()),
    );

    expect(res.status).toBe(401);
    expect(calls).toHaveLength(2);
    expect(getAccessToken).toHaveBeenCalledTimes(1);
  });

  it("maps 412 on asset creation to a 409 duplicate and never calls /master", async () => {
    const { fakeEnv } = fakeVault();
    const calls = mockAdobe(adobeError(412));

    const res = await handleSignedUpload(
      uploadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, uploadPayload({ sha256: SHA256 })),
    );

    expect(res.status).toBe(409);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({
      status: "duplicate",
      asset_id: assetId,
      message: "Asset already exists in catalog (SHA-256 duplicate).",
    });
    expect(calls.map((c) => c.url)).toEqual([ASSET_URL]);
  });

  it("redacts a 500 on asset creation and never calls /master", async () => {
    const { fakeEnv } = fakeVault();
    const calls = mockAdobe(adobeError(500));

    const res = await handleSignedUpload(
      uploadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, uploadPayload()),
    );

    expect(res.status).toBe(502);
    expect(calls).toHaveLength(1);
    expectNoSecrets(await res.text());
  });

  it("redacts a 500 from /master", async () => {
    const { fakeEnv } = fakeVault();
    mockAdobe(created(), adobeError(500));

    const res = await handleSignedUpload(
      uploadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, uploadPayload()),
    );

    expect(res.status).toBe(502);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expectNoSecrets(await res.text());
  });

  it("returns 401 when the vault requires re-authentication", async () => {
    const { fakeEnv } = fakeVault(async () => {
      throw new AdobeReauthRequiredError();
    });
    const calls = mockAdobe();

    const res = await handleSignedUpload(
      uploadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, uploadPayload()),
    );

    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  const overCap = String(MAX_UPLOAD_CHUNK_BYTES + 1);
  it.each<[string, number, Record<string, string | null>, Partial<TransferTokenPayload>]>([
    ["missing Content-Length", 411, { "Content-Length": null }, {}],
    ["non-numeric Content-Length", 400, { "Content-Length": "abc" }, {}],
    ["negative Content-Length", 400, { "Content-Length": "-5" }, {}],
    ["fractional Content-Length", 400, { "Content-Length": "1.5" }, {}],
    ["zero Content-Length", 400, { "Content-Length": "0" }, {}],
    ["Content-Length over 95 MB", 413, { "Content-Length": overCap }, {}],
    ["Content-Length over token maxBytes", 413, {}, { maxBytes: JPEG.byteLength - 1 }],
    ["Content-Range total over token maxBytes", 413, { "Content-Range": "bytes 0-9/500" }, { maxBytes: 200 }],
    ["Content-Range without total", 400, { "Content-Range": "bytes 0-9" }, {}],
    ["Content-Range with wildcard total", 400, { "Content-Range": "bytes 0-9/*" }, {}],
    ["Content-Range with wrong unit", 400, { "Content-Range": "items 0-9/20" }, {}],
    ["Content-Range with start after end", 400, { "Content-Range": "bytes 9-0/20" }, {}],
    ["Content-Range end beyond total", 400, { "Content-Range": "bytes 0-9/9" }, {}],
    ["Content-Range span not matching Content-Length", 400, { "Content-Range": "bytes 0-4/20" }, {}],
    ["missing Content-Type", 415, { "Content-Type": null }, {}],
    ["text/html", 415, { "Content-Type": "text/html" }, {}],
    ["application/json", 415, { "Content-Type": "application/json; charset=utf-8" }, {}],
    ["image/svg+xml", 415, { "Content-Type": "image/svg+xml" }, {}],
  ])("rejects %s with %i before touching LrVault", async (_name, status, headers, overrides) => {
    const { fakeEnv, idFromName, get } = fakeVault();
    const calls = mockAdobe();
    const token = await mintTransferToken(SECRET, uploadPayload(overrides));

    const res = await handleSignedUpload(uploadReq(headers), fakeEnv, token);

    expect(res.status).toBe(status);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(idFromName).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("explains Content-Range chunking when a single request exceeds 95 MB", async () => {
    expect(MAX_UPLOAD_CHUNK_BYTES).toBe(95 * 1024 * 1024);
    const { fakeEnv } = fakeVault();

    const res = await handleSignedUpload(
      uploadReq({ "Content-Length": overCap }),
      fakeEnv,
      await mintTransferToken(SECRET, uploadPayload()),
    );

    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: string; max_chunk_bytes: number };
    expect(body.error).toContain("Content-Range");
    expect(body.error).toContain(String(MAX_UPLOAD_CHUNK_BYTES));
    expect(body.max_chunk_bytes).toBe(MAX_UPLOAD_CHUNK_BYTES);
  });

  it.each(["GET", "POST", "DELETE"])("rejects %s with 405 before any work", async (method) => {
    const { fakeEnv, idFromName } = fakeVault();
    const calls = mockAdobe();

    const res = await handleSignedUpload(
      uploadReq({}, JPEG, method),
      fakeEnv,
      await mintTransferToken(SECRET, uploadPayload()),
    );

    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("PUT");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(idFromName).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("preserves application/octet-stream;video as subtype video on /upload/:token", async () => {
    const { fakeEnv } = fakeVault();
    const calls = mockAdobe(created(), created());
    const token = await mintTransferToken(SECRET, uploadPayload());

    const res = await handleSignedUpload(
      uploadReq({ "Content-Type": "application/octet-stream;video" }),
      fakeEnv,
      token,
    );

    expect(res.status).toBe(200);
    const meta = JSON.parse(new TextDecoder().decode(calls[0].body!)) as { subtype: string };
    expect(meta.subtype).toBe("video");
    expect(calls[1].headers.get("Content-Type")).toBe("application/octet-stream;video");
  });

  it("invalidates catalog and returns retryable 409 on stale-catalog 404 (code=1000, errors.catalog)", async () => {
    const { fakeEnv, invalidateCatalog } = fakeVault();
    mockAdobe(
      new Response(
        JSON.stringify({ code: 1000, description: "Invalid parameters", errors: { catalog: ["not found"] } }),
        { status: 404, headers: { "Content-Type": "application/json" } },
      ),
    );
    const token = await mintTransferToken(SECRET, uploadPayload());

    const res = await handleSignedUpload(uploadReq(), fakeEnv, token);

    expect(res.status).toBe(409);
    expect(invalidateCatalog).toHaveBeenCalledTimes(1);
    const body = (await res.json()) as { error: string; retryable: boolean; code: string };
    expect(body.retryable).toBe(true);
    expect(body.code).toBe("stale_catalog");
    expect(body.error).toMatch(/fresh upload session/i);
  });

  it("tracks upload sessions in real LrVault: idempotent part-0 retry, out-of-order completion, and 409 conflicts", async () => {
    const accountId = randomAccountId();
    const freshAssetId = crypto.randomUUID().replaceAll("-", "");
    await seedRealVault(accountId);
    const token = await mintTransferToken(
      SECRET,
      uploadPayload({
        accountId,
        assetId: freshAssetId,
        targetPath: `/v2/catalogs/${catalogId}/assets/${freshAssetId}/master`,
        maxBytes: 200,
      }),
    );

    const part0 = new Uint8Array(100).fill(1);
    const part1 = new Uint8Array(100).fill(2);

    // 1. Part 0 creates asset (201) then /master fails (503)
    const attempt1Calls = mockAdobe(created(), adobeError(503));
    const fail1 = await handleSignedUpload(
      uploadReq({ "Content-Range": "bytes 0-99/200" }, part0),
      testEnv,
      token,
    );
    expect(fail1.status).toBe(502);
    expect(attempt1Calls).toHaveLength(2);
    expect(attempt1Calls[0].headers.get("If-None-Match")).toBe("*");

    // 2. Out-of-order final chunk (100-199/200) succeeds BEFORE part 0 retry -> complete MUST be false!
    vi.restoreAllMocks();
    const part1Calls = mockAdobe(created());
    const res1 = await handleSignedUpload(
      uploadReq({ "Content-Range": "bytes 100-199/200" }, part1),
      testEnv,
      token,
    );
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ status: "uploaded", asset_id: freshAssetId, complete: false });
    expect(part1Calls).toHaveLength(1);

    // 3. Changed total_bytes -> 409 without hitting Adobe
    vi.restoreAllMocks();
    const badTotalCalls = mockAdobe();
    const badTotal = await handleSignedUpload(
      uploadReq({ "Content-Range": "bytes 0-99/150" }, part0),
      testEnv,
      token,
    );
    expect(badTotal.status).toBe(409);
    expect(badTotalCalls).toHaveLength(0);

    // 4. Overlapping range -> 409 without hitting Adobe
    vi.restoreAllMocks();
    const overlapCalls = mockAdobe();
    const overlap = await handleSignedUpload(
      uploadReq({ "Content-Range": "bytes 50-149/200" }, part0),
      testEnv,
      token,
    );
    expect(overlap.status).toBe(409);
    expect(overlapCalls).toHaveLength(0);

    // 5. Safe idempotent retry of part 0 skips duplicate PUT /assets/{id} and completes [0, 200)!
    vi.restoreAllMocks();
    const retry0Calls = mockAdobe(created());
    const retry0 = await handleSignedUpload(
      uploadReq({ "Content-Range": "bytes 0-99/200" }, part0),
      testEnv,
      token,
    );
    expect(retry0.status).toBe(200);
    expect(await retry0.json()).toEqual({ status: "uploaded", asset_id: freshAssetId, complete: true });
    expect(retry0Calls).toHaveLength(1);
    expect(retry0Calls[0].url).toContain(`/assets/${freshAssetId}/master`);

    // 6. Post-completion replay -> 409 without hitting Adobe
    vi.restoreAllMocks();
    const replayCalls = mockAdobe();
    const replay = await handleSignedUpload(
      uploadReq({ "Content-Range": "bytes 0-99/200" }, part0),
      testEnv,
      token,
    );
    expect(replay.status).toBe(409);
    expect(replayCalls).toHaveLength(0);
  });

  it("refreshes once on Adobe expired-token 403 error_code 4300 and blocks 3xx redirects", async () => {
    const { fakeEnv, getAccessToken } = fakeVault();
    const expired403 = new Response(
      JSON.stringify({ error_code: "4300", message: "Token expired" }),
      { status: 403, headers: { "Content-Type": "application/json" } },
    );
    const dlCalls = mockAdobe(expired403, jpegResponse());
    const dlRes = await handleSignedDownload(
      downloadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, downloadPayload()),
    );
    expect(dlRes.status).toBe(200);
    expect(getAccessToken).toHaveBeenCalledTimes(2);
    expect(dlCalls.every((c) => c.redirect === "manual")).toBe(true);

    // 3xx redirect is never followed and returns redacted 502
    vi.restoreAllMocks();
    mockAdobe(new Response(null, { status: 302, headers: { Location: "https://evil.example/leak" } }));
    const redirRes = await handleSignedDownload(
      downloadReq(),
      fakeEnv,
      await mintTransferToken(SECRET, downloadPayload()),
    );
    expect(redirRes.status).toBe(502);
    expect(await redirRes.text()).not.toContain("evil.example");
  });

  it("rejects concurrent overlapping upload PUTs before hitting Adobe and releases on failure", async () => {
    const accountId = randomAccountId();
    const freshAssetId = randomAccountId();
    await seedRealVault(accountId);
    const token = await mintTransferToken(
      SECRET,
      uploadPayload({
        accountId,
        assetId: freshAssetId,
        targetPath: `/v2/catalogs/${catalogId}/assets/${freshAssetId}/master`,
        filename: "concurrent.jpg",
        sha256: SHA256,
        maxBytes: 200,
      }),
    );

    let releaseFirstMaster!: () => void;
    let firstMasterStarted!: () => void;
    const firstMasterStartedP = new Promise<void>((resolve) => {
      firstMasterStarted = resolve;
    });
    const firstMasterGate = new Promise<void>((resolve) => {
      releaseFirstMaster = resolve;
    });

    const adobeUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      adobeUrls.push(url);
      if (url.endsWith(`/assets/${freshAssetId}`)) {
        return created();
      }
      firstMasterStarted();
      await firstMasterGate;
      return new Response("upstream failure", { status: 503 });
    });

    const part0 = new Uint8Array(100).fill(0xaa);
    const firstUploadP = handleSignedUpload(
      uploadReq({ "Content-Range": "bytes 0-99/200" }, part0),
      testEnv,
      token,
    );
    await firstMasterStartedP;

    // Overlapping PUT while part 0 is still in flight is rejected with 409 without calling Adobe
    const callsBeforeOverlap = adobeUrls.length;
    const overlappingRes = await handleSignedUpload(
      uploadReq({ "Content-Range": "bytes 50-149/200" }, part0),
      testEnv,
      token,
    );
    expect(overlappingRes.status).toBe(409);
    expect(adobeUrls.length).toBe(callsBeforeOverlap);

    // Let first PUT fail with Adobe 503 -> redacted 502 and finally releases in-flight reservation so retry succeeds
    releaseFirstMaster();
    const firstRes = await firstUploadP;
    expect(firstRes.status).toBe(502);

    vi.restoreAllMocks();
    const retryCalls = mockAdobe(created());
    const retryRes = await handleSignedUpload(
      uploadReq({ "Content-Range": "bytes 0-99/200" }, part0),
      testEnv,
      token,
    );
    expect(retryRes.status).toBe(200);
    expect(retryCalls).toHaveLength(1);
    expect(retryCalls[0].url).toContain(`/assets/${freshAssetId}/master`);
  });
});
