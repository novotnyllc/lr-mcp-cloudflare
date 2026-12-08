import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { sha256Hex, verifyToken } from "../src/crypto/hmac.ts";
import {
  assertExportId,
  assertHexId,
  assertLightroomUrl,
  LightroomClient,
  parseLrJson,
  resolveLrHref,
  type ProgressUpdate,
} from "../src/lightroom/client.ts";
import {
  AdobeReauthRequiredError,
  LIGHTROOM_API_ORIGIN,
  LrApiError,
  type CursorPayload,
  type Env,
  type ImportPhotoInput,
} from "../src/types.ts";
import {
  lrJsonResponse,
  mockAdobeAccount,
  mockAdobeAlbum,
  mockAdobeAsset,
  mockAdobeCatalog,
  mockAdobeErrorResponse,
  mockAdobePage,
  mockDevelopXmp,
  TEST_IDS,
} from "./helpers/mock-adobe.ts";

const testEnv = env as unknown as Env;
const { accountId, catalogId, assetId1, assetId2, projectAlbumId, projectSetId } = TEST_IDS;
const catalogPath = `/v2/catalogs/${catalogId}`;
const albumPath = `${catalogPath}/albums/${projectAlbumId}`;
const assetPath = `${catalogPath}/assets/${assetId1}`;
const oldToken = "test-adobe-access-token";
const srcUrl = "https://photos.example.test/portrait.jpg";

function hexId(number: number): string {
  return number.toString(16).padStart(32, "0");
}

interface RequestCall {
  url: URL;
  method: string;
  headers: Headers;
  init: RequestInit | undefined;
}

type Handler = (request: RequestCall) => Response | Promise<Response>;

function transport(handler: Handler) {
  const requests: RequestCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = {
      url: new URL(input instanceof Request ? input.url : input),
      method: init?.method ?? (input instanceof Request ? input.method : "GET"),
      headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
      init,
    };
    requests.push(request);
    return handler(request);
  };
  return { fetchImpl, requests };
}

function fixture(handler: Handler, options: Partial<ConstructorParameters<typeof LightroomClient>[0]> = {}) {
  const cache = new Map<string, unknown>([["catalog:info", { id: catalogId }]]);
  const vault = {
    putTokens: vi.fn(async () => {}),
    getAccessToken: vi.fn(async (opts?: { forceRefreshStaleToken?: string }) =>
      opts?.forceRefreshStaleToken ? "refreshed-test-token" : oldToken),
    checkOrRefreshSession: vi.fn(async () => ({ status: "ok" as const })),
    markReauthRequired: vi.fn(async () => {}),
    async getCachedValue<T>(key: string): Promise<T | null> {
      return (cache.get(key) as T | undefined) ?? null;
    },
    async setCachedValue(key: string, value: unknown) {
      cache.set(key, value);
    },
    invalidateCatalog: vi.fn(async () => { cache.clear(); }),
    invalidateAlbumCaches: vi.fn(async () => {
      for (const key of cache.keys()) {
        if (key.startsWith("albums:") || key.startsWith("album:")) cache.delete(key);
      }
    }),
  };
  const { fetchImpl, requests } = transport(handler);
  const sleepImpl = vi.fn(async (_delay: number) => {});
  const client = new LightroomClient({
    env: testEnv,
    vault,
    accountId,
    fetchImpl,
    sleepImpl,
    ...options,
  });
  return { client, vault, cache, requests, sleepImpl };
}

function unexpected(request: RequestCall): never {
  throw new Error(`Unexpected fixture request ${request.method} ${request.url.pathname}${request.url.search}`);
}

function jsonBody(request: RequestCall): unknown {
  const body = request.init?.body;
  if (typeof body !== "string") throw new Error("Expected a JSON request body");
  return JSON.parse(body);
}

function accountResponse(remaining = 1_000_000): Response {
  return lrJsonResponse(mockAdobeAccount({
    entitlement: { status: "subscriber", storage: { limit: remaining + 100, used: 100 } },
  }));
}

function abortableFetch({ init }: RequestCall): Promise<Response> {
  return new Promise((_, reject) => {
    const signal = init?.signal;
    if (!signal) throw new Error("Expected a fetch signal");
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

describe("Lightroom transport", () => {
  it.each(["", "while(1){}\n", "  \twhile ( 1 ) { }\r\n", "\nwhile\n(\t1 )\t{\n}\t"])(
    "parses the Adobe JSON prefix variant %j",
    (prefix) => expect(parseLrJson(`${prefix}{"value":42}`)).toEqual({ value: 42 }),
  );

  it("validates identifiers and pins resolved URLs", () => {
    expect(assertHexId(catalogId.toUpperCase())).toBe(catalogId.toUpperCase());
    expect(assertExportId("_signing-Job.123")).toBe("_signing-Job.123");
    for (const id of ["", "xyz", "../assets/abc", catalogId + "/", catalogId.slice(1)]) {
      expect(() => assertHexId(id)).toThrow();
    }
    for (const id of ["", "..", "job..id", "x/y", "x?y", "x#y", "%2f"]) {
      expect(() => assertExportId(id)).toThrow();
    }
    for (const url of [
      "http://lr.adobe.io/v2/catalog",
      "https://lr.adobe.io.example.test/v2/catalog",
      "https://lr.adobe.io:444/v2/catalog",
      "https://user:pass@lr.adobe.io/v2/catalog",
      "https://lr.adobe.io/v2/../v1/catalog",
    ]) {
      expect(() => assertLightroomUrl(url)).toThrow();
    }
    expect(resolveLrHref(`${LIGHTROOM_API_ORIGIN}${assetPath}/`, "../assets?limit=1").href)
      .toBe(`${LIGHTROOM_API_ORIGIN}${catalogPath}/assets/assets?limit=1`);
    expect(resolveLrHref(`${LIGHTROOM_API_ORIGIN}/v2/`, "catalog").pathname).toBe("/v2/catalog");
    expect(assertLightroomUrl(new URL(`${LIGHTROOM_API_ORIGIN}/v2/catalog`)).pathname).toBe("/v2/catalog");
  });

  it("rejects invalid public inputs before fetching and never follows an off-origin Adobe link or redirect", async () => {
    const { client, requests } = fixture((request) => {
      if (request.url.pathname === "/v2/account") {
        return new Response(null, { status: 302, headers: { Location: "https://elsewhere.example.test/target" } });
      }
      return lrJsonResponse(mockAdobePage([], { nextHref: "https://elsewhere.example.test/assets" }));
    });
    await expect(client.getPhoto("../assets/abc")).rejects.toThrow();
    await expect(client.getAlbum("../albums/abc")).rejects.toThrow();
    await expect(client.getPhotosByIds([assetId1, "invalid"])).rejects.toThrow();
    await expect(client.probeReady("https://elsewhere.example.test/v2/asset")).rejects.toThrow();
    expect(requests).toHaveLength(0);
    await expect(client.listPhotos()).rejects.toThrow();
    await expect(client.getAccount()).rejects.toThrow();
    expect(requests.map(({ url }) => url.origin)).toEqual([LIGHTROOM_API_ORIGIN, LIGHTROOM_API_ORIGIN]);
    for (const request of requests) {
      expect(request.headers.get("Authorization")).toBe(`Bearer ${oldToken}`);
      expect(request.headers.get("X-API-Key")).toBe(testEnv.ADOBE_CLIENT_ID);
      expect(request.init?.redirect).toBe("manual");
    }
  });

  it("uses integer and HTTP-date Retry-After, caps delay at 10 seconds, and retries network failures", async () => {
    const retryAt = new Date(Date.now() + 60_000).toUTCString();
    const { client, requests, sleepImpl } = fixture(() => {
      if (requests.length === 1) throw new TypeError("temporary network failure");
      if (requests.length === 2) {
        return mockAdobeErrorResponse(429, { headers: { "Retry-After": "2" } });
      }
      if (requests.length === 3) {
        return mockAdobeErrorResponse(503, { headers: { "Retry-After": retryAt } });
      }
      return accountResponse();
    });
    await expect(client.getAccount()).resolves.toMatchObject({ id: accountId });
    expect(requests).toHaveLength(4);
    expect(sleepImpl.mock.calls.map(([delay]) => delay)).toEqual([expect.any(Number), 2_000, 10_000]);
    expect(sleepImpl.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(0);
  });

  it("binds a signal without changing the original client and rejects pre-aborted requests before fetching", async () => {
    const { client, requests, vault } = fixture(() => accountResponse());
    const reason = new DOMException("Stopped", "AbortError");
    const bound = client.withSignal(AbortSignal.abort(reason));

    expect(client.withSignal()).toBe(client);
    expect(bound).not.toBe(client);
    await expect(bound.getAccount()).rejects.toBe(reason);
    expect(vault.getAccessToken).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
    await expect(client.getAccount()).resolves.toMatchObject({ id: accountId });
  });

  it.each(["default", "per-call"] as const)("aborts an in-flight readiness fetch using the %s signal", async (source) => {
    const defaultController = new AbortController();
    const perCallController = new AbortController();
    const reason = new DOMException("Stopped", "AbortError");
    const { client } = fixture((request) => {
      const response = abortableFetch(request);
      (source === "default" ? defaultController : perCallController).abort(reason);
      return response;
    }, { signal: defaultController.signal });
    await expect(client.probeReady(`${assetPath}/renditions/fullsize`, perCallController.signal)).rejects.toBe(reason);
  });

  it.each(["network failure", "Retry-After"] as const)("clears the retry backoff timer on abort after %s", async (failure) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const controller = new AbortController();
      const { client, requests } = fixture(() => {
        if (failure === "network failure") throw new TypeError("Connection closed");
        return mockAdobeErrorResponse(503, { headers: { "Retry-After": "10" } });
      }, { signal: controller.signal, sleepImpl: undefined });
      const rejected = vi.fn();
      void client.getAccount().catch(rejected);

      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
      const reason = new DOMException("Stopped", "AbortError");
      controller.abort(reason);

      await vi.advanceTimersByTimeAsync(0);
      expect(rejected).toHaveBeenCalledExactlyOnceWith(reason);
      expect(vi.getTimerCount()).toBe(0);
      expect(requests).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("limits retry attempts and sanitizes Adobe error messages", async () => {
    const { client, requests, sleepImpl } = fixture(() => mockAdobeErrorResponse(502, {
      description: `upstream reflected Bearer ${oldToken} and ${testEnv.ADOBE_CLIENT_SECRET}`,
      headers: { "X-Private-Header": "private-response-header" },
    }));
    const error: unknown = await client.getAccount().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(LrApiError);
    expect(error).toMatchObject({ status: 502, retryable: true });
    for (const secret of [oldToken, testEnv.ADOBE_CLIENT_SECRET, "private-response-header"]) {
      expect((error as Error).message).not.toContain(secret);
    }
    expect(requests).toHaveLength(5);
    expect(sleepImpl).toHaveBeenCalledTimes(4);
  });

  it.each([0, 503])("does not retry a failing mutation (status=%d)", async (status) => {
    const { client, requests, sleepImpl } = fixture(() => {
      if (status === 0) throw new TypeError("Mutation connection closed");
      return mockAdobeErrorResponse(status);
    });
    await expect(client.deleteProjectAlbum(projectAlbumId)).rejects.toMatchObject({ status });
    expect(requests.map(({ method }) => method)).toEqual(["DELETE"]);
    expect(sleepImpl).not.toHaveBeenCalled();
  });

  it.each([true, false])("reactively refreshes exactly once; repeated 401 after refresh throws LrApiError (recovered=%s)", async (recovered) => {
    const { client, requests, vault } = fixture(() =>
      recovered && requests.length === 2 ? accountResponse() : mockAdobeErrorResponse(401));
    if (recovered) {
      await expect(client.getAccount()).resolves.toMatchObject({ id: accountId });
    } else {
      const err: unknown = await client.getAccount().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LrApiError);
      expect(err).not.toBeInstanceOf(AdobeReauthRequiredError);
      expect(err).toMatchObject({ status: 401, retryable: false });
    }
    expect(requests.map(({ headers }) => headers.get("Authorization")))
      .toEqual([`Bearer ${oldToken}`, "Bearer refreshed-test-token"]);
    expect(vault.getAccessToken).toHaveBeenCalledTimes(2);
    expect(vault.getAccessToken).toHaveBeenLastCalledWith({ forceRefreshStaleToken: oldToken });
  });

  it("propagates AdobeReauthRequiredError when vault fails terminally on refresh and refreshes on 403 error_code 4300", async () => {
    const terminal = fixture(() => mockAdobeErrorResponse(401));
    terminal.vault.getAccessToken.mockImplementation(async (opts) => {
      if (opts?.forceRefreshStaleToken) throw new AdobeReauthRequiredError();
      return oldToken;
    });
    await expect(terminal.client.getAccount()).rejects.toBeInstanceOf(AdobeReauthRequiredError);

    // Adobe 403 error_code: "4300" triggers reactive refresh (including on requestExport without misclassifying as unentitled)
    const exp = fixture((req) => {
      if (exp.requests.length === 1) {
        return new Response(JSON.stringify({ error_code: "4300", message: "Expired" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (req.method === "POST") return new Response(null, { status: 202 });
      return new Response(null, { status: 200 });
    }, { pollDelayMs: 1, maxPolls: 2 });
    await expect(exp.client.requestExport({ assetId: assetId1, kind: "fullsize" })).resolves.toMatchObject({
      status: "ready",
    });
    expect(exp.vault.getAccessToken).toHaveBeenCalledTimes(3);
    expect(exp.vault.getAccessToken).toHaveBeenNthCalledWith(2, { forceRefreshStaleToken: oldToken });
  });

  it("rediscovers stale catalog on Adobe wire format code=1000 + errors.catalog including in deleteProjectAlbum", async () => {
    const replacementId = hexId(1751);
    const { client, requests, vault } = fixture((request) => {
      if (request.url.pathname === albumPath && request.method === "DELETE") {
        return new Response(
          JSON.stringify({ code: 1000, description: "Invalid parameters", errors: { catalog: ["not found"] } }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      }
      if (request.url.pathname === "/v2/catalog") {
        return lrJsonResponse(mockAdobeCatalog({ id: replacementId }));
      }
      if (request.url.pathname === `/v2/catalogs/${replacementId}/albums/${projectAlbumId}` && request.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return unexpected(request);
    });
    await expect(client.deleteProjectAlbum(projectAlbumId, { childAlbums: true })).resolves.toEqual({
      albumId: projectAlbumId,
      deleted: true,
      alreadyAbsent: false,
      deletedChildAlbums: true,
    });
    expect(vault.invalidateCatalog).toHaveBeenCalledTimes(1);
    expect(requests.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual([
      `DELETE ${albumPath}`,
      "GET /v2/catalog",
      `DELETE /v2/catalogs/${replacementId}/albums/${projectAlbumId}`,
    ]);
  });

  it("replaces a stale catalog ID and invalidates its cached albums", async () => {
    const replacementId = hexId(1750);
    const { client, requests, vault, cache } = fixture((request) => {
      if (request.url.pathname === albumPath) {
        return mockAdobeErrorResponse(404, {
          subtype: "ResourceNotFoundError",
          errors: { catalog: { id: catalogId } },
        });
      }
      if (request.url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog({ id: replacementId }));
      if (request.url.pathname === `/v2/catalogs/${replacementId}/albums/${projectAlbumId}`) {
        return lrJsonResponse(mockAdobeAlbum({ id: projectAlbumId }));
      }
      return unexpected(request);
    });
    cache.set("albums:old", [projectAlbumId]);
    await expect(client.getAlbum(projectAlbumId)).resolves.toMatchObject({ id: projectAlbumId });
    expect(requests.map(({ url }) => url.pathname)).toEqual([
      albumPath, "/v2/catalog", `/v2/catalogs/${replacementId}/albums/${projectAlbumId}`,
    ]);
    expect(vault.invalidateCatalog).toHaveBeenCalledTimes(1);
    expect(cache.has("albums:old")).toBe(false);
  });

  it("leaves the catalog alone on ordinary album and asset 404 errors", async () => {
    const { client, vault, requests } = fixture((request) => mockAdobeErrorResponse(404, {
      subtype: "ResourceNotFoundError",
      errors: request.url.pathname === albumPath ? { album: "missing" } : { asset: "missing" },
    }));
    await expect(client.getAlbum(projectAlbumId)).rejects.toMatchObject({ status: 404 });
    await expect(client.getPhoto(assetId1)).rejects.toMatchObject({ status: 404 });
    expect(requests.map(({ url }) => url.pathname)).toEqual([albumPath, assetPath]);
    expect(vault.invalidateCatalog).not.toHaveBeenCalled();
  });

  it("connects to account and catalog and caches the catalog through real LrVault RPC", async () => {
    const stub = testEnv.LR_VAULT.get(testEnv.LR_VAULT.idFromName(`u4-health-${accountId}`));
    await stub.putTokens({
      access_token: "real-vault-test-token",
      refresh_token: "real-vault-refresh-token",
      expires_in: 3600,
      obtained_at: Math.floor(Date.now() / 1000),
    });
    const { requests, fetchImpl } = transport((request) => {
      expect(request.headers.get("Authorization")).toBe("Bearer real-vault-test-token");
      switch (request.url.pathname) {
        case "/v2/health": return lrJsonResponse({ status: "ok" });
        case "/v2/account": return accountResponse();
        case "/v2/catalog": return lrJsonResponse(mockAdobeCatalog());
        default: return unexpected(request);
      }
    });
    const options = { env: testEnv, vault: stub, accountId, fetchImpl };
    await expect(new LightroomClient(options).health()).resolves.toMatchObject({
      ok: true, account: { id: accountId }, catalog: { id: catalogId },
    });
    const anotherClient = new LightroomClient(options);
    expect(await anotherClient.getCatalog()).toMatchObject({ id: catalogId });
    expect(requests.filter(({ url }) => url.pathname === "/v2/catalog")).toHaveLength(1);
    await anotherClient.getCatalog({ forceRefresh: true });
    expect(requests.filter(({ url }) => url.pathname === "/v2/catalog")).toHaveLength(2);
  });
});

describe("Lightroom projects and albums", () => {
  it("paginates albums, caches the list, and limits per-album count requests", async () => {
    const albums = Array.from({ length: 200 }, (_, index) => mockAdobeAlbum({ id: hexId(index + 1) }));
    const { client, requests } = fixture((request) => {
      if (request.url.pathname === `${catalogPath}/albums`) {
        return request.url.searchParams.has("page")
          ? lrJsonResponse(mockAdobePage(albums.slice(100)))
          : lrJsonResponse(mockAdobePage(albums.slice(0, 100), { nextHref: "albums?page=2" }));
      }
      if (request.url.pathname.endsWith("/assets")) return lrJsonResponse(mockAdobePage([{ id: assetId1 }]));
      return unexpected(request);
    });
    expect((await client.listAlbums()).albums).toHaveLength(200);
    expect((await client.listAlbums()).albums).toHaveLength(200);
    expect(requests).toHaveLength(2);

    const result = await client.listAlbums({ includeCounts: true, maxSubrequests: 4 });
    const countRequests = requests.filter(({ url }) => url.pathname.endsWith("/assets"));
    expect(countRequests.length).toBeGreaterThan(0);
    expect(countRequests.length).toBeLessThanOrEqual(4);
    expect(result.albums).toHaveLength(200);
    expect(result.counts_incomplete).toBe(true);
    expect(result.uncounted_album_ids).toHaveLength(200 - countRequests.length);
    expect(result.albums.filter((album) => album.assetCount === 1)).toHaveLength(countRequests.length);
  });

  it("creates project sets and projects, updates metadata, and invalidates album caches", async () => {
    let updatedPayload: Record<string, unknown> | undefined;
    const { client, vault, requests } = fixture((request) => {
      expect(request.url.pathname).toMatch(new RegExp(`^${catalogPath}/albums/[a-f0-9]{32}$`));
      const id = request.url.pathname.split("/").at(-1);
      if (request.method === "GET") {
        return lrJsonResponse(mockAdobeAlbum({ id, subtype: "project", payload: updatedPayload }));
      }
      const body = jsonBody(request) as { subtype?: string; payload: Record<string, unknown> };
      if (request.method === "POST") {
        updatedPayload = body.payload;
        return new Response(null, { status: 204 });
      }
      return lrJsonResponse(mockAdobeAlbum({
        id, subtype: body.subtype ?? "project", payload: body.payload,
      }), 201);
    });
    const set = await client.createProjectSet("Projects");
    const album = await client.createProjectAlbum("Trip", { parentId: set.id });
    await expect(client.updateProjectAlbum(album.id, {
      name: "Updated Trip",
      parentId: projectSetId,
      coverAssetId: assetId2,
      remoteId: "published-project",
    })).resolves.toMatchObject({
      id: album.id, name: "Updated Trip", parentId: projectSetId, coverAssetId: assetId2,
    });
    expect(requests.map(({ method }) => method)).toEqual(["PUT", "PUT", "POST", "GET"]);
    expect(jsonBody(requests[0])).toMatchObject({ subtype: "project_set", payload: { name: "Projects" } });
    expect(jsonBody(requests[1])).toMatchObject({
      subtype: "project",
      serviceId: testEnv.ADOBE_CLIENT_ID,
      payload: {
        name: "Trip",
        parent: { id: set.id },
        userCreated: expect.any(String),
        userUpdated: expect.any(String),
      },
    });
    expect(jsonBody(requests[2])).toMatchObject({ payload: { name: "Updated Trip", parent: { id: projectSetId } } });
    expect(JSON.stringify(jsonBody(requests[2]))).toContain(assetId2);
    expect(JSON.stringify(jsonBody(requests[2]))).toContain("published-project");
    expect(vault.invalidateAlbumCaches).toHaveBeenCalledTimes(3);
  });

  it("records partial additions, per-asset failures, and all-duplicate chunks in batches of 50", async () => {
    const ids = Array.from({ length: 120 }, (_, index) => hexId(index + 1));
    const posted: Array<Array<{ id: string; payload: { order?: string; cover?: boolean } }>> = [];
    const { client, vault } = fixture((request) => {
      expect(request.url.pathname).toBe(`${albumPath}/assets`);
      expect(request.method).toBe("PUT");
      const { resources } = jsonBody(request) as { resources: (typeof posted)[number] };
      posted.push(resources);
      switch (posted.length) {
        case 1:
          return lrJsonResponse({
            resources: resources.slice(0, 48),
            errors: [
              { id: ids[48], status: 409, description: "Already in the album" },
              { id: ids[49], status: 404, description: "Missing asset" },
            ],
          }, 201);
        case 2:
          return mockAdobeErrorResponse(403, { code: 1002, description: "All assets are already in the album" });
        case 3:
          return mockAdobeErrorResponse(503);
        default: return unexpected(request);
      }
    });
    const result = await client.addAssetsToProjectAlbum(projectAlbumId, [
      { assetId: ids[0], order: "V--01", cover: true }, ...ids.slice(1),
    ]);
    expect(posted.map((batch) => batch.length)).toEqual([50, 50, 20]);
    expect(posted[0][0]).toMatchObject({ id: ids[0], payload: { order: "V--01", cover: true } });
    expect(result).toMatchObject({
      albumId: projectAlbumId,
      requestedCount: 120,
      addedIds: ids.slice(0, 48),
      duplicateIds: [ids[48], ...ids.slice(50, 100)],
      failed: expect.arrayContaining([
        expect.objectContaining({ assetId: ids[49], status: 404 }),
        ...ids.slice(100).map((id) => expect.objectContaining({ assetId: id, status: 503 })),
      ]),
      coverAssetId: ids[0],
    });
    expect(result.failed).toHaveLength(21);
    expect(vault.invalidateAlbumCaches).toHaveBeenCalled();
  });

  it("sets the album cover when the requested photo already belongs to the album", async () => {
    const { client, vault, requests } = fixture(request => {
      if (request.method === "PUT") return mockAdobeErrorResponse(403, { code: 1002 });
      expect(jsonBody(request)).toMatchObject({ payload: { cover: { id: assetId1 } } });
      return lrJsonResponse(mockAdobeAlbum({ id: projectAlbumId, payload: { cover: { id: assetId1 } } }));
    });
    expect(await client.addAssetsToProjectAlbum(projectAlbumId, [{ assetId: assetId1, cover: true }])).toMatchObject({
      coverAssetId: assetId1, addedIds: [], duplicateIds: [assetId1], failed: [],
    });
    expect(requests.map(request => request.method)).toEqual(["PUT", "POST"]);
    expect(vault.invalidateAlbumCaches).toHaveBeenCalled();
  });

  it("reports permission failures separately from duplicates", async () => {
    const { client, vault } = fixture(() => mockAdobeErrorResponse(403, {
      code: 1001, subtype: "AccessForbiddenError",
    }));
    const result = await client.addAssetsToProjectAlbum(projectAlbumId, [assetId1]);
    expect(result).toMatchObject({
      addedIds: [], duplicateIds: [], failed: [{ assetId: assetId1, status: 403 }],
    });
    expect(vault.invalidateAlbumCaches).not.toHaveBeenCalled();
  });

  it("deletes with child_albums and treats missing albums as idempotent", async () => {
    const { client, requests, vault } = fixture(() =>
      requests.length === 1 ? new Response(null, { status: 204 }) : mockAdobeErrorResponse(404));
    await expect(client.deleteProjectAlbum(projectAlbumId, { childAlbums: true })).resolves.toEqual({
      albumId: projectAlbumId, deleted: true, alreadyAbsent: false, deletedChildAlbums: true,
    });
    await expect(client.deleteProjectAlbum(projectAlbumId, { childAlbums: true })).resolves.toEqual({
      albumId: projectAlbumId, deleted: false, alreadyAbsent: true, deletedChildAlbums: false,
    });
    expect(requests.map(({ method, url }) => [method, url.pathname, url.search])).toEqual([
      ["DELETE", albumPath, "?child_albums=true"], ["DELETE", albumPath, "?child_albums=true"],
    ]);
    expect(vault.invalidateAlbumCaches).toHaveBeenCalledTimes(2);
  });
});

describe("Lightroom photo and preset reads", () => {
  it("reports each fetched asset page even when the first progress callback throws", async () => {
    const { client, requests } = fixture(({ url }) => lrJsonResponse(url.searchParams.has("page")
      ? mockAdobePage([mockAdobeAsset({ id: assetId2 })])
      : mockAdobePage([mockAdobeAsset()], { nextHref: "assets?page=2" })));
    const report = vi.fn((update: ProgressUpdate) => {
      if (update.progress === 1) throw new Error("Progress sink closed");
    });
    const pageCounts: number[] = [];
    const result = await client.listAssets({ onProgress: update => {
      pageCounts.push(requests.length);
      report(update);
    } });

    expect(result.items.map(({ id }) => id)).toEqual([assetId1, assetId2]);
    expect(pageCounts).toEqual([1, 2]);
    expect(report.mock.calls.map(([update]) => update.progress)).toEqual([1, 2]);
  });

  it("resumes within a page using the last examined ID, then advances at a page boundary", async () => {
    const ids = Array.from({ length: 8 }, (_, index) => hexId(index + 1));
    const photos = ids.map((id, index) => mockAdobeAsset({
      id,
      payload: {
        captureDate: `2024-05-${String(index + 1).padStart(2, "0")}T10:00:00`,
        xmp: { dc: { subject: { sea: index !== 0 && index !== 3 } } },
      },
    }));
    const { client, requests } = fixture((request) => lrJsonResponse(request.url.searchParams.has("page")
      ? mockAdobePage(photos.slice(6))
      : mockAdobePage(photos.slice(0, 6), { nextHref: "assets?page=2" })));
    const filter = { keyword: "sea", limit: 2 };
    const first = await client.listPhotos(filter);
    expect(first.items.map(({ id }) => id)).toEqual(ids.slice(1, 3));
    expect(first).toMatchObject({ totalReturned: 2, hasMore: true });
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(await verifyToken<CursorPayload>(
      testEnv.ADOBE_CLIENT_SECRET, "lr-mcp:cursor-v1", first.nextCursor!,
    )).toMatchObject({
      ok: true,
      payload: { resumeAfterAssetId: ids[2], direction: "asc", currentHref: requests[0].url.href },
    });

    const second = await client.listPhotos({ ...filter, cursor: first.nextCursor! });
    expect(second.items.map(({ id }) => id)).toEqual(ids.slice(4, 6));
    expect(requests[1].url.href).toBe(requests[0].url.href);
    expect(await verifyToken<CursorPayload>(
      testEnv.ADOBE_CLIENT_SECRET, "lr-mcp:cursor-v1", second.nextCursor!,
    )).toMatchObject({
      ok: true,
      payload: {
        currentHref: `${LIGHTROOM_API_ORIGIN}${catalogPath}/assets?page=2&subtype=image%3Bvideo&limit=500`,
        nextHref: null,
        resumeAfterAssetId: null,
      },
    });
    const third = await client.listPhotos({ ...filter, limit: 3 }, second.nextCursor!);
    expect(third.items.map(({ id }) => id)).toEqual(ids.slice(6));
    expect(third).toMatchObject({ hasMore: false, nextCursor: null });
    expect(requests[2].url.searchParams.get("page")).toBe("2");
  });

  it("throws 409 stale-cursor error when the signed resumeAfterAssetId anchor disappears", async () => {
    const next = hexId(211);
    const { client, requests } = fixture((request) => lrJsonResponse(request.url.searchParams.has("page")
      ? mockAdobePage([mockAdobeAsset({ id: next })])
      : mockAdobePage(requests.length === 1
        ? [mockAdobeAsset(), mockAdobeAsset({ id: assetId2 })]
        : [mockAdobeAsset({ id: assetId2 })], { nextHref: "assets?page=2" })));
    const first = await client.listPhotos({ limit: 1 });
    await expect(client.listPhotos({ limit: 5 }, first.nextCursor!)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/Pagination cursor is stale/i),
    });
  });

  it("preserves embed=asset, subtype, and limit alongside Adobe moving boundary params on album pagination", async () => {
    const p1 = mockAdobeAsset({ id: assetId1, subtype: "image", payload: { captureDate: "2024-06-12T10:00:00" } });
    const p2 = mockAdobeAsset({ id: assetId2, subtype: "image", payload: { captureDate: "2024-06-11T10:00:00" } });
    const { client, requests } = fixture((request) => {
      if (request.url.pathname === albumPath) {
        return lrJsonResponse(mockAdobeAlbum({ id: projectAlbumId, payload: { assetSortOrder: "captureDateDesc" } }));
      }
      // Simulate Adobe returning bare continuation link carrying ONLY captured_before
      if (requests.filter((r) => r.url.pathname === `${albumPath}/assets`).length === 1) {
        return lrJsonResponse(
          mockAdobePage([{ id: p1.id, asset: p1 }], {
            nextHref: `albums/${projectAlbumId}/assets?captured_before=2024-06-12T10:00:00`,
          }),
        );
      }
      // Page 2 MUST receive embed=asset, subtype=image, limit=500 AND captured_before
      expect(request.url.searchParams.get("captured_before")).toBe("2024-06-12T10:00:00");
      expect(request.url.searchParams.get("embed")).toBe("asset");
      expect(request.url.searchParams.get("subtype")).toBe("image");
      expect(request.url.searchParams.get("limit")).toBe("500");
      return lrJsonResponse(mockAdobePage([{ id: p2.id, asset: p2 }]));
    });
    const result = await client.listPhotos({ albumId: projectAlbumId, subtype: "image", limit: 10 });
    expect(result.items.map(({ id }) => id)).toEqual([assetId1, assetId2]);
  });

  it("honors explicit captureDateAsc sort even when capturedBefore is specified without capturedAfter", async () => {
    const jan1 = mockAdobeAsset({ id: assetId1, payload: { captureDate: "2024-01-01T10:00:00" } });
    const jan2 = mockAdobeAsset({ id: assetId2, payload: { captureDate: "2024-01-02T10:00:00" } });
    const jan5 = mockAdobeAsset({ id: hexId(5), payload: { captureDate: "2024-01-05T10:00:00" } });
    const { client, requests } = fixture(() => lrJsonResponse(mockAdobePage([jan2, jan1, jan5])));

    const result = await client.listPhotos({
      capturedBefore: "2024-01-03",
      sort: "captureDateAsc",
    });
    expect(requests[0].url.searchParams.has("captured_after")).toBe(true);
    expect(requests[0].url.searchParams.has("captured_before")).toBe(false);
    expect(result.items.map(({ id }) => id)).toEqual([assetId1, assetId2]);
  });

  it("rejects tampering and changed filters before fetching another page", async () => {
    const { client, requests } = fixture(() => lrJsonResponse(mockAdobePage([
      mockAdobeAsset(), mockAdobeAsset({ id: assetId2 }),
    ])));
    const first = await client.listPhotos({ limit: 1 });
    const token = first.nextCursor!;
    const split = token.lastIndexOf(".") + 1;
    const tampered = `${token.slice(0, split)}${token[split] === "A" ? "B" : "A"}${token.slice(split + 1)}`;
    await expect(client.listPhotos({}, tampered)).rejects.toThrow();
    await expect(client.listPhotos({ keyword: "changed" }, token)).rejects.toThrow();
    const otherAccount = fixture(() => { throw new Error("Unexpected fetch"); }, { accountId: "other" });
    await expect(otherAccount.client.listPhotos({}, token)).rejects.toThrow();
    expect(otherAccount.requests).toHaveLength(0);
    expect(requests).toHaveLength(1);
  });

  it("stops a signed continuation when Adobe replaces its catalog", async () => {
    const replacementId = hexId(702);
    let replaced = false;
    const { client, requests } = fixture(({ url }) => {
      if (url.pathname === "/v2/catalog") return lrJsonResponse(mockAdobeCatalog({ id: replacementId }));
      if (replaced) return mockAdobeErrorResponse(404, {
        subtype: "ResourceNotFoundError", errors: { catalog: ["missing"] },
      });
      return lrJsonResponse(mockAdobePage([mockAdobeAsset(), mockAdobeAsset({ id: assetId2 })]));
    });
    const first = await client.listPhotos({ limit: 1 });
    replaced = true;
    await expect(client.listPhotos({}, first.nextCursor!)).rejects.toThrow(/catalog changed/i);
    expect(requests.map(({ url }) => url.pathname)).toEqual([
      catalogPath + "/assets", catalogPath + "/assets", "/v2/catalog",
    ]);
  });

  it("retries an interrupted page body before exposing any partial results", async () => {
    const { client, requests } = fixture(() => requests.length === 1
      ? new Response(new ReadableStream({
        start(controller) { controller.error(new TypeError("Connection closed during body read")); },
      }))
      : lrJsonResponse(mockAdobePage([mockAdobeAsset()])));
    expect((await client.listPhotos()).items.map(item => item.id)).toEqual([assetId1]);
    expect(requests).toHaveLength(2);
    expect(requests[1].url.href).toBe(requests[0].url.href);
  });

  it("charges transient retries to the scan budget and resumes the first unread page", async () => {
    const { client, requests } = fixture(({ url }) => {
      const page = Number(url.searchParams.get("page") ?? 1);
      if (requests.length === 1) return new Response(null, { status: 503 });
      return lrJsonResponse(mockAdobePage([mockAdobeAsset({ id: hexId(page), subtype: page === 40 ? "video" : "image" })],
        page < 40 ? { nextHref: `assets?page=${page + 1}` } : {}));
    });
    const criteria = { subtype: "video" as const };
    const first = await client.listPhotos(criteria);
    expect(first).toMatchObject({ items: [], pagesScanned: 39, truncatedByBudget: true });
    expect(requests).toHaveLength(40);
    const rest = await client.listPhotos(criteria, first.nextCursor!);
    expect(rest.items.map(item => item.id)).toEqual([hexId(40)]);
    expect(rest.nextCursor).toBeNull();
  });

  it("finishes a dated reverse scan before resuming into the undated range", async () => {
    const dated = mockAdobeAsset({ id: assetId1 });
    const undated = mockAdobeAsset({ id: assetId2, payload: { captureDate: "0000-00-00T00:00:00" } });
    const { client, requests } = fixture(({ url }) => lrJsonResponse(mockAdobePage(
      url.searchParams.has("captured_before") ? [dated] : [undated, dated],
    )));
    const criteria = { capturedBefore: "2024-06-30", includeUndated: true };
    const first = await client.listPhotos({ ...criteria, limit: 1 });
    expect(first.items.map(item => item.id)).toEqual([assetId1]);
    expect(requests[0].url.searchParams.get("captured_before")).toBe("2024-06-30T23:59:59");
    const rest = await client.listPhotos(criteria, first.nextCursor!);
    expect(requests[1].url.searchParams.get("captured_after")).toBe("-0001-12-31T23:59:59");
    expect(rest.items.map(item => item.id)).toEqual([assetId2]);
    expect(rest.hasMore).toBe(false);
  });

  it("uses reverse, undated, and custom album scan parameters", async () => {
    const { client, requests } = fixture((request) => request.url.pathname === albumPath
      ? lrJsonResponse(mockAdobeAlbum({ id: projectAlbumId, payload: { assetSortOrder: "customAsc" } }))
      : lrJsonResponse(mockAdobePage([])));
    await client.listPhotos({ capturedBefore: "2024-06-30T23:59:59" });
    expect(requests[0].url.searchParams.get("captured_before")).toBe("2024-06-30T23:59:59");
    expect(requests[0].url.searchParams.has("captured_after")).toBe(false);
    await client.listPhotos({ includeUndated: true });
    expect(requests[1].url.searchParams.get("captured_after")).toBe("-0001-12-31T23:59:59");
    await client.listPhotos({ albumId: projectAlbumId, sort: "customAsc" });
    const albumScan = requests.at(-1)!.url;
    expect(albumScan.pathname).toBe(`${albumPath}/assets`);
    expect(albumScan.searchParams.get("embed")).toBe("asset");
    expect(albumScan.searchParams.get("order_after")).toBe("-");
  });

  it.each(["asc", "desc"] as const)(
    "follows Adobe's date links in %s order",
    async (direction) => {
      const ascending = direction === "asc";
      const newest = mockAdobeAsset({ id: assetId2, payload: { captureDate: "2024-06-12T14:00:00" } });
      const oldest = mockAdobeAsset({ id: assetId1, payload: { captureDate: "2024-06-11T14:00:00" } });
      const { client, requests } = fixture(() => {
        if (requests.length === 1) {
          return lrJsonResponse(mockAdobePage([ascending ? oldest : newest], {
            nextHref: "assets?captured_before=2024-06-12T14:00:00",
            prevHref: "assets?captured_after=2024-06-11T14:00:00",
          }));
        }
        return lrJsonResponse(mockAdobePage([ascending ? newest : oldest]));
      });
      const result = await client.listPhotos(ascending
        ? { capturedAfter: "2024-06-10T00:00:00" }
        : { capturedBefore: "2024-06-13T00:00:00" });
      expect(result.items.map(({ id }) => id)).toEqual(ascending ? [assetId1, assetId2] : [assetId2, assetId1]);
      const key = ascending ? "captured_after" : "captured_before";
      expect(requests).toHaveLength(2);
      expect(requests[1].url.searchParams.get(key)).toMatch(/^2024-06-1[12]T14:00:00$/);
    },
  );

  it("truncates at 40 pages with a cursor to the next page", async () => {
    const { client, requests } = fixture((request) => {
      const page = Number(request.url.searchParams.get("page") ?? "1");
      return lrJsonResponse(page < 41
        ? mockAdobePage([mockAdobeAsset({ id: hexId(page) })], { nextHref: `assets?page=${page + 1}` })
        : mockAdobePage([mockAdobeAsset({ id: hexId(page), subtype: "video" })]));
    });
    const filter = { subtype: "video" as const, limit: 1 };
    const first = await client.listPhotos(filter);
    expect(first).toMatchObject({ items: [], hasMore: true, truncatedByBudget: true, pagesScanned: 40 });
    expect(requests).toHaveLength(40);
    expect(requests[0].url.searchParams.get("limit")).toBe("500");
    const resumed = await client.listPhotos(filter, first.nextCursor!);
    expect(resumed.items.map(({ id }) => id)).toEqual([hexId(41)]);
    expect(resumed.hasMore).toBe(false);
  });

  it("fetches normalized photo details and optional develop settings, including an absent packet", async () => {
    const xml = mockDevelopXmp({ includeCrop: true });
    const { client, requests } = fixture((request) => {
      if (request.url.pathname === `${assetPath}/xmp/develop`) return new Response(xml);
      if (request.url.pathname.endsWith("/xmp/develop")) return mockAdobeErrorResponse(404);
      return lrJsonResponse(mockAdobeAsset({ id: request.url.pathname.split("/").at(-1) }));
    });
    await expect(client.getPhoto(assetId1, "none")).resolves.toMatchObject({ id: assetId1, fnumber: 2.8 });
    expect(requests).toHaveLength(1);
    await expect(client.getPhoto(assetId1, "summary")).resolves.toMatchObject({
      id: assetId1, develop: { hasCrop: true, summary: expect.any(Object) },
    });
    await expect(client.getPhoto(assetId1, { xmpMode: "full" })).resolves.toMatchObject({
      id: assetId1, develop: { rawXml: xml, groups: expect.any(Object) },
    });
    await expect(client.getPhoto(assetId2, "summary")).resolves.toMatchObject({ id: assetId2, develop: null });
  });

  it("batches asset ID lookups at 100 and restores deduplicated caller order", async () => {
    const ids = Array.from({ length: 103 }, (_, index) => hexId(index + 1));
    const batches: string[][] = [];
    const { client } = fixture((request) => {
      expect(request.url.pathname).toBe(`${catalogPath}/assets`);
      const batch = request.url.searchParams.get("asset_ids")!.split(",");
      batches.push(batch);
      return lrJsonResponse(mockAdobePage(batch.slice().reverse().map((id) => mockAdobeAsset({ id }))));
    });
    const result = await client.getPhotosByIds([ids[0], ...ids]);
    expect(batches).toEqual([ids.slice(0, 100), ids.slice(100)]);
    expect(result.map(({ id }) => id)).toEqual(ids);
  });

  it("paginates and filters normalized presets and profiles", async () => {
    const preset = (id: string, subtype: string, name: string, group: string, favorite: boolean) =>
      mockAdobeAsset({ id, subtype, payload: { name, group, favorite } });
    const { client, requests } = fixture((request) => lrJsonResponse(request.url.searchParams.has("page")
      ? mockAdobePage([preset(hexId(102), "profile", "Cool Night", "Travel", true)])
      : mockAdobePage([
        preset(hexId(100), "preset", "Warm Night", "Travel", false),
        preset(hexId(101), "preset", "Warm Day", "Travel", true),
      ], { nextHref: "assets?page=2" })));
    const result = await client.listPresets({ subtype: "all", group: "Travel", name: "Night", favorite: true });
    expect(requests[0].url.searchParams.get("subtype")).toBe("preset;profile");
    expect(result).toEqual([expect.objectContaining({
      id: hexId(102), subtype: "profile", name: "Cool Night", group: "Travel", favorite: true,
    })]);
  });

  it("filters nonfavorites locally because Adobe only accepts favorite=true", async () => {
    const { client, requests } = fixture(() => lrJsonResponse(mockAdobePage([
      { id: assetId1, subtype: "preset", favorite: true }, { id: assetId2, subtype: "preset", favorite: false },
    ])));
    const result = await client.listPresets({ subtype: "preset", favorite: false });
    expect(requests[0].url.searchParams.has("favorite")).toBe(false);
    expect(result.map(item => item.id)).toEqual([assetId2]);
  });

  it("returns the rendition bytes and media type, and aborts oversized streams under maxBytes", async () => {
    const { client, requests } = fixture(() => new Response(Uint8Array.of(255, 216, 255), {
      headers: { "Content-Type": "image/jpeg" },
    }));
    const result = await client.getRenditionBytes(assetId1, "640");
    expect(result.contentType).toBe("image/jpeg");
    expect(Array.from(result.bytes)).toEqual([255, 216, 255]);
    expect(requests[0].url.pathname).toBe(`${assetPath}/renditions/640`);

    const cancel = vi.fn();
    const oversized = fixture(() => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(64));
          controller.enqueue(new Uint8Array(64));
        },
        cancel,
      }),
      { status: 200, headers: { "Content-Type": "image/jpeg" } },
    ));
    await expect(oversized.client.getRenditionBytes(assetId1, "2048", 50)).rejects.toMatchObject({
      status: 413,
      subtype: "ResponseTooLarge",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe("Lightroom export readiness and generation", () => {
  it.each([
    [200, "ready"], [202, "pending"], [404, "pending"], [403, "unentitled"],
  ] as const)("probes readiness with GET and cancels the body on %d", async (status, expected) => {
    const cancel = vi.fn();
    const { client, requests } = fixture(() => new Response(new ReadableStream({ cancel }), { status }));
    await expect(client.probeReady(`${assetPath}/renditions/fullsize`)).resolves.toBe(expected);
    expect(requests.map(({ method }) => method)).toEqual(["GET"]);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each(["2560", "fullsize"] as const)("triggers and polls the on-demand %s rendition", async (kind) => {
    const targetPath = `${assetPath}/renditions/${kind}`;
    const { client, requests } = fixture((request) => {
      if (request.method === "POST") return new Response(null, { status: 202 });
      const probe = requests.filter(({ method }) => method === "GET").length;
      return new Response(null, { status: probe < 2 ? 404 : 200 });
    }, { pollDelayMs: 1, maxPolls: 3 });
    await expect(client.requestExport({ assetId: assetId1, kind })).resolves.toMatchObject({
      status: "ready", assetId: assetId1, kind, targetPath, catalogId,
    });
    expect(requests.map(({ method, url }) => [method, url.pathname])).toEqual([
      ["POST", `${assetPath}/renditions`],
      ["GET", targetPath],
      ["GET", targetPath],
    ]);
    expect(requests[0].headers.get("X-Generate-Renditions")).toBe(kind);
  });

  it.each(["default", "per-call"] as const)("clears the export poll sleep and timeout using the %s signal", async (source) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const defaultController = new AbortController();
      const perCallController = new AbortController();
      const { client, requests } = fixture(() => new Response(null, { status: 202 }), {
        signal: defaultController.signal,
        pollDelayMs: 10_000,
        sleepImpl: undefined,
      });
      const rejected = vi.fn();
      void client.requestExport(assetId1, "fullsize", { signal: perCallController.signal }).catch(rejected);

      await vi.advanceTimersByTimeAsync(0);
      expect(requests.map(({ method }) => method)).toEqual(["POST", "GET"]);
      expect(vi.getTimerCount()).toBe(2);
      const reason = new DOMException("Stopped", "AbortError");
      (source === "default" ? defaultController : perCallController).abort(reason);

      await vi.advanceTimersByTimeAsync(0);
      expect(rejected).toHaveBeenCalledExactlyOnceWith(reason);
      expect(vi.getTimerCount()).toBe(0);
      expect(requests.map(({ method }) => method)).toEqual(["POST", "GET"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the pending export at the internal deadline and clears the outstanding poll sleep", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { client, requests } = fixture(() => new Response(null, { status: 202 }), {
        pollDelayMs: 6_000,
        sleepImpl: undefined,
      });
      const result = client.requestExport(assetId1, "fullsize");

      await vi.advanceTimersByTimeAsync(6_000);
      expect(requests.map(({ method }) => method)).toEqual(["POST", "GET", "GET"]);
      expect(vi.getTimerCount()).toBe(2);

      await vi.advanceTimersByTimeAsync(4_000);
      await expect(result).resolves.toMatchObject({ status: "pending", targetPath: `${assetPath}/renditions/fullsize` });
      expect(vi.getTimerCount()).toBe(0);
      expect(requests.map(({ method }) => method)).toEqual(["POST", "GET", "GET"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports export polling and readiness even when a reporter rejects", async () => {
    const { client, requests } = fixture(() => new Response(null, { status: requests.length < 3 ? 202 : 200 }), {
      maxPolls: 3,
    });
    const onProgress = vi.fn(async (update: ProgressUpdate) => {
      if (update.progress === 1) throw new Error("Progress sink closed");
      // A stalled delivery must not delay the next probe or the result.
      await new Promise<void>(() => {});
    });

    await expect(client.requestExport(assetId1, "fullsize", { onProgress })).resolves.toMatchObject({ status: "ready" });
    const updates = onProgress.mock.calls.map(([update]) => update);
    expect(updates).toEqual([
      { progress: 1, total: 4, message: expect.any(String) },
      { progress: 2, total: 4, message: expect.any(String) },
      { progress: 4, total: 4, message: expect.stringMatching(/ready/i) },
    ]);
    // Verify strictly increasing progress values (MCP progress contract).
    for (let i = 1; i < updates.length; i++) {
      expect(updates[i].progress).toBeGreaterThan(updates[i - 1].progress);
    }
  });

  it("rejects pollExport immediately on caller abort even while probeReady is blocked on vault RPC", async () => {
    const controller = new AbortController();
    let getAccessCalls = 0;
    const blockingVault = {
      async getAccessToken() {
        getAccessCalls += 1;
        if (getAccessCalls >= 2) {
          // Hang during readiness probe's vault token lookup.
          return await new Promise<string>(() => {});
        }
        return "tok-1";
      },
      async getCachedValue() { return { id: catalogId }; },
      async setCachedValue() {},
      async invalidateCache() {},
    } as unknown as ConstructorParameters<typeof LightroomClient>[0]["vault"];

    const client = new LightroomClient({
      env: testEnv,
      vault: blockingVault,
      accountId: TEST_IDS.accountId,
      maxPolls: 3,
      pollDelayMs: 5,
      fetchImpl: async () => new Response(null, { status: 202 }),
      signal: controller.signal,
    });

    const pending = client.requestExport(assetId1, "fullsize");
    await new Promise((r) => setTimeout(r, 15));
    controller.abort(new DOMException("caller gone", "AbortError"));
    await expect(pending).rejects.toThrow(/caller gone|abort/i);
  });

  it("starts C2PA export with the requested settings and resolves the Location", async () => {
    const exportId = "job_1.abc";
    const targetPath = `${assetPath}/exports/${exportId}`;
    const { client, requests } = fixture((request) => request.method === "POST"
      ? lrJsonResponse({ id: exportId }, 202, { Location: targetPath })
      : new Response(null, { status: 202 }), { pollDelayMs: 1, maxPolls: 2 });
    await expect(client.requestExport({
      assetId: assetId1, kind: "c2pa_export", longSide: 4096, gainMap: true,
      c2paSettings: { includeActions: true, includeAuthor: true, authorName: "Alice" },
    })).resolves.toMatchObject({ status: "pending", targetPath, catalogId });
    expect(jsonBody(requests[0])).toMatchObject({
      output_settings: { long_side: "4096", mime_type: "image/jpeg", gain_map: true },
      c2pa_settings: { include: ["edit_list", "producer"], storage_method: "embed" },
    });
    expect(requests.map(({ method, url }) => [method, url.pathname])).toEqual([
      ["POST", `${assetPath}/exports`], ["GET", targetPath], ["GET", targetPath],
    ]);
  });

  it.each([[403, "unentitled"], [415, "unsupported"]] as const)(
    "reports export response %d without polling",
    async (status, expected) => {
      const { client, requests } = fixture(() => mockAdobeErrorResponse(status));
      await expect(client.requestExport({ assetId: assetId1, kind: "fullsize" })).resolves.toMatchObject({
        status: expected, assetId: assetId1,
      });
      expect(requests.map(({ method }) => method)).toEqual(["POST"]);
    },
  );

  it("returns pending with targetPath when initial readiness probe hits transient 503 after 202", async () => {
    const targetPath = `${assetPath}/renditions/fullsize`;
    const { client } = fixture((request) =>
      request.method === "POST"
        ? new Response(null, { status: 202 })
        : mockAdobeErrorResponse(503),
    { pollDelayMs: 1, maxPolls: 2 });
    await expect(client.requestExport({ assetId: assetId1, kind: "fullsize" })).resolves.toMatchObject({
      status: "pending",
      targetPath,
      catalogId,
    });
  });
});

describe("Lightroom develop XMP", () => {
  it("reads and writes a complete packet with the UTF-8 byte length", async () => {
    const xml = mockDevelopXmp().replace("Custom", "あかり");
    const { client, requests } = fixture((request) => request.method === "PUT"
      ? new Response(null, { status: 204 })
      : new Response(xml));
    await expect(client.getDevelopXmp(assetId1)).resolves.toBe(xml);
    await client.setDevelopXmp(assetId1, { xmpXml: `  ${xml}  ` });
    expect(requests.map(({ method, url }) => [method, url.pathname])).toEqual([
      ["GET", `${assetPath}/xmp/develop`], ["PUT", `${assetPath}/xmp/develop`],
    ]);
    expect(requests[1].headers.get("Content-Type")).toBe("application/rdf+xml");
    expect(requests[1].headers.get("Content-Length")).toBe(String(new TextEncoder().encode(xml).byteLength));
    expect(await new Response(requests[1].init?.body).text()).toBe(xml);
  });

  it("preserves target crop on copy and removes source-specific masks, retouch, and upright settings", async () => {
    const source = mockDevelopXmp({
      includeCrop: true, includeMasks: true, includeRetouch: true, includeUpright: true,
    });
    const target = mockDevelopXmp({ includeCrop: true, exposure: "-0.50" }).replace('CropAngle="1.5"', 'CropAngle="3.0"');
    const { client, requests } = fixture((request) => {
      if (request.method === "PUT") return new Response(null, { status: 204 });
      return new Response(request.url.pathname === `${assetPath}/xmp/develop` ? target : source);
    });
    await client.setDevelopXmp(assetId1, { copyFromAssetId: assetId2 });
    expect(requests.map(({ method, url }) => [method, url.pathname])).toEqual([
      ["GET", `${catalogPath}/assets/${assetId2}/xmp/develop`],
      ["GET", `${assetPath}/xmp/develop`], ["PUT", `${assetPath}/xmp/develop`],
    ]);
    const body = await new Response(requests[2].init?.body).text();
    expect(body).toContain('CropAngle="3.0"');
    expect(body).toContain('Exposure2012="+0.65"');
    expect(body).not.toMatch(/Perspective|Upright|RetouchAreas|MaskGroupBasedCorrections/);
  });

  it("rejects fragments, conflicting modes, and a missing source before any write", async () => {
    const { client, requests } = fixture(() => mockAdobeErrorResponse(404));
    await expect(client.setDevelopXmp(assetId1, { xmpXml: "<crs:Exposure2012/>" })).rejects.toThrow();
    await expect(client.setDevelopXmp(assetId1, {
      xmpXml: mockDevelopXmp(), copyFromAssetId: assetId2,
    })).rejects.toThrow();
    expect(requests).toHaveLength(0);
    await expect(client.setDevelopXmp(assetId1, { copyFromAssetId: assetId2 }))
      .rejects.toThrow(/no develop xmp/i);
    expect(requests.map(({ method }) => method)).toEqual(["GET"]);
  });

  it("distinguishes errors.asset 404 from absent develop XMP and enforces 4 MiB streaming read cap", async () => {
    const missingAsset = fixture(() => new Response(
      JSON.stringify({ code: 1000, errors: { asset: ["not found"] } }),
      { status: 404, headers: { "Content-Type": "application/json" } },
    ));
    await expect(missingAsset.client.getDevelopXmp(assetId1)).rejects.toMatchObject({ status: 404 });

    const cancel = vi.fn();
    const hugeXmp = fixture(() => new Response(
      new ReadableStream({ cancel }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/rdf+xml",
          "Content-Length": String(5 * 1024 * 1024),
        },
      },
    ));
    await expect(hugeXmp.client.getDevelopXmp(assetId1)).rejects.toMatchObject({
      status: 413,
      subtype: "ResponseTooLarge",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

const importInput: ImportPhotoInput = { mode: "source_url", sourceUrl: srcUrl, filename: "portrait.jpg" };

function mediaResponse(body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>, contentType = "image/jpeg"): Response {
  return new Response(body, { headers: { "Content-Type": contentType } });
}

describe("Lightroom remote photo import", () => {
  it("aborts a direct source fetch with the client signal before creating an asset", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Stopped", "AbortError");
    const { client, requests } = fixture((request) => {
      if (request.url.pathname === "/v2/account") return accountResponse();
      const response = abortableFetch(request);
      controller.abort(reason);
      return response;
    });

    await expect(client.withSignal(controller.signal).importFromSourceUrl(importInput, testEnv.PUBLIC_ORIGIN))
      .rejects.toBe(reason);
    expect(requests.map(({ url }) => url.href)).toEqual([`${LIGHTROOM_API_ORIGIN}/v2/account`, srcUrl]);
  });

  it("checks quota before contacting the source or creating a record", async () => {
    const { client, requests } = fixture((request) => request.url.pathname === "/v2/account"
      ? accountResponse(0)
      : unexpected(request));
    await expect(client.importFromSourceUrl(importInput, testEnv.PUBLIC_ORIGIN)).resolves.toMatchObject({
      status: "rejected",
    });
    expect(requests.map(({ url }) => url.pathname)).toEqual(["/v2/account"]);
  });

  it.each([
    "http://photos.example.test/redirect.jpg",
    "https://lr.example.test/recurse",
    "https://127.0.0.1/local.jpg",
    "https://[::1]/local.jpg",
    "https://lr.adobe.io/v2/catalog",
    "https://ims-na1.adobelogin.com/ims/token/v3",
    "https://user:pass@photos.example.test/private.jpg",
  ])("rejects an unsafe redirect before requesting %s", async (location) => {
    const { client, requests } = fixture((request) => {
      if (request.url.pathname === "/v2/account") return accountResponse();
      expect(request.url.href).toBe(srcUrl);
      expect(request.init?.redirect).toBe("manual");
      expect(request.headers.has("Authorization")).toBe(false);
      expect(request.headers.has("X-API-Key")).toBe(false);
      return new Response(null, { status: 302, headers: { Location: location } });
    });
    await expect(client.importFromSourceUrl(importInput, testEnv.PUBLIC_ORIGIN)).resolves.toMatchObject({
      status: "rejected",
    });
    expect(requests.map(({ url }) => url.hostname)).toEqual(["lr.adobe.io", "photos.example.test"]);
    expect(requests.every(({ method }) => method === "GET")).toBe(true);
  });

  it("rejects initial nonpublic and self-referential hosts before fetching source bytes", async () => {
    const { client, requests } = fixture((request) => request.url.pathname === "/v2/account"
      ? accountResponse()
      : unexpected(request));
    for (const sourceUrl of [
      "https://localhost/portrait.jpg",
      "https://10.0.0.1/portrait.jpg",
      "https://172.16.0.1/portrait.jpg",
      "https://192.168.0.1/portrait.jpg",
      "https://169.254.0.1/portrait.jpg",
      "https://lr.example.test/portrait.jpg",
    ]) {
      await expect(client.importFromSourceUrl({ ...importInput, sourceUrl }, testEnv.PUBLIC_ORIGIN))
        .resolves.toMatchObject({ status: "rejected" });
    }
    expect(requests.every(({ url }) => url.pathname === "/v2/account")).toBe(true);
  });

  it("stops following redirects after three hops", async () => {
    let hops = 0;
    const { client, requests } = fixture((request) => request.url.pathname === "/v2/account"
      ? accountResponse()
      : new Response(null, { status: 302, headers: { Location: `/hop-${++hops}.jpg` } }));
    await expect(client.importFromSourceUrl(importInput, testEnv.PUBLIC_ORIGIN)).resolves.toMatchObject({
      status: "rejected",
    });
    expect(hops).toBe(4);
    expect(requests.slice(1).map(({ url }) => url.pathname)).toEqual([
      "/portrait.jpg", "/hop-1.jpg", "/hop-2.jpg", "/hop-3.jpg",
    ]);
    expect(requests.slice(1).every(({ init }) => init?.redirect === "manual")).toBe(true);
  });

  it.each(["text/html", "application/json", "application/octet-stream", "image/svg+xml"])(
    "rejects %s for a filename with no known media extension (and rejects image/svg+xml for any filename)",
    async (contentType) => {
      const { client, requests } = fixture((request) => request.url.pathname === "/v2/account"
        ? accountResponse()
        : mediaResponse(Uint8Array.of(1, 2, 3), contentType));
      const filename = contentType === "image/svg+xml" ? "vector.svg" : "payload.txt";
      await expect(client.importFromSourceUrl(
        { ...importInput, filename }, testEnv.PUBLIC_ORIGIN,
      )).resolves.toMatchObject({ status: "rejected" });
      expect(requests).toHaveLength(2);
    },
  );

  it("clamps source_url maxBytes to the 32 MiB isolate cap and directs callers to upload_session", async () => {
    const cancel = vi.fn();
    const over32MiB = 32 * 1024 * 1024 + 1;
    const source = new Response(new ReadableStream({ cancel }), {
      headers: { "Content-Type": "image/jpeg", "Content-Length": String(over32MiB) },
    });
    const { client } = fixture((request) =>
      request.url.pathname === "/v2/account" ? accountResponse(500 * 1024 * 1024) : source,
    );
    const res = await client.importFromSourceUrl(
      { ...importInput, maxBytes: 100 * 1024 * 1024 },
      testEnv.PUBLIC_ORIGIN,
    );
    expect(res.status).toBe("rejected");
    expect(res.message).toMatch(/upload_session/i);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects a known length larger than the remaining quota before reading the body", async () => {
    const cancel = vi.fn();
    const source = new Response(new ReadableStream({ cancel }), {
      headers: { "Content-Type": "image/jpeg", "Content-Length": "10" },
    });
    const { client, requests } = fixture((request) => request.url.pathname === "/v2/account" ? accountResponse(3) : source);
    await expect(client.importFromSourceUrl(
      { ...importInput, maxBytes: 20 }, testEnv.PUBLIC_ORIGIN,
    )).resolves.toMatchObject({ status: "rejected" });
    expect(requests).toHaveLength(2);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels a chunked stream that crosses the effective byte cap", async () => {
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2));
        controller.enqueue(Uint8Array.of(3, 4));
      },
      cancel,
    });
    const { client, requests } = fixture((request) => request.url.pathname === "/v2/account"
      ? accountResponse(3) : mediaResponse(source));
    await expect(client.importFromSourceUrl(
      { ...importInput, maxBytes: 20 }, testEnv.PUBLIC_ORIGIN,
    )).resolves.toMatchObject({ status: "rejected" });
    expect(requests).toHaveLength(2);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("uses the computed SHA-256 for duplicate detection before creating any asset", async () => {
    const bytes = Uint8Array.of(42, 43, 44, 45);
    const sha256 = await sha256Hex(bytes);
    const { client, requests } = fixture((request) => {
      if (request.url.pathname === "/v2/account") return accountResponse();
      if (request.url.href === srcUrl) return mediaResponse(bytes);
      expect(request.url.pathname).toBe(`${catalogPath}/assets`);
      expect(request.url.searchParams.get("sha256")).toBe(sha256);
      return lrJsonResponse(mockAdobePage([mockAdobeAsset({
        payload: { importSource: { sha256 } },
      })]));
    });
    await expect(client.importFromSourceUrl(importInput, testEnv.PUBLIC_ORIGIN)).resolves.toMatchObject({
      status: "duplicate", existingAssetId: assetId1, sha256,
    });
    expect(requests.map(({ method }) => method)).toEqual(["GET", "GET", "GET"]);
  });

  it("handles a 412 metadata race as duplicate and skips the upload", async () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const sha256 = await sha256Hex(bytes);
    let lookups = 0;
    const { client, requests } = fixture((request) => {
      if (request.url.pathname === "/v2/account") return accountResponse();
      if (request.url.href === srcUrl) return mediaResponse(bytes);
      if (request.url.pathname === `${catalogPath}/assets` && request.url.searchParams.get("sha256") === sha256) {
        return lrJsonResponse(mockAdobePage(++lookups === 1 ? [] : [
          mockAdobeAsset({ id: assetId2, payload: { importSource: { sha256 } } }),
        ]));
      }
      expect(request.method).toBe("PUT");
      expect(request.url.pathname).toMatch(new RegExp(`^${catalogPath}/assets/[0-9a-f]{32}$`));
      return mockAdobeErrorResponse(412);
    });
    await expect(client.importFromSourceUrl(importInput, testEnv.PUBLIC_ORIGIN)).resolves.toMatchObject({
      status: "duplicate", existingAssetId: assetId2, sha256,
    });
    expect(lookups).toBe(2);
    expect(requests.filter(({ method }) => method === "PUT")).toHaveLength(1);
    expect(requests.some(({ url }) => url.pathname.endsWith("/master"))).toBe(false);
  });

  it("rejects a supplied digest mismatch before duplicate lookup or any asset write", async () => {
    const bytes = Uint8Array.of(9, 8, 7);
    const sha256 = await sha256Hex(bytes);
    const { client, requests } = fixture((request) => {
      if (request.url.pathname === "/v2/account") return accountResponse();
      if (request.url.href === srcUrl) return mediaResponse(bytes);
      return unexpected(request);
    });
    await expect(client.importFromSourceUrl(
      { ...importInput, sha256: "0".repeat(64) }, testEnv.PUBLIC_ORIGIN,
    )).resolves.toMatchObject({ status: "rejected", sha256 });
    expect(requests).toHaveLength(2);
  });

  it("reports the asset and confirmed byte count after a partial master upload", async () => {
    const bytes = Uint8Array.of(1, 2, 3, 4, 5);
    const { client, requests } = fixture(({ url, method, headers }) => {
      if (url.pathname === "/v2/account") return accountResponse();
      if (url.href === srcUrl) return mediaResponse(bytes);
      if (method === "GET") return lrJsonResponse(mockAdobePage([]));
      if (headers.get("Content-Range") === "bytes 2-3/5") return mockAdobeErrorResponse(503);
      return new Response(null, { status: 201 });
    }, { chunkThreshold: 2, chunkSize: 2 });
    const result = await client.importFromSourceUrl(importInput, testEnv.PUBLIC_ORIGIN);
    expect(result).toMatchObject({ status: "rejected", bytesUploaded: 2, assetId: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(requests.filter(call => call.url.pathname.endsWith("/master"))).toHaveLength(2);
  });

  it.each([true, false])(
    "creates verified metadata, uploads the exact bytes, and adds the asset to an album (chunked=%s)",
    async (chunked) => {
      const bytes = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
      const expectedSha = await sha256Hex(bytes);
      let createdId: string | undefined;
      const ranges: Array<string | null> = [];
      const uploaded: number[] = [];
      const { client, requests } = fixture(async (request) => {
        if (request.url.pathname === "/v2/account") return accountResponse();
        if (request.url.href === srcUrl) {
          return new Response(null, { status: 301, headers: { Location: "/media/portrait.arw" } });
        }
        if (request.url.href === "https://photos.example.test/media/portrait.arw") {
          expect(request.headers.has("Authorization")).toBe(false);
          expect(request.headers.has("X-API-Key")).toBe(false);
          return mediaResponse(bytes, "application/octet-stream");
        }
        if (request.url.pathname === `${catalogPath}/assets`) {
          expect(request.url.searchParams.get("sha256")).toBe(expectedSha);
          return lrJsonResponse(mockAdobePage([]));
        }
        if (request.url.pathname === `${albumPath}/assets`) {
          expect(jsonBody(request)).toMatchObject({ resources: [{ id: createdId }] });
          return lrJsonResponse({ resources: [{ id: createdId }] }, 201);
        }
        expect(request.method).toBe("PUT");
        if (request.url.pathname.endsWith("/master")) {
          expect(request.url.pathname).toBe(`${catalogPath}/assets/${createdId}/master`);
          ranges.push(request.headers.get("Content-Range"));
          const chunk = new Uint8Array(await new Response(request.init?.body).arrayBuffer());
          uploaded.push(...chunk);
          if (request.headers.has("Content-Length")) {
            expect(Number(request.headers.get("Content-Length"))).toBe(chunk.byteLength);
          }
          return new Response(null, { status: 201 });
        }
        expect(request.url.pathname).toMatch(new RegExp(`^${catalogPath}/assets/[0-9a-f]{32}$`));
        createdId = request.url.pathname.split("/").at(-1);
        expect(jsonBody(request)).toMatchObject({
          subtype: "image",
          payload: { importSource: { fileName: "portrait.arw", sha256: expectedSha } },
        });
        return new Response(null, { status: 201 });
      }, { chunkThreshold: chunked ? 4 : bytes.length, chunkSize: 3 });
      await expect(client.importFromSourceUrl({
        ...importInput, filename: "portrait.arw", albumId: projectAlbumId, maxBytes: bytes.length,
      }, testEnv.PUBLIC_ORIGIN)).resolves.toMatchObject({
        status: "imported", assetId: expect.stringMatching(/^[a-f0-9]{32}$/), sha256: expectedSha,
        bytesUploaded: bytes.length,
      });
      expect(ranges).toEqual(chunked ? ["bytes 0-2/8", "bytes 3-5/8", "bytes 6-7/8"] : [null]);
      expect(uploaded).toEqual(Array.from(bytes));
      expect(requests.slice(0, 4).map(({ method }) => method)).toEqual(["GET", "GET", "GET", "GET"]);
      expect(requests.at(-1)?.url.pathname).toBe(`${albumPath}/assets`);
    },
  );

  it("detaches irreversible metadata creation and master upload from caller disconnect while honoring pre-commit abort", async () => {
    const controller = new AbortController();
    const bytes = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const expectedSha = await sha256Hex(bytes);
    let createdId: string | undefined;
    let masterPuts = 0;
    const { client } = fixture(async (request) => {
      if (request.url.pathname === "/v2/account") return accountResponse();
      if (request.url.href === srcUrl) return mediaResponse(bytes, "image/jpeg");
      if (request.url.pathname === `${catalogPath}/assets`) return lrJsonResponse(mockAdobePage([]));
      if (request.method === "PUT" && request.url.pathname.endsWith("/master")) {
        expect(request.init?.signal).toBeUndefined();
        masterPuts += 1;
        return new Response(null, { status: 201 });
      }
      if (request.method === "PUT") {
        // Simulate an abort-aware fetch: metadata PUT must NOT receive the caller signal.
        createdId = request.url.pathname.split("/").at(-1);
        controller.abort(new DOMException("client disconnected", "AbortError"));
        if (request.init?.signal?.aborted) {
          throw request.init.signal.reason;
        }
        return new Response(null, { status: 201 });
      }
      return new Response("unexpected", { status: 404 });
    }, { chunkThreshold: 3, chunkSize: 3 });

    const bound = client.withSignal(controller.signal);
    const result = await bound.importFromSourceUrl(
      { ...importInput, filename: "committed.jpg", maxBytes: bytes.length },
      testEnv.PUBLIC_ORIGIN,
    );
    expect(createdId).toMatch(/^[a-f0-9]{32}$/);
    expect(result).toMatchObject({
      status: "imported",
      assetId: createdId,
      sha256: expectedSha,
      bytesUploaded: bytes.length,
    });
    expect(masterPuts).toBe(2);
  });
});
