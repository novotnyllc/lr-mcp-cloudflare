import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ADOBE_IMS_ORIGIN,
  isAdobeReauthRequiredError,
  LrApiError,
  type Env,
} from "../src/types.ts";
import { LrVault } from "../src/vault/lr-vault-do.ts";
import { mockImsTokenResponse, TEST_IDS } from "./helpers/mock-adobe.ts";

const testEnv = env as unknown as Env;
const ADOBE_TOKEN_URL = `${ADOBE_IMS_ORIGIN}/ims/token/v3`;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function getFreshVaultStub(label: string) {
  const id = testEnv.LR_VAULT.idFromName(`${label}-${crypto.randomUUID()}`);
  return testEnv.LR_VAULT.get(id);
}

interface StoredTokenSnapshot {
  [key: string]: SqlStorageValue;
  access_token: string;
  refresh_token: string | null;
  expires_in: number;
  token_type: string | null;
  obtained_at: number;
  reauth_required: number;
  reauth_reason: string | null;
}

async function readStoredTokenRow(
  stub: DurableObjectStub<Env["LR_VAULT"] extends DurableObjectNamespace<infer T> ? T : never>,
): Promise<StoredTokenSnapshot | undefined> {
  return await runInDurableObject(stub, (_instance, state) => {
    return state.storage.sql
      .exec<StoredTokenSnapshot>(
        "SELECT access_token, refresh_token, expires_in, token_type, obtained_at, reauth_required, reauth_reason FROM tokens WHERE id = 1",
      )
      .toArray()[0];
  });
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers?: HeadersInit,
): Response {
  const h = new Headers(headers);
  if (!h.has("Content-Type")) {
    h.set("Content-Type", "application/json");
  }
  return new Response(JSON.stringify(body), { status, headers: h });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("U2 LrVault SQLite Durable Object", () => {
  it("initializes clean-slate SQLite schema with tokens, metadata_cache, and upload_sessions tables", async () => {
    const stub = getFreshVaultStub("schema");

    const { tables, tokenColumns } = await runInDurableObject(
      stub,
      (instance, state) => {
        expect(instance).toBeInstanceOf(LrVault);
        const tables = state.storage.sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
          )
          .toArray()
          .map((r) => r.name);
        const tokenColumns = state.storage.sql
          .exec<{ name: string }>("PRAGMA table_info(tokens)")
          .toArray()
          .map((r) => r.name);
        return { tables, tokenColumns };
      },
    );

    expect(tables).toEqual(["metadata_cache", "tokens", "upload_sessions"]);
    expect(tokenColumns).toEqual([
      "id",
      "access_token",
      "refresh_token",
      "expires_in",
      "token_type",
      "obtained_at",
      "reauth_required",
      "reauth_reason",
    ]);
  });

  it("performs atomic token write and read without hitting Adobe IMS when unexpired", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const stub = getFreshVaultStub("put-get");
    const now = nowSeconds();

    await stub.putTokens({
      access_token: "valid-access-token",
      refresh_token: "valid-refresh-token",
      expires_in: 3600,
      token_type: "bearer",
      obtained_at: now,
    });

    const token = await stub.getAccessToken();
    expect(token).toBe("valid-access-token");
    expect(fetchSpy).not.toHaveBeenCalled();

    const row = await readStoredTokenRow(stub);
    expect(row).toEqual({
      access_token: "valid-access-token",
      refresh_token: "valid-refresh-token",
      expires_in: 3600,
      token_type: "bearer",
      obtained_at: now,
      reauth_required: 0,
      reauth_reason: null,
    });
  });

  it("throws AdobeReauthRequiredError on empty vault and after markReauthRequired", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const stub = getFreshVaultStub("empty-and-mark");

    let emptyErr: unknown;
    try {
      await stub.getAccessToken();
    } catch (err) {
      emptyErr = err;
    }
    expect(isAdobeReauthRequiredError(emptyErr)).toBe(true);

    const emptyCheck = await stub.checkOrRefreshSession();
    expect(emptyCheck.status).toBe("reauth_required");

    await stub.putTokens({
      access_token: "tok-active",
      refresh_token: "ref-active",
      expires_in: 3600,
      obtained_at: nowSeconds(),
    });

    await stub.markReauthRequired("User revoked consent in Adobe account");

    let markedErr: unknown;
    try {
      await stub.getAccessToken();
    } catch (err) {
      markedErr = err;
    }
    expect(isAdobeReauthRequiredError(markedErr)).toBe(true);
    expect((markedErr as Error).message).toContain(
      "User revoked consent in Adobe account",
    );

    const markedCheck = await stub.checkOrRefreshSession();
    expect(markedCheck).toEqual({
      status: "reauth_required",
      reason: "User revoked consent in Adobe account",
    });

    // Re-authenticating via putTokens resets reauth_required and clears reauth_reason
    await stub.putTokens({
      access_token: "tok-reauthed",
      refresh_token: "ref-reauthed",
      expires_in: 3600,
      obtained_at: nowSeconds(),
    });
    expect(await stub.getAccessToken()).toBe("tok-reauthed");
    expect(await stub.checkOrRefreshSession()).toEqual({ status: "ok" });
    const recoveredRow = await readStoredTokenRow(stub);
    expect(recoveredRow?.reauth_required).toBe(0);
    expect(recoveredRow?.reauth_reason).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("honors the 300-second proactive expiry buffer and sends Basic auth + form refresh request", async () => {
    const stub = getFreshVaultStub("proactive-buffer");
    const now = nowSeconds();

    // Outside 300s buffer: no refresh
    await stub.putTokens({
      access_token: "tok-outside-buffer",
      refresh_token: "ref-1",
      expires_in: 305,
      obtained_at: now,
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(await stub.getAccessToken()).toBe("tok-outside-buffer");
    expect(fetchSpy).not.toHaveBeenCalled();

    // Inside 300s buffer (299s remaining): refreshes proactively
    await stub.putTokens({
      access_token: "tok-inside-buffer",
      refresh_token: "ref-old-secret",
      expires_in: 299,
      obtained_at: now,
    });

    fetchSpy.mockImplementationOnce(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe(ADOBE_TOKEN_URL);
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe(
        `Basic ${btoa("test-client-id:test-client-secret")}`,
      );
      expect(headers.get("Content-Type")).toBe(
        "application/x-www-form-urlencoded",
      );
      const params = new URLSearchParams(String(init?.body ?? ""));
      expect(params.get("grant_type")).toBe("refresh_token");
      expect(params.get("refresh_token")).toBe("ref-old-secret");

      // Omit refresh_token to verify prior refresh_token is preserved
      return jsonResponse({
        access_token: "tok-proactively-refreshed",
        expires_in: 86400,
        token_type: "bearer",
      });
    });

    const refreshed = await stub.getAccessToken();
    expect(refreshed).toBe("tok-proactively-refreshed");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const row = await readStoredTokenRow(stub);
    expect(row?.access_token).toBe("tok-proactively-refreshed");
    expect(row?.refresh_token).toBe("ref-old-secret");
    expect(row?.expires_in).toBe(86400);
    expect(row?.reauth_required).toBe(0);
  });

  it("coalesces 5 concurrent refreshes into one Adobe IMS call and atomically persists rotated refresh token (AE3)", async () => {
    const stub = getFreshVaultStub("concurrent-5-way");
    const now = nowSeconds();

    await stub.putTokens({
      access_token: "expired-access",
      refresh_token: "refresh-gen-1",
      expires_in: 60, // within 300s proactive buffer
      obtained_at: now - 10,
    });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => {
        // Simulated Adobe IMS latency inside the DO's own I/O context so all 5
        // concurrent RPC callers overlap while the refresh is in flight.
        await delay(20);
        return jsonResponse(
          mockImsTokenResponse({
            access_token: "rotated-access-gen-2",
            refresh_token: "rotated-refresh-gen-2",
            expires_in: 86400,
          }),
        );
      });

    // Launch 5 concurrent callers simultaneously
    const results = await Promise.all([
      stub.getAccessToken(),
      stub.getAccessToken(),
      stub.getAccessToken(),
      stub.getAccessToken(),
      stub.getAccessToken(),
    ]);
    expect(results).toEqual([
      "rotated-access-gen-2",
      "rotated-access-gen-2",
      "rotated-access-gen-2",
      "rotated-access-gen-2",
      "rotated-access-gen-2",
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Verify rotated refresh token was persisted atomically BEFORE resolution
    const row = await readStoredTokenRow(stub);
    expect(row?.access_token).toBe("rotated-access-gen-2");
    expect(row?.refresh_token).toBe("rotated-refresh-gen-2");
    expect(row?.expires_in).toBe(86400);
    expect(row?.reauth_required).toBe(0);
  });

  it("deduplicates concurrent and post-refresh reactive 401 forceRefreshStaleToken calls", async () => {
    const stub = getFreshVaultStub("reactive-401-dedup");
    const now = nowSeconds();

    await stub.putTokens({
      access_token: "stale-token-v1",
      refresh_token: "refresh-v1",
      expires_in: 3600, // unexpired by clock, rejected reactively by Lightroom 401
      obtained_at: now,
    });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        await delay(20);
        return jsonResponse(
          mockImsTokenResponse({
            access_token: "fresh-token-v2",
            refresh_token: "refresh-v2",
            expires_in: 86400,
          }),
        );
      });

    // Two concurrent callers report the same stale token
    const twoCallers = await Promise.all([
      stub.getAccessToken({ forceRefreshStaleToken: "stale-token-v1" }),
      stub.getAccessToken({ forceRefreshStaleToken: "stale-token-v1" }),
    ]);

    expect(twoCallers).toEqual(["fresh-token-v2", "fresh-token-v2"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Third caller arrives AFTER refresh completed still holding stale-token-v1
    const thirdResult = await stub.getAccessToken({
      forceRefreshStaleToken: "stale-token-v1",
    });
    expect(thirdResult).toBe("fresh-token-v2");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // If Lightroom later 401s on fresh-token-v2 itself, a new refresh DOES occur
    fetchSpy.mockImplementationOnce(async () =>
      jsonResponse(
        mockImsTokenResponse({
          access_token: "fresh-token-v3",
          refresh_token: "refresh-v3",
          expires_in: 86400,
        }),
      ),
    );
    expect(
      await stub.getAccessToken({ forceRefreshStaleToken: "fresh-token-v2" }),
    ).toBe("fresh-token-v3");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("marks reauth_required on permanent invalid_grant (400/401) and missing refresh token", async () => {
    const stub = getFreshVaultStub("invalid-grant");
    const now = nowSeconds();

    await stub.putTokens({
      access_token: "expired-tok",
      refresh_token: "revoked-ref",
      expires_in: 10,
      obtained_at: now - 100,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      async () =>
        jsonResponse(
          {
            error: "invalid_grant",
            error_description: "refresh_token expired or revoked",
          },
          400,
        ),
    );

    let err1: unknown;
    try {
      await stub.getAccessToken();
    } catch (err) {
      err1 = err;
    }
    expect(isAdobeReauthRequiredError(err1)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const row = await readStoredTokenRow(stub);
    expect(row?.reauth_required).toBe(1);
    expect(row?.reauth_reason).toContain("invalid_grant");

    // Subsequent calls fail immediately from SQLite without hitting Adobe IMS
    let err2: unknown;
    try {
      await stub.getAccessToken();
    } catch (err) {
      err2 = err;
    }
    expect(isAdobeReauthRequiredError(err2)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 401 invalid_grant on another vault
    const stub401 = getFreshVaultStub("invalid-grant-401");
    await stub401.putTokens({
      access_token: "expired-tok-401",
      refresh_token: "revoked-ref-401",
      expires_in: 10,
      obtained_at: now - 100,
    });
    fetchSpy.mockImplementationOnce(async () =>
      jsonResponse({ error: "invalid_grant" }, 401),
    );
    const check401 = await stub401.checkOrRefreshSession();
    expect(check401.status).toBe("reauth_required");
    expect((await readStoredTokenRow(stub401))?.reauth_required).toBe(1);

    // Missing refresh_token when expired marks reauth_required without fetching
    const stubMissing = getFreshVaultStub("missing-refresh");
    await stubMissing.putTokens({
      access_token: "expired-no-refresh",
      expires_in: 10,
      obtained_at: now - 100,
    });
    const fetchCountBefore = fetchSpy.mock.calls.length;
    let missingErr: unknown;
    try {
      await stubMissing.getAccessToken();
    } catch (err) {
      missingErr = err;
    }
    expect(isAdobeReauthRequiredError(missingErr)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(fetchCountBefore);
    expect((await readStoredTokenRow(stubMissing))?.reauth_required).toBe(1);
  });

  it("preserves stored refresh token and throws retryable LrApiError on transient 503, 429, and network errors", async () => {
    const stub = getFreshVaultStub("transient-errors");
    const now = nowSeconds();

    await stub.putTokens({
      access_token: "expiring-tok",
      refresh_token: "precious-refresh-token",
      expires_in: 10,
      obtained_at: now - 100,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch");

    // 1. Adobe 503 with Retry-After: verify typed LrApiError in-process & preserved token
    fetchSpy.mockImplementationOnce(
      async () =>
        new Response("Service Unavailable", {
          status: 503,
          headers: { "Retry-After": "45" },
        }),
    );

    const err503 = await runInDurableObject(stub, async (instance) => {
      try {
        await instance.getAccessToken();
        return null;
      } catch (err) {
        return err;
      }
    });
    expect(err503).toBeInstanceOf(LrApiError);
    expect((err503 as LrApiError).status).toBe(503);
    expect((err503 as LrApiError).retryable).toBe(true);
    expect((err503 as LrApiError).retryAfterSeconds).toBe(45);
    expect(isAdobeReauthRequiredError(err503)).toBe(false);

    const rowAfter503 = await readStoredTokenRow(stub);
    expect(rowAfter503?.reauth_required).toBe(0);
    expect(rowAfter503?.refresh_token).toBe("precious-refresh-token");

    // 2. Adobe 429 with Retry-After via checkOrRefreshSession
    fetchSpy.mockImplementationOnce(
      async () =>
        new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "12" },
        }),
    );
    const check429 = await stub.checkOrRefreshSession();
    expect(check429.status).toBe("temporarily_unavailable");
    if (check429.status === "temporarily_unavailable") {
      expect(check429.retryAfter).toBe(12);
    }
    expect((await readStoredTokenRow(stub))?.reauth_required).toBe(0);
    expect((await readStoredTokenRow(stub))?.refresh_token).toBe(
      "precious-refresh-token",
    );

    // 3. Network failure preserves refresh token and returns temporarily_unavailable
    fetchSpy.mockRejectedValueOnce(new TypeError("network reset"));
    const checkNet = await stub.checkOrRefreshSession();
    expect(checkNet.status).toBe("temporarily_unavailable");
    expect((await readStoredTokenRow(stub))?.reauth_required).toBe(0);
    expect((await readStoredTokenRow(stub))?.refresh_token).toBe(
      "precious-refresh-token",
    );

    // 4. Once Adobe recovers, refresh succeeds using the preserved refresh token
    fetchSpy.mockImplementationOnce(async (_input, init) => {
      const params = new URLSearchParams(String(init?.body ?? ""));
      expect(params.get("refresh_token")).toBe("precious-refresh-token");
      return jsonResponse(
        mockImsTokenResponse({
          access_token: "recovered-access-token",
          refresh_token: "recovered-refresh-token",
          expires_in: 86400,
        }),
      );
    });
    expect(await stub.getAccessToken()).toBe("recovered-access-token");
    expect((await readStoredTokenRow(stub))?.refresh_token).toBe(
      "recovered-refresh-token",
    );
  });

  it("checkOrRefreshSession fast-paths unexpired tokens and refreshes expiring tokens", async () => {
    const stub = getFreshVaultStub("check-session");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const now = nowSeconds();

    // Unexpired fast-path: zero fetch calls
    await stub.putTokens({
      access_token: "fast-path-access",
      refresh_token: "fast-path-refresh",
      expires_in: 3600,
      obtained_at: now,
    });
    expect(await stub.checkOrRefreshSession()).toEqual({ status: "ok" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Expiring: triggers refresh and returns ok
    await stub.putTokens({
      access_token: "expiring-access",
      refresh_token: "expiring-refresh",
      expires_in: 120,
      obtained_at: now,
    });
    fetchSpy.mockImplementationOnce(async () =>
      jsonResponse(
        mockImsTokenResponse({
          access_token: "refreshed-by-check",
          refresh_token: "refreshed-by-check-rt",
          expires_in: 86400,
        }),
      ),
    );
    expect(await stub.checkOrRefreshSession()).toEqual({ status: "ok" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await stub.getAccessToken()).toBe("refreshed-by-check");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("manages metadata_cache TTL with pruning on read and targeted album/catalog invalidation", async () => {
    const stub = getFreshVaultStub("metadata-cache");

    // Store catalog, album, album_count, and token records
    await stub.putTokens({
      access_token: "tok-preserved-across-cache-invalidation",
      refresh_token: "ref-preserved",
      expires_in: 3600,
      obtained_at: nowSeconds(),
    });

    await stub.setCachedValue("catalog_id", TEST_IDS.catalogId, 300);
    await stub.setCachedValue("catalog", { id: TEST_IDS.catalogId }, 300);
    await stub.setCachedValue("albums", [{ id: TEST_IDS.albumId }], 300);
    await stub.setCachedValue("albums:project", [{ id: TEST_IDS.projectAlbumId }], 300);
    await stub.setCachedValue(`album:${TEST_IDS.albumId}`, { name: "Busan" }, 300);
    await stub.setCachedValue(`album_count:${TEST_IDS.albumId}`, 42, 300);

    // Expired entry (ttlSeconds = 0) returns null and is pruned from SQLite on read
    await stub.setCachedValue("ephemeral:expired", { stale: true }, 0);
    expect(await stub.getCachedValue("ephemeral:expired")).toBeNull();
    const expiredStillPresent = await runInDurableObject(
      stub,
      (_instance, state) =>
        state.storage.sql
          .exec<{ key: string }>(
            "SELECT key FROM metadata_cache WHERE key = 'ephemeral:expired'",
          )
          .toArray().length,
    );
    expect(expiredStillPresent).toBe(0);

    // Verify reads before invalidation
    expect(await stub.getCachedValue("catalog_id")).toBe(TEST_IDS.catalogId);
    expect(await stub.getCachedValue("albums")).toEqual([{ id: TEST_IDS.albumId }]);
    expect(await stub.getCachedValue(`album:${TEST_IDS.albumId}`)).toEqual({
      name: "Busan",
    });
    expect(await stub.getCachedValue(`album_count:${TEST_IDS.albumId}`)).toBe(42);

    // invalidateAlbumCaches deletes album/count entries while retaining catalog_id / catalog
    await stub.invalidateAlbumCaches();
    expect(await stub.getCachedValue("albums")).toBeNull();
    expect(await stub.getCachedValue("albums:project")).toBeNull();
    expect(await stub.getCachedValue(`album:${TEST_IDS.albumId}`)).toBeNull();
    expect(
      await stub.getCachedValue(`album_count:${TEST_IDS.albumId}`),
    ).toBeNull();
    expect(await stub.getCachedValue("catalog_id")).toBe(TEST_IDS.catalogId);
    expect(await stub.getCachedValue("catalog")).toEqual({
      id: TEST_IDS.catalogId,
    });

    // invalidateCatalog clears all metadata_cache rows while leaving tokens intact
    await stub.invalidateCatalog();
    expect(await stub.getCachedValue("catalog_id")).toBeNull();
    expect(await stub.getCachedValue("catalog")).toBeNull();
    expect(await stub.getAccessToken()).toBe(
      "tok-preserved-across-cache-invalidation",
    );
  });

  it("resets single-flight lock after failed refresh and parses HTTP-date Retry-After headers", async () => {
    const stub = getFreshVaultStub("lock-reset-and-http-date");
    const now = nowSeconds();

    await stub.putTokens({
      access_token: "expiring-tok",
      refresh_token: "rt-1",
      expires_in: 10,
      obtained_at: now - 100,
    });

    const futureDate = new Date(Date.now() + 25_000).toUTCString();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => {
        await delay(20);
        return new Response("Overloaded", {
          status: 503,
          headers: { "Retry-After": futureDate },
        });
      });

    // Two concurrent session checks share the single 503 failure
    const [c1, c2] = await Promise.all([
      stub.checkOrRefreshSession(),
      stub.checkOrRefreshSession(),
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(c1.status).toBe("temporarily_unavailable");
    expect(c2.status).toBe("temporarily_unavailable");
    if (c1.status === "temporarily_unavailable") {
      expect(c1.retryAfter).toBeGreaterThanOrEqual(20);
      expect(c1.retryAfter).toBeLessThanOrEqual(30);
    }

    // Subsequent call starts a fresh refresh (lock was properly cleared in finally)
    fetchSpy.mockImplementation(async () =>
      jsonResponse(
        mockImsTokenResponse({
          access_token: "after-lock-reset",
          refresh_token: "rt-2",
          expires_in: 86400,
        }),
      ),
    );
    expect(await stub.getAccessToken()).toBe("after-lock-reset");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("does not let a stale in-flight refresh overwrite newer tokens written via putTokens", async () => {
    const stub = getFreshVaultStub("put-during-refresh");
    const now = nowSeconds();

    await stub.putTokens({
      access_token: "old-expiring",
      refresh_token: "old-rt",
      expires_in: 10,
      obtained_at: now - 100,
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await delay(30);
      return jsonResponse({ error: "invalid_grant" }, 400);
    });

    const refreshCall = stub.getAccessToken();
    await delay(10);

    // User completes interactive re-auth while old refresh is still awaiting Adobe
    await stub.putTokens({
      access_token: "brand-new-oauth-token",
      refresh_token: "brand-new-oauth-rt",
      expires_in: 86400,
      obtained_at: now,
    });

    expect(await refreshCall).toBe("brand-new-oauth-token");

    const row = await readStoredTokenRow(stub);
    expect(row?.access_token).toBe("brand-new-oauth-token");
    expect(row?.refresh_token).toBe("brand-new-oauth-rt");
    expect(row?.reauth_required).toBe(0);
  });

  it("tracks upload_sessions ranges, rejects overlaps/total mismatches/replays, and prunes expired sessions", async () => {
    const stub = getFreshVaultStub("upload-sessions");
    const future = nowSeconds() + 600;
    const assetId = TEST_IDS.assetId1;

    // First call creates session with assetCreated=false
    expect(
      await stub.beginUploadPart({ assetId, totalBytes: 200, start: 0, end: 99, expiresAt: future }),
    ).toEqual({ ok: true, assetCreated: false });

    // Marking asset created + releasing failed attempt allows safe idempotent retry of part 0
    await stub.markUploadAssetCreated(assetId);
    await stub.releaseUploadPart({ assetId, totalBytes: 200, start: 0, end: 99, expiresAt: future });
    expect(
      await stub.beginUploadPart({ assetId, totalBytes: 200, start: 0, end: 99, expiresAt: future }),
    ).toEqual({ ok: true, assetCreated: true });

    // Changed total_bytes is rejected
    expect(
      await stub.beginUploadPart({ assetId, totalBytes: 250, start: 100, end: 249, expiresAt: future }),
    ).toEqual({ ok: false, reason: "total_bytes_mismatch", expectedTotalBytes: 200 });

    // Out-of-order final range does NOT complete the upload when [0, 99] is missing
    expect(
      await stub.recordUploadRange({ assetId, totalBytes: 200, start: 100, end: 199, expiresAt: future }),
    ).toEqual({ ok: true, complete: false });

    // Overlapping range is rejected
    expect(
      await stub.beginUploadPart({ assetId, totalBytes: 200, start: 50, end: 120, expiresAt: future }),
    ).toEqual({ ok: false, reason: "overlapping_range" });

    // Missing first range completes contiguous [0, 200)
    expect(
      await stub.recordUploadRange({ assetId, totalBytes: 200, start: 0, end: 99, expiresAt: future }),
    ).toEqual({ ok: true, complete: true });

    // Post-completion replay is rejected
    expect(
      await stub.beginUploadPart({ assetId, totalBytes: 200, start: 0, end: 99, expiresAt: future }),
    ).toEqual({ ok: false, reason: "already_completed" });

    // Expired sessions are pruned lazily on next operation
    const expiredAsset = TEST_IDS.assetId2;
    await stub.beginUploadPart({
      assetId: expiredAsset,
      totalBytes: 50,
      start: 0,
      end: 49,
      expiresAt: nowSeconds() - 10,
    });
    expect(
      await stub.beginUploadPart({
        assetId: expiredAsset,
        totalBytes: 100,
        start: 0,
        end: 99,
        expiresAt: future,
      }),
    ).toEqual({ ok: true, assetCreated: false });
  });

  it("reserves in-flight upload ranges atomically and releases them on failure", async () => {
    const stub = getFreshVaultStub("upload-inflight-reservation");
    const future = nowSeconds() + 600;
    const assetId = TEST_IDS.assetId1;

    expect(
      await stub.beginUploadPart({ assetId, totalBytes: 200, start: 0, end: 99, expiresAt: future }),
    ).toEqual({ ok: true, assetCreated: false });

    // Concurrent overlapping range while part 0 is still in flight is rejected immediately
    expect(
      await stub.beginUploadPart({ assetId, totalBytes: 200, start: 50, end: 149, expiresAt: future }),
    ).toEqual({ ok: false, reason: "overlapping_range" });

    // Non-overlapping parallel range is allowed concurrently
    expect(
      await stub.beginUploadPart({ assetId, totalBytes: 200, start: 100, end: 199, expiresAt: future }),
    ).toEqual({ ok: true, assetCreated: false });

    // Releasing failed part 0 allows a clean retry
    await stub.releaseUploadPart({ assetId, totalBytes: 200, start: 0, end: 99, expiresAt: future });
    expect(
      await stub.beginUploadPart({ assetId, totalBytes: 200, start: 0, end: 99, expiresAt: future }),
    ).toEqual({ ok: true, assetCreated: false });
  });

  it("sends redirect: manual on Adobe IMS refresh and rejects 3xx responses", async () => {
    const stub = getFreshVaultStub("refresh-redirect-manual");
    const now = nowSeconds();
    await stub.putTokens({
      access_token: "expiring-tok",
      refresh_token: "rt-1",
      expires_in: 10,
      obtained_at: now - 100,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: "https://evil.example/steal" },
      }),
    );

    let caught: unknown;
    try {
      await stub.getAccessToken();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/unexpected redirect/i);
    expect(fetchSpy).toHaveBeenCalledWith(
      ADOBE_TOKEN_URL,
      expect.objectContaining({ redirect: "manual" }),
    );
  });
});
