import {
  AdobeReauthRequiredError, LrApiError, LIGHTROOM_API_ORIGIN, LR_EXPORT_ID_REGEX, LR_HEX_ID_REGEX,
  type AccountInfo, type CatalogInfo, type AlbumInfo, type AssetSummary, type AssetDetail, type PresetInfo,
  type Env, type LrVaultRpc, type PaginatedResult, type ExportRequestInput, type ExportStatusResult,
  type ImportPhotoInput, type ImportPhotoResult, type ProjectAlbumCreateInput, type ProjectAlbumUpdateInput,
  type AddToAlbumResult, type DeleteAlbumResult, type CursorPayload,
} from "../types.ts";
import {
  accountInfo, catalogInfo, albumInfo, assetSummary, assetDetail, presetInfo, matchesPhotoFilter,
  normalizePhotoFilter, sortAlbumAssets, type ListPhotosFilterInput,
} from "./catalog.ts";
import { computeQueryHash, signCursor, verifyCursor, resolveCursorHref } from "./cursor.ts";
import {
  isAssetNotFoundBody,
  isExpiredToken403Body,
  isStaleCatalogNotFoundBody,
  normalizeMasterMediaType,
} from "./media-type.ts";
import { parseDevelopXmp, validateXmpPacket, stripGeometryForCopy } from "./xmp.ts";

const API_BASE = LIGHTROOM_API_ORIGIN + "/v2/";
const MIB = 1024 * 1024;
export const MAX_SOURCE_URL_IMPORT_BYTES = 32 * MIB;
export const MAX_DEVELOP_XMP_BYTES = 4 * MIB;
const TRANSIENT = new Set([429, 502, 503, 504]);
const FIXED_LISTING_PARAMS = ["embed", "subtype", "limit", "favorite"] as const;
export const MAX_LIST_PAGES = 40;

async function readBodyWithByteLimit(
  response: Response,
  maxBytes: number,
  label = "response",
): Promise<Uint8Array<ArrayBuffer>> {
  const encoding = (response.headers.get("Content-Encoding") ?? "identity").trim().toLowerCase();
  const declaredLength = response.headers.get("Content-Length");
  if (
    encoding === "identity" &&
    declaredLength !== null &&
    /^\d+$/.test(declaredLength.trim()) &&
    Number(declaredLength.trim()) > maxBytes
  ) {
    await response.body?.cancel().catch(() => {});
    throw new LrApiError(`Lightroom ${label} exceeded ${maxBytes} byte limit.`, {
      status: 413,
      subtype: "ResponseTooLarge",
      retryable: false,
    });
  }
  if (!response.body) {
    return new Uint8Array(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new LrApiError(`Lightroom ${label} exceeded ${maxBytes} byte limit.`, {
          status: 413,
          subtype: "ResponseTooLarge",
          retryable: false,
        });
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function assertHexId(id: string, label = "id"): string {
  if (typeof id !== "string" || !LR_HEX_ID_REGEX.test(id)) throw new Error(`Invalid ${label}: expected 32 hexadecimal digits`);
  return id;
}

export function assertExportId(id: string): string {
  if (typeof id !== "string" || !LR_EXPORT_ID_REGEX.test(id) || id === "." || id.includes("..")) {
    throw new Error("Invalid export ID");
  }
  return id;
}

export function assertLightroomUrl(input: string | URL): URL {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.origin !== LIGHTROOM_API_ORIGIN || url.username || url.password ||
      !url.pathname.startsWith("/v2/")) throw new Error("Invalid Lightroom API URL");
  return url;
}

export function resolveLrHref(base: string | undefined, href: string): URL;
export function resolveLrHref(href: string): URL;
export function resolveLrHref(base: string | undefined, href?: string): URL {
  return assertLightroomUrl(new URL(href ?? base!, href === undefined ? API_BASE : base || API_BASE));
}

export function parseLrJson<T = unknown>(text: string): T {
  try {
    return JSON.parse(text.replace(/^\s*while\s*\(\s*1\s*\)\s*\{\s*\}\s*/, ""));
  } catch {
    throw new Error("Invalid Lightroom JSON response");
  }
}

function jsonBody(value: unknown): RequestInit {
  return { headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) };
}

function retryDelay(header: string | null, attempt: number): number {
  const value = header?.trim();
  if (value) {
    const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    if (!Number.isNaN(ms)) return Math.min(10_000, Math.max(0, ms));
  }
  return Math.min(10_000, 500 * 2 ** attempt * (0.5 + Math.random()));
}

type RequestBudget = { remaining: number };
class BudgetExceededError extends Error {}
type RequestOptions = { allow?: number[]; budget?: RequestBudget; probe?: boolean; expectedCatalogId?: string };
type Raw = Record<string, unknown>;

export interface ProgressUpdate {
  progress: number;
  total?: number;
  message?: string;
}
export type ProgressReporter = (update: ProgressUpdate) => void | Promise<void>;
export type ListAssetsOptions = ListPhotosFilterInput & { onProgress?: ProgressReporter };

type ExportOptions = { onProgress?: ProgressReporter; signal?: AbortSignal };
type ClientExportInput = Omit<ExportRequestInput, "longSide"> & { longSide?: number | "2048" | "4096" | "fullsize" };

function reportProgress(reporter: ProgressReporter, update: ProgressUpdate): void {
  try {
    // A slow progress sink must not consume the export polling deadline.
    void reporter(update)?.catch(() => {});
  } catch {
    // Synchronous reporters can also fail.
  }
}

function mergeAbortSignals(...signals: Array<AbortSignal | undefined>): { signal?: AbortSignal; cleanup: () => void } {
  const sources = [...new Set(signals.filter((signal): signal is AbortSignal => !!signal))];
  const aborted = sources.find(signal => signal.aborted);
  if (aborted || sources.length < 2) return { signal: aborted ?? sources[0], cleanup: () => {} };

  const controller = new AbortController();
  const onAbort = (event: Event) => controller.abort((event.currentTarget as AbortSignal).reason);
  for (const source of sources) source.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const source of sources) source.removeEventListener("abort", onAbort);
    },
  };
}

export interface LightroomClientOptions {
  env: Pick<Env, "ADOBE_CLIENT_ID" | "ADOBE_CLIENT_SECRET">;
  vault: Pick<LrVaultRpc, "getAccessToken" | "checkOrRefreshSession" | "getCachedValue" | "setCachedValue" |
    "invalidateAlbumCaches" | "invalidateCatalog">;
  accountId: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  maxGetAttempts?: number;
  maxPolls?: number;
  pollDelayMs?: number;
  chunkThreshold?: number;
  chunkSize?: number;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${label}`);
  return value;
}

export class LightroomClient {
  private readonly defaultSignal?: AbortSignal;
  private readonly env: LightroomClientOptions["env"];
  private readonly vault: LightroomClientOptions["vault"];
  private readonly accountId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl?: (ms: number) => Promise<void>;
  private readonly maxGetAttempts: number;
  private readonly maxPolls: number;
  private readonly pollDelayMs: number;
  private readonly chunkThreshold: number;
  private readonly chunkSize: number;

  constructor(opts: LightroomClientOptions) {
    this.defaultSignal = opts.signal;
    this.env = opts.env;
    this.vault = opts.vault;
    this.accountId = opts.accountId;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.sleepImpl = opts.sleepImpl;
    this.maxGetAttempts = Math.min(5, positiveInteger(opts.maxGetAttempts ?? 5, "maxGetAttempts"));
    this.maxPolls = Math.min(10, positiveInteger(opts.maxPolls ?? 4, "maxPolls"));
    this.pollDelayMs = Math.min(10_000, Math.max(0, opts.pollDelayMs ?? 1000));
    this.chunkThreshold = Math.min(32 * MIB, positiveInteger(opts.chunkThreshold ?? 32 * MIB, "chunkThreshold"));
    this.chunkSize = Math.min(32 * MIB, positiveInteger(opts.chunkSize ?? 16 * MIB, "chunkSize"));
  }

  withSignal(signal?: AbortSignal): LightroomClient {
    if (!signal || signal === this.defaultSignal) return this;
    return new LightroomClient({
      env: this.env, vault: this.vault, accountId: this.accountId, signal,
      fetchImpl: this.fetchImpl, sleepImpl: this.sleepImpl, maxGetAttempts: this.maxGetAttempts,
      maxPolls: this.maxPolls, pollDelayMs: this.pollDelayMs,
      chunkThreshold: this.chunkThreshold, chunkSize: this.chunkSize,
    });
  }

  private withoutSignal(): LightroomClient {
    if (!this.defaultSignal) return this;
    return new LightroomClient({
      env: this.env, vault: this.vault, accountId: this.accountId,
      fetchImpl: this.fetchImpl, sleepImpl: this.sleepImpl, maxGetAttempts: this.maxGetAttempts,
      maxPolls: this.maxPolls, pollDelayMs: this.pollDelayMs,
      chunkThreshold: this.chunkThreshold, chunkSize: this.chunkSize,
    });
  }

  private async usingSignal<T>(signal: AbortSignal | undefined, run: (client: LightroomClient) => Promise<T>): Promise<T> {
    const merged = mergeAbortSignals(this.defaultSignal, signal);
    try {
      merged.signal?.throwIfAborted();
      return await run(this.withSignal(merged.signal));
    } finally {
      merged.cleanup();
    }
  }

  private async sleep(ms: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        onAbort = () => reject(signal!.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (this.sleepImpl) this.sleepImpl(ms).then(resolve, reject);
        else timer = setTimeout(resolve, ms);
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  private async send<T = never>(
    input: string | URL, init: RequestInit = {}, opts: RequestOptions = {}, read?: (response: Response) => Promise<T>,
  ) {
    return this.usingSignal(init.signal ?? undefined, client => client.sendWithSignal(input, init, opts, read));
  }

  private async sendWithSignal<T>(
    input: string | URL, init: RequestInit, opts: RequestOptions, read?: (response: Response) => Promise<T>,
  ) {
    const signal = this.defaultSignal;
    const url = assertLightroomUrl(new URL(input, API_BASE));
    const method = init.method ?? "GET";
    let token = await this.vault.getAccessToken();
    let refreshed = false;
    let rediscovered = false;
    let attempts = 0;
    for (;;) {
      signal?.throwIfAborted();
      if (opts.budget) {
        if (opts.budget.remaining <= 0) throw new BudgetExceededError("Album subrequest budget reached");
        opts.budget.remaining--;
      }
      const headers = new Headers(init.headers);
      headers.set("Authorization", "Bearer " + token);
      headers.set("X-API-Key", this.env.ADOBE_CLIENT_ID);
      const canRetry = method === "GET" && !opts.probe && ++attempts < this.maxGetAttempts;
      let response: Response;
      try {
        response = await this.fetchImpl(url.href, { ...init, method, headers, redirect: "manual", signal });
        // A dropped Adobe connection can arrive after headers, partway through a 500-asset page.
        if (response.ok) return { response, url, body: read ? await read(response) : undefined };
      } catch (err) {
        signal?.throwIfAborted();
        if (err instanceof LrApiError) throw err;
        if (canRetry) {
          await this.sleep(retryDelay(null, attempts - 1), signal);
          continue;
        }
        throw new LrApiError("Lightroom did not return a complete response", { status: 0, retryable: true });
      }
      if (response.status === 401) {
        await response.body?.cancel();
        if (refreshed) {
          throw new LrApiError("Lightroom rejected the refreshed Adobe access token (HTTP 401).", {
            status: 401,
            retryable: false,
          });
        }
        token = await this.vault.getAccessToken({ forceRefreshStaleToken: token });
        refreshed = true;
        continue;
      }
      if (response.status === 403) {
        const contentType = response.headers.get("Content-Type") ?? "";
        if (/json|text/i.test(contentType)) {
          let raw403 = "";
          let parsed403: unknown = null;
          try {
            const bytes = await readBodyWithByteLimit(response, 64 * 1024, "error body");
            raw403 = new TextDecoder("utf-8").decode(bytes);
            if (raw403.trim()) parsed403 = parseLrJson(raw403);
          } catch {
            signal?.throwIfAborted();
            parsed403 = null;
          }
          if (isExpiredToken403Body(parsed403)) {
            if (refreshed) {
              throw new LrApiError("Lightroom rejected the refreshed Adobe access token (HTTP 403).", {
                status: 403,
                retryable: false,
              });
            }
            token = await this.vault.getAccessToken({ forceRefreshStaleToken: token });
            refreshed = true;
            continue;
          }
          if (opts.allow?.includes(403)) {
            return { response: new Response(raw403, { status: 403, headers: response.headers }), url };
          }
          throw new LrApiError(`Lightroom ${method} returned HTTP 403`, { status: 403 });
        }
      }
      if (canRetry && TRANSIENT.has(response.status)) {
        const delay = retryDelay(response.headers.get("Retry-After"), attempts - 1);
        await response.body?.cancel();
        await this.sleep(delay, signal);
        continue;
      }
      const scoped = /^\/v2\/catalogs\/([a-fA-F0-9]{32})\//.exec(url.pathname);
      if (response.status === 404 && scoped && !opts.probe) {
        const raw404 = await response.text().catch(() => "");
        signal?.throwIfAborted();
        let body: { code?: number; subtype?: string; errors?: Raw } | null = null;
        if (raw404.trim()) {
          try { body = parseLrJson(raw404); } catch { /* Adobe also returns empty 404s. */ }
        }
        if (isStaleCatalogNotFoundBody(body)) {
          if (rediscovered) throw new LrApiError("Adobe could not find the refreshed catalog", { status: 404 });
          await this.vault.invalidateCatalog();
          const catalog = await this.getCatalog({ forceRefresh: true }, opts.budget);
          if (opts.expectedCatalogId && opts.expectedCatalogId !== catalog.id) {
            throw new Error("Lightroom catalog changed during pagination. Restart the photo search.");
          }
          url.pathname = url.pathname.replace(scoped[0], `/v2/catalogs/${catalog.id}/`);
          rediscovered = true;
          continue;
        }
        if (opts.allow?.includes(404)) {
          return { response: new Response(raw404, { status: 404, headers: response.headers }), url };
        }
      }
      if (opts.allow?.includes(response.status)) return { response, url };
      if (!response.bodyUsed) await response.body?.cancel();
      throw new LrApiError(`Lightroom ${method} returned HTTP ${response.status}`, { status: response.status });
    }
  }

  private async request(input: string | URL, init?: RequestInit, opts?: RequestOptions): Promise<Response> {
    return (await this.send(input, init, opts)).response;
  }

  private async getText(input: string | URL, opts?: RequestOptions) {
    const { body, url, response } = await this.send(input, {}, opts, res => res.text());
    return { text: body ?? "", url, status: response.status };
  }

  private async page(input: string | URL, budget?: RequestBudget, direction?: CursorPayload["direction"], expectedCatalogId?: string) {
    const { text, url: current } = await this.getText(input, { budget, expectedCatalogId });
    const data = parseLrJson<{ base?: string; resources: Raw[]; links?: Record<string, { href: string }> }>(text);
    if (!Array.isArray(data.resources)) throw new Error("Missing Lightroom page resources");
    const catalogId = current.pathname.split("/")[3];
    const link = (rel: string) => {
      const href = data.links?.[rel]?.href;
      if (href === undefined) return null;
      if (typeof href !== "string" || !href.trim() || href.trimStart().startsWith("//") ||
          /[\\\x00-\x1f\x7f]/.test(href)) throw new Error("Invalid page href");
      const base = new URL(data.base ?? current.href, current);
      const absolute = resolveLrHref(base.href, href);
      const resolved = resolveCursorHref(catalogId, absolute.href);
      // Adobe continuation links carry only the moving boundary parameter
      // (captured_before / captured_after / order_after / order_before); re-apply
      // fixed listing parameters when missing so subsequent pages keep full asset data.
      for (const param of FIXED_LISTING_PARAMS) {
        if (current.searchParams.has(param) && !resolved.searchParams.has(param)) {
          resolved.searchParams.set(param, current.searchParams.get(param)!);
        }
      }
      return resolved;
    };
    let next = link("next");
    // Adobe names the link toward newer capture dates "prev", and the one toward older dates "next".
    if (direction === "asc") {
      const prev = link("prev");
      if (prev?.searchParams.has("captured_after") || next?.searchParams.has("captured_before")) next = prev;
    }
    if (next?.href === current.href) throw new Error("Lightroom returned a circular page link");
    return { resources: data.resources, next, current };
  }

  async health() {
    const session = await this.vault.checkOrRefreshSession();
    if (session.status === "reauth_required") throw new AdobeReauthRequiredError();
    if (session.status !== "ok") throw new LrApiError("Adobe session temporarily unavailable", { status: 503 });
    const service = await this.request("/v2/health");
    await service.body?.cancel();
    const account = await this.getAccount();
    const catalog = await this.getCatalog({ forceRefresh: true });
    return { ok: true as const, account, catalog };
  }

  async getAccount(): Promise<AccountInfo> {
    return accountInfo(parseLrJson((await this.getText("/v2/account")).text));
  }

  async getCatalog(opts: { forceRefresh?: boolean } = {}, budget?: RequestBudget): Promise<CatalogInfo> {
    if (!opts.forceRefresh) {
      const cached = await this.vault.getCachedValue<CatalogInfo>("catalog:info");
      if (cached) {
        assertHexId(cached.id, "catalogId");
        return cached;
      }
    }
    const { text } = await this.getText("/v2/catalog", { budget });
    const catalog = catalogInfo(parseLrJson(text));
    assertHexId(catalog.id, "catalogId");
    await this.vault.setCachedValue("catalog:info", catalog, 3600);
    return catalog;
  }

  async listAlbums(opts: {
    includeCounts?: boolean;
    subtype?: string;
    parentId?: string;
    albumIds?: readonly string[];
    limit?: number;
    maxSubrequests?: number;
  } = {}): Promise<{
    albums: AlbumInfo[];
    countsIncomplete: boolean;
    uncountedAlbumIds: string[];
    counts_incomplete: boolean;
    uncounted_album_ids: string[];
  }> {
    const parentId = opts.parentId === undefined ? undefined : assertHexId(opts.parentId, "parentId");
    if (opts.limit !== undefined && (!Number.isSafeInteger(opts.limit) || opts.limit < 0)) {
      throw new Error("Album limit must be a non-negative integer.");
    }
    if (opts.maxSubrequests !== undefined &&
        (!Number.isSafeInteger(opts.maxSubrequests) || opts.maxSubrequests < 1)) {
      throw new Error("Album subrequest budget must be a positive integer.");
    }
    const budget = { remaining: Math.min(150, opts.maxSubrequests ?? (opts.includeCounts ? 40 : 150)) };
    let { id: catalogId } = await this.getCatalog({}, budget);
    const albumsUrl = (id: string) => new URL(`/v2/catalogs/${id}/albums`, LIGHTROOM_API_ORIGIN);
    let cacheKey = `albums:list:${catalogId}`;
    let allAlbums = await this.vault.getCachedValue<AlbumInfo[]>(cacheKey);
    let listIncomplete = false;
    if (allAlbums === null) {
      allAlbums = [];
      let next: URL | null = albumsUrl(catalogId);
      const seenPages = new Set<string>();
      const seenAlbums = new Set<string>();
      while (next !== null) {
        if (opts.includeCounts && budget.remaining <= 0) {
          listIncomplete = true;
          break;
        }
        try {
          if (seenPages.has(next.href)) throw new Error("Lightroom repeated an album page.");
          seenPages.add(next.href);
          const page = await this.page(next, budget);
          const effectiveCatalogId = page.current.pathname.split("/")[3];
          if (effectiveCatalogId !== catalogId) {
            const restart = seenPages.size > 1;
            catalogId = effectiveCatalogId;
            cacheKey = `albums:list:${catalogId}`;
            seenPages.clear();
            seenAlbums.clear();
            allAlbums.length = 0;
            // A continuation from the old catalog can start partway into the new one.
            if (restart) {
              next = albumsUrl(catalogId);
              continue;
            }
            seenPages.add(page.current.href);
          }
          for (const resource of page.resources) {
            const album = albumInfo(resource);
            if (!seenAlbums.has(album.id)) {
              allAlbums.push(album);
              seenAlbums.add(album.id);
            }
          }
          next = page.next;
        } catch (error) {
          if (!(error instanceof BudgetExceededError) || !opts.includeCounts) throw error;
          listIncomplete = true;
          break;
        }
      }
      if (!listIncomplete) await this.vault.setCachedValue(cacheKey, allAlbums, 60);
    }

    const subtypes = opts.subtype?.split(",").map((value) => value.trim());
    let albums: AlbumInfo[];
    if (opts.albumIds !== undefined) {
      const requestedIds = opts.albumIds.map((id) => assertHexId(id, "albumId"));
      const byId = new Map(allAlbums.map((album) => [album.id, album]));
      albums = requestedIds
        .map((id) => byId.get(id))
        .filter((album): album is AlbumInfo => album !== undefined)
        .filter((album) =>
          (!subtypes || (album.subtype !== null && subtypes.includes(album.subtype))) &&
          (parentId === undefined || album.parentId === parentId)
        )
        .slice(0, opts.limit);
    } else {
      albums = allAlbums.filter((album) =>
        (!subtypes || (album.subtype !== null && subtypes.includes(album.subtype))) &&
        (parentId === undefined || album.parentId === parentId)
      ).slice(0, opts.limit);
    }
    const uncountedAlbumIds: string[] = [];
    if (opts.includeCounts && albums.length > 0) {
      type CachedCount = { updated: string | null; count: number; exp: number };
      const countsKey = `albums:counts:${catalogId}`;
      const cached = await this.vault.getCachedValue<Record<string, CachedCount>>(countsKey);
      const now = Date.now();
      const counts = new Map(Object.entries(cached ?? {}).filter(([, value]) => value.exp > now));
      let countsChanged = false;
      for (const [index, album] of albums.entries()) {
        if (album.subtype === "collection_set" || album.subtype === "project_set" || album.assetCount != null) {
          continue;
        }
        const hit = counts.get(album.id);
        let count = hit?.updated === album.updated ? hit.count : null;
        if (count === null && budget.remaining > 0) {
          try {
            count = await this.countAlbumAssets(catalogId, album, budget);
          } catch (error) {
            if (!(error instanceof BudgetExceededError) && !(error instanceof LrApiError)) throw error;
          }
          if (count !== null) {
            counts.set(album.id, { updated: album.updated, count, exp: Date.now() + 600_000 });
            countsChanged = true;
          }
        }
        albums[index] = { ...album, assetCount: count };
        if (count === null) uncountedAlbumIds.push(album.id);
      }
      if (countsChanged) await this.vault.setCachedValue(countsKey, Object.fromEntries(counts), 600);
    }
    const countsIncomplete = listIncomplete || uncountedAlbumIds.length > 0;
    return {
      albums,
      countsIncomplete,
      uncountedAlbumIds,
      counts_incomplete: countsIncomplete,
      uncounted_album_ids: uncountedAlbumIds,
    };
  }

  private async countAlbumAssets(catalogId: string, album: AlbumInfo, budget: RequestBudget): Promise<number | null> {
    const albumId = assertHexId(album.id, "albumId");
    let next: URL | null = new URL(
      `/v2/catalogs/${catalogId}/albums/${albumId}/assets?limit=500`,
      LIGHTROOM_API_ORIGIN,
    );
    let count = 0;
    const seenPages = new Set<string>();
    while (next !== null) {
      if (budget.remaining <= 0 || seenPages.has(next.href)) return null;
      seenPages.add(next.href);
      const page = await this.page(next, budget);
      if (page.current.pathname.split("/")[3] !== catalogId) return null;
      count += page.resources.length;
      next = page.next;
    }
    return count;
  }

  async getAlbum(albumId: string): Promise<AlbumInfo> {
    assertHexId(albumId, "albumId");
    const { id: catalogId } = await this.getCatalog();
    const key = `albums:detail:${catalogId}:${albumId}`;
    const cached = await this.vault.getCachedValue<AlbumInfo>(key);
    if (cached) return cached;
    const { text, url } = await this.getText(`/v2/catalogs/${catalogId}/albums/${albumId}`);
    const album = albumInfo(parseLrJson(text), albumId);
    await this.vault.setCachedValue(`albums:detail:${url.pathname.split("/")[3]}:${albumId}`, album, 60);
    return album;
  }

  createProjectSet(
    name: string,
    opts?: string | Omit<ProjectAlbumCreateInput, "name" | "subtype">,
  ): Promise<AlbumInfo> {
    return this.createAlbum({
      ...(typeof opts === "string" ? { parentId: opts } : opts),
      name,
      subtype: "project_set",
    });
  }

  createProjectAlbum(
    name: string,
    opts?: string | Omit<ProjectAlbumCreateInput, "name" | "subtype">,
  ): Promise<AlbumInfo> {
    return this.createAlbum({
      ...(typeof opts === "string" ? { parentId: opts } : opts),
      name,
      subtype: "project",
    });
  }

  async createAlbum(input: ProjectAlbumCreateInput): Promise<AlbumInfo> {
    if (input.subtype !== "project" && input.subtype !== "project_set") {
      throw new Error("Album subtype must be a project or project_set.");
    }
    const parent = input.parentId === undefined ? undefined : { id: assertHexId(input.parentId, "parentId") };
    const albumId = crypto.randomUUID().replace(/-/g, "");
    const date = new Date().toISOString();
    const serviceId = input.serviceId ?? this.env.ADOBE_CLIENT_ID;
    const body = {
      subtype: input.subtype,
      serviceId,
      payload: {
        name: input.name,
        userCreated: date,
        userUpdated: date,
        parent,
        publishInfo: {
          serviceId,
          version: 3,
          created: date,
          updated: date,
          remoteId: input.remoteId,
          remoteLinks: input.remoteHref === undefined ? undefined : { view: { href: input.remoteHref } },
        },
      },
    };
    const { id: catalogId } = await this.getCatalog();
    const response = await this.request(`/v2/catalogs/${catalogId}/albums/${albumId}`, {
      method: "PUT",
      ...jsonBody(body),
    });
    await this.vault.invalidateAlbumCaches();
    const text = await response.text();
    return albumInfo(text.trim() ? parseLrJson(text) : { id: albumId, ...body }, albumId);
  }

  async updateProjectAlbum(input: ProjectAlbumUpdateInput): Promise<AlbumInfo>;
  async updateProjectAlbum(albumId: string, patch: Omit<ProjectAlbumUpdateInput, "albumId">): Promise<AlbumInfo>;
  async updateProjectAlbum(
    albumIdOrInput: string | ProjectAlbumUpdateInput,
    patch?: Omit<ProjectAlbumUpdateInput, "albumId">,
  ): Promise<AlbumInfo> {
    const input = typeof albumIdOrInput === "string" ? { ...patch, albumId: albumIdOrInput } : albumIdOrInput;
    const albumId = assertHexId(input.albumId, "albumId");
    const parent = input.parentId == null ? input.parentId : { id: assertHexId(input.parentId, "parentId") };
    const cover = input.coverAssetId == null ? input.coverAssetId :
      { id: assertHexId(input.coverAssetId, "coverAssetId") };
    const date = new Date().toISOString();
    const { serviceId, remoteId, remoteHref } = input;
    const updatePublishInfo = serviceId !== undefined || remoteId !== undefined || remoteHref !== undefined;
    const { id: catalogId } = await this.getCatalog();
    const response = await this.request(`/v2/catalogs/${catalogId}/albums/${albumId}`, {
      method: "POST",
      ...jsonBody({
        payload: {
          name: input.name,
          parent,
          cover,
          userUpdated: date,
          publishInfo: updatePublishInfo ? {
            updated: date,
            serviceId,
            remoteId,
            remoteLinks: remoteHref === undefined ? undefined : { view: { href: remoteHref } },
          } : undefined,
        },
      }),
    });
    await this.vault.invalidateAlbumCaches();
    const text = await response.text();
    return text.trim() ? albumInfo(parseLrJson(text), albumId) : await this.getAlbum(albumId);
  }

  async addAssetsToProjectAlbum(
    albumId: string,
    items: readonly (string | { assetId: string; order?: string; cover?: boolean })[],
  ): Promise<AddToAlbumResult> {
    assertHexId(albumId, "albumId");
    const resources = items.map((item) => typeof item === "string"
      ? { id: assertHexId(item, "assetId"), payload: { order: undefined, cover: undefined } }
      : {
        id: assertHexId(item.assetId, "assetId"),
        payload: { order: item.order, cover: item.cover },
      });
    const result: AddToAlbumResult = {
      albumId, requestedCount: items.length, addedIds: [], duplicateIds: [], failed: [],
    };
    if (resources.length === 0) return result;

    let changed = false;
    try {
      for (let offset = 0; offset < resources.length; offset += 50) {
        const chunk = resources.slice(offset, offset + 50);
        const { id: catalogId } = await this.getCatalog();
        let response: Response;
        try {
          response = await this.request(`/v2/catalogs/${catalogId}/albums/${albumId}/assets`, {
            method: "PUT",
            ...jsonBody({ resources: chunk }),
          }, { allow: [403] });
        } catch (error) {
          if (!(error instanceof LrApiError)) throw error;
          for (const { id } of chunk) {
            result.failed.push({ assetId: id, status: error.status, reason: error.message });
          }
          continue;
        }

        changed ||= response.ok;
        this.recordAlbumAddResults(result, chunk, response.status, await response.text());
      }
      // Adobe can reject an existing membership before applying its cover flag.
      const cover = resources.slice().reverse().find(resource => resource.payload.cover);
      if (cover && result.coverAssetId !== cover.id && result.duplicateIds.includes(cover.id)) {
        try {
          await this.updateProjectAlbum(albumId, { coverAssetId: cover.id });
          result.coverAssetId = cover.id;
        } catch (error) {
          if (!(error instanceof LrApiError)) throw error;
          result.failed.push({ assetId: cover.id, status: error.status, reason: "Lightroom could not set the album cover." });
        }
      }
    } finally {
      if (changed) await this.vault.invalidateAlbumCaches();
    }
    return result;
  }

  private recordAlbumAddResults(
    result: AddToAlbumResult,
    chunk: ReadonlyArray<{ id: string; payload: { cover?: boolean } }>,
    status: number,
    text: string,
  ): void {
    type ItemResult = {
      id?: string;
      http_status?: number;
      status?: number | string;
      code?: number;
      subtype?: string;
      description?: string;
      errors?: { asset?: unknown[] };
    };
    type BatchResult = Omit<ItemResult, "errors"> & {
      resources?: ItemResult[];
      errors?: ItemResult[] | ItemResult["errors"];
    };
    let data: BatchResult | null = null;
    let malformed = false;
    if (text.trim()) {
      try {
        data = parseLrJson<BatchResult>(text);
      } catch {
        malformed = true;
      }
    }
    const isDuplicate = (item: ItemResult): boolean =>
      item.code === 1002 || item.subtype === "ResourceExistsError" ||
      item.status === 409 || item.http_status === 409 || item.status === "duplicate" ||
      (Array.isArray(item.errors?.asset) && item.errors.asset.includes("already exists")) ||
      (typeof item.description === "string" && /already (?:exists|in the album)/i.test(item.description));

    const resources = Array.isArray(data?.resources) ? data.resources : null;
    const errors = Array.isArray(data?.errors) ? data.errors : [];
    const outcomes = new Map<string, ItemResult>();
    for (const item of resources ?? []) {
      if (typeof item?.id === "string") outcomes.set(item.id, item);
    }
    for (const item of errors) {
      if (typeof item?.id === "string") {
        outcomes.set(item.id, { ...item, http_status: item.http_status ??
          (typeof item.status === "number" ? item.status : 403) });
      }
    }
    const allDuplicates = status === 403 && data !== null && isDuplicate({
      ...data, errors: Array.isArray(data.errors) ? undefined : data.errors,
    });
    for (const { id, payload } of chunk) {
      const outcome = outcomes.get(id);
      if (outcome ? isDuplicate(outcome) : allDuplicates) {
        result.duplicateIds.push(id);
        continue;
      }
      const failedStatus = outcome?.http_status ?? (typeof outcome?.status === "number" ? outcome.status : null);
      if (malformed || status >= 400 || (failedStatus !== null && failedStatus >= 400) ||
          (resources !== null && !outcome)) {
        const code = failedStatus ?? (status >= 400 ? status : 502);
        result.failed.push({ assetId: id, status: code, reason: `Lightroom did not add this asset (HTTP ${code}).` });
        continue;
      }
      result.addedIds.push(id);
      if (payload.cover) result.coverAssetId = id;
    }
  }

  async deleteProjectAlbum(
    albumId: string,
    opts?: { childAlbums?: boolean } | boolean,
  ): Promise<DeleteAlbumResult> {
    assertHexId(albumId, "albumId");
    const childAlbums = typeof opts === "boolean" ? opts : Boolean(opts?.childAlbums);
    const { id: catalogId } = await this.getCatalog();
    const query = childAlbums ? "?child_albums=true" : "";
    const response = await this.request(`/v2/catalogs/${catalogId}/albums/${albumId}${query}`, {
      method: "DELETE",
    }, { allow: [404] });
    await response.body?.cancel();
    await this.vault.invalidateAlbumCaches();
    const deleted = response.status !== 404;
    return {
      albumId,
      deleted,
      alreadyAbsent: !deleted,
      deletedChildAlbums: deleted && childAlbums,
    };
  }

  listPhotos(options: ListAssetsOptions = {}, cursor?: string): Promise<PaginatedResult<AssetSummary>> {
    return this.listAssets(options, cursor);
  }

  async listAssets({ onProgress, ...filter }: ListAssetsOptions = {}, cursor?: string): Promise<PaginatedResult<AssetSummary>> {
    const { cursor: filterCursor, limit = 100, ...criteria } = normalizePhotoFilter(filter);
    positiveInteger(limit, "photo limit");
    if (criteria.albumId !== undefined) assertHexId(criteria.albumId, "albumId");
    if (criteria.sort === "customAsc" && !criteria.albumId) throw new Error("Custom order requires an album");
    const secret = this.env.ADOBE_CLIENT_SECRET;
    const context = { accountId: this.accountId, queryHash: await computeQueryHash(criteria) };
    const token = filterCursor ?? cursor;
    let resume: CursorPayload | undefined;
    if (token !== undefined) {
      const verified = await verifyCursor(secret, token, context);
      if (!verified.ok) throw new Error(`Invalid Lightroom cursor: ${verified.reason}`);
      resume = verified.payload;
    }
    const { id: catalogId } = await this.getCatalog();
    if (resume && resume.catalogId !== catalogId) throw new Error("Invalid Lightroom cursor: catalog mismatch");

    const inferredReverseScan = Boolean(!criteria.sort && criteria.capturedBefore && !criteria.capturedAfter);
    const sort = criteria.sort ?? ((!resume || criteria.includeUndated) && criteria.albumId && !inferredReverseScan
      ? (await this.getAlbum(criteria.albumId)).sortOrder : undefined);
    const requestedDirection =
      sort === "customAsc"
        ? "custom"
        : sort === "captureDateAsc"
          ? "asc"
          : inferredReverseScan || sort === "captureDateDesc"
            ? "desc"
            : "asc";
    let direction: CursorPayload["direction"] = resume?.direction ?? requestedDirection;
    const appendUndated = criteria.includeUndated && requestedDirection === "desc";
    let undatedOnly = appendUndated && direction === "asc";
    const initial = resolveCursorHref(catalogId, criteria.albumId ? `albums/${criteria.albumId}/assets` : "assets");
    initial.searchParams.set("limit", "500");
    initial.searchParams.set("subtype", criteria.subtype && criteria.subtype !== "all" ? criteria.subtype : "image;video");
    if (criteria.albumId) initial.searchParams.set("embed", "asset");
    if (direction === "custom") {
      initial.searchParams.set("order_after", "-");
    } else if (direction === "desc") {
      const before = criteria.capturedBefore ?? "9999-12-31T23:59:59";
      initial.searchParams.set("captured_before", /^\d{4}-\d\d-\d\d$/.test(before) ? before + "T23:59:59" : before);
    } else {
      const after = criteria.includeUndated ? "-0001-12-31T23:59:59" : criteria.capturedAfter ?? "0000-00-00T00:00:00";
      initial.searchParams.set("captured_after", /^\d{4}-\d\d-\d\d$/.test(after) ? after + "T00:00:00" : after);
    }

    const items: AssetSummary[] = [];
    let href: URL | null = resume ? resolveCursorHref(catalogId, resume.currentHref) : initial;
    if (resume && href) {
      for (const param of FIXED_LISTING_PARAMS) {
        if (initial.searchParams.has(param) && !href.searchParams.has(param)) {
          href.searchParams.set(param, initial.searchParams.get(param)!);
        }
      }
    }
    let anchor = resume?.resumeAfterAssetId;
    let pagesScanned = 0;
    let lastExamined: string | null = null;
    let followingPage: string | null = null;
    const visited = new Set<string>();
    // Leave room for catalog discovery and album lookup. Transient retries consume this budget too.
    const budget = { remaining: 40 };
    while (href && pagesScanned < MAX_LIST_PAGES && items.length < limit) {
      if (visited.has(href.href)) throw new Error("Lightroom returned a circular page link");
      visited.add(href.href);
      let page;
      try {
        const expectedCatalog = resume?.catalogId ?? (pagesScanned ? href.pathname.split("/")[3] : undefined);
        page = await this.page(href, budget, direction, expectedCatalog);
      } catch (error) {
        if (error instanceof BudgetExceededError) break;
        throw error;
      }
      pagesScanned++;
      if (onProgress) reportProgress(onProgress, { progress: pagesScanned, message: `Fetched asset page ${pagesScanned}.` });
      const sortOrder = { asc: "captureDateAsc", desc: "captureDateDesc", custom: "customAsc" }[direction];
      const resources = sortAlbumAssets(page.resources, sortOrder);
      let start = 0;
      if (anchor) {
        start = resources.findIndex(raw => ((raw.asset as Raw | undefined)?.id ?? raw.id) === anchor) + 1;
        anchor = null;
        if (start === 0) {
          throw new LrApiError(
            "Pagination cursor is stale because the anchor photo changed; restart listing from page 1.",
            { status: 409, retryable: false },
          );
        }
      }
      href = page.next;
      for (let i = start; i < resources.length; i++) {
        const raw = resources[i];
        const summary = assetSummary(raw, { accountId: this.accountId });
        if (undatedOnly && summary.captured !== null) {
          href = null;
          break;
        }
        if (appendUndated && direction === "desc" && summary.captured === null) continue;
        if (!matchesPhotoFilter(summary, raw, criteria)) continue;
        items.push(summary);
        if (items.length === limit) {
          if (i + 1 < resources.length) {
            lastExamined = summary.id;
            followingPage = page.next?.href ?? null;
            href = page.current;
          }
          break;
        }
      }
      if (!href && appendUndated && direction === "desc") {
        // Adobe requires its lower sentinel to enumerate undated assets. A reverse scan
        // can switch to that range only after exhausting the dated results.
        href = new URL(initial);
        href.pathname = page.current.pathname;
        href.searchParams.delete("captured_before");
        href.searchParams.set("captured_after", "-0001-12-31T23:59:59");
        direction = "asc";
        undatedOnly = true;
      }
    }
    const nextCursor = href && await signCursor(secret, {
      ...context, catalogId: href.pathname.split("/")[3], direction, currentHref: href.href,
      nextHref: followingPage ?? (anchor ? resume?.nextHref ?? null : null), resumeAfterAssetId: lastExamined ?? anchor ?? null,
    });
    return {
      items, totalReturned: items.length, hasMore: nextCursor !== null, nextCursor, pagesScanned,
      truncatedByBudget: Boolean(href && items.length < limit),
    };
  }

  private async assetPath(assetId: string): Promise<string> {
    assertHexId(assetId, "assetId");
    return `/v2/catalogs/${(await this.getCatalog()).id}/assets/${assetId}`;
  }

  async getPhoto(assetId: string, opts: { xmpMode?: "none" | "summary" | "full" } | "none" | "summary" | "full" = {}): Promise<AssetDetail> {
    const { text } = await this.getText(await this.assetPath(assetId));
    const detail = assetDetail(parseLrJson(text), { accountId: this.accountId });
    const mode = typeof opts === "string" ? opts : opts.xmpMode;
    if (mode === "summary" || mode === "full") {
      const xml = await this.getDevelopXmp(assetId);
      detail.develop = xml === null ? null : parseDevelopXmp(xml, mode);
    }
    return detail;
  }

  async getPhotosByIds(assetIds: string[]): Promise<AssetSummary[]> {
    const requested = [...new Set(assetIds.map(id => assertHexId(id, "assetId").toLowerCase()))];
    if (!requested.length) return [];
    const found = new Map<string, AssetSummary>();
    for (let i = 0; i < requested.length; i += 100) {
      const { id } = await this.getCatalog();
      const page = await this.page(`/v2/catalogs/${id}/assets?asset_ids=${requested.slice(i, i + 100).join(",")}`);
      for (const raw of page.resources) {
        const item = assetSummary(raw, { accountId: this.accountId });
        found.set(item.id.toLowerCase(), item);
      }
    }
    return requested.flatMap(id => found.get(id) ?? []);
  }

  async listPresets(opts: { subtype?: "preset" | "profile" | "all"; group?: string; name?: string; favorite?: boolean; limit?: number } = {}): Promise<PresetInfo[]> {
    const limit = opts.limit === undefined ? Infinity : positiveInteger(opts.limit, "preset limit");
    const catalog = await this.getCatalog();
    const first = resolveCursorHref(catalog.id, "assets");
    first.searchParams.set("subtype", opts.subtype && opts.subtype !== "all" ? opts.subtype : "preset;profile");
    first.searchParams.set("limit", "500");
    if (opts.subtype === "preset" && opts.favorite === true) first.searchParams.set("favorite", "true");
    const items: PresetInfo[] = [];
    const seen = new Set<string>();
    let url: URL | null = first;
    while (url && items.length < limit) {
      if (seen.has(url.href)) throw new Error("Lightroom returned a circular preset page link");
      seen.add(url.href);
      const page = await this.page(url);
      for (const raw of page.resources) {
        if (raw.subtype !== "preset" && raw.subtype !== "profile") continue;
        const item = presetInfo(raw, { accountId: this.accountId });
        if (opts.subtype && opts.subtype !== "all" && item.subtype !== opts.subtype) continue;
        if (opts.group && !item.group?.toLowerCase().includes(opts.group.toLowerCase())) continue;
        if (opts.name && !item.name?.toLowerCase().includes(opts.name.toLowerCase())) continue;
        if (opts.favorite !== undefined && item.favorite !== opts.favorite) continue;
        items.push(item);
        if (items.length === limit) break;
      }
      url = page.next;
    }
    return items;
  }

  async getDevelopXmp(assetId: string): Promise<string | null> {
    const { response, body } = await this.send(
      (await this.assetPath(assetId)) + "/xmp/develop",
      {},
      { allow: [404] },
      async (res) => new TextDecoder("utf-8").decode(await readBodyWithByteLimit(res, MAX_DEVELOP_XMP_BYTES, "develop XMP")),
    );
    if (response.status === 404) {
      const raw404 = await response.text().catch(() => "");
      let parsed: { errors?: Record<string, unknown> } | null = null;
      if (raw404.trim()) {
        try { parsed = parseLrJson(raw404); } catch { /* Adobe also returns empty 404s */ }
      }
      if (isAssetNotFoundBody(parsed)) {
        throw new LrApiError(`Lightroom asset ${assetId} was not found.`, {
          status: 404,
          retryable: false,
          errors: parsed?.errors,
        });
      }
      return null;
    }
    return body ?? "";
  }

  async setDevelopXmp(assetId: string, opts: { xmpXml?: string; copyFromAssetId?: string; includeGeometry?: boolean }): Promise<void> {
    assertHexId(assetId, "assetId");
    if ((opts.xmpXml === undefined) === (opts.copyFromAssetId === undefined)) {
      throw new Error("Provide exactly one of xmpXml and copyFromAssetId");
    }
    let xml: string;
    if (opts.xmpXml !== undefined) {
      xml = validateXmpPacket(opts.xmpXml);
    } else {
      const source = await this.getDevelopXmp(assertHexId(opts.copyFromAssetId!, "copyFromAssetId"));
      if (source === null) throw new Error("The source photo has no develop XMP settings to copy");
      xml = opts.includeGeometry ? validateXmpPacket(source) : stripGeometryForCopy(source, await this.getDevelopXmp(assetId));
    }
    const bytes = new TextEncoder().encode(xml);
    const response = await this.request((await this.assetPath(assetId)) + "/xmp/develop", {
      method: "PUT", body: bytes, headers: { "Content-Type": "application/rdf+xml", "Content-Length": String(bytes.length) },
    });
    await response.body?.cancel();
  }

  async getRenditionBytes(
    assetId: string,
    kind: "thumbnail2x" | "640" | "1280" | "2048" | "2560" | "fullsize",
    maxBytes?: number,
  ): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string }> {
    assertHexId(assetId, "assetId");
    if (!["thumbnail2x", "640", "1280", "2048", "2560", "fullsize"].includes(kind)) {
      throw new Error("Invalid Lightroom rendition type");
    }
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
      throw new Error("Invalid rendition byte limit");
    }
    const catalog = await this.getCatalog();
    const { response, body } = await this.send(
      `/v2/catalogs/${catalog.id}/assets/${assetId}/renditions/${kind}`, {}, {},
      async (res) => {
        if (res.status !== 200) return null;
        if (maxBytes !== undefined) {
          return await readBodyWithByteLimit(res, maxBytes, "rendition");
        }
        return new Uint8Array(await res.arrayBuffer());
      },
    );
    if (!body) {
      await response.body?.cancel();
      throw new LrApiError("Lightroom did not return a rendition", { status: response.status });
    }
    return {
      bytes: body,
      contentType: response.headers.get("Content-Type") ?? "image/jpeg",
    };
  }

  async probeReady(targetPath: string, signal?: AbortSignal): Promise<"ready" | "pending" | "unentitled"> {
    const url = assertLightroomUrl(new URL(targetPath, LIGHTROOM_API_ORIGIN));
    return this.usingSignal(signal, async client => {
      const response = await client.request(url, { method: "GET" }, { allow: [403, 404], probe: true });
      await response.body?.cancel();
      client.defaultSignal?.throwIfAborted();
      switch (response.status) {
        case 200: return "ready";
        case 202:
        case 404: return "pending";
        case 403: return "unentitled";
        default: throw new LrApiError("Unexpected Lightroom readiness status", { status: response.status });
      }
    });
  }

  async requestExport(...args:
    | [input: ClientExportInput, opts?: ExportOptions]
    | [assetId: string, kind: ExportRequestInput["kind"], opts?: ExportOptions]
  ) {
    const [input, opts] = typeof args[1] === "string"
      ? [{ assetId: args[0], kind: args[1] }, args[2]] as const
      : [args[0], args[1]] as const;
    return this.usingSignal(opts?.signal, async client => {
      const result = await client.startExport(input, opts?.onProgress);
      if (opts?.onProgress) {
        const finalStep = this.maxPolls + 1;
        reportProgress(opts.onProgress, { progress: finalStep, total: finalStep, message: result.message });
      }
      return result;
    });
  }

  private async startExport(
    input: ClientExportInput, onProgress?: ProgressReporter,
  ): Promise<ExportStatusResult & { catalogId: string } & (
    | { status: "ready" | "pending"; targetPath: string }
    | { status: "unentitled" | "unsupported"; targetPath: string | null }
  )> {
    const { assetId, kind } = input;
    assertHexId(assetId, "assetId");
    if (kind !== "2560" && kind !== "fullsize" && kind !== "c2pa_export") {
      throw new Error("Invalid Lightroom export kind");
    }

    let init: RequestInit;
    if (kind === "c2pa_export") {
      const longSide = String(input.longSide ?? "2048");
      if (longSide !== "2048" && longSide !== "4096" && longSide !== "fullsize") {
        throw new Error("Invalid Lightroom export long side. Use 2048, 4096, or fullsize.");
      }
      const include: string[] = [];
      if (input.c2paSettings?.includeActions) include.push("edit_list");
      if (input.c2paSettings?.includeAuthor) include.push("producer");
      init = jsonBody({
        output_settings: { long_side: longSide, mime_type: "image/jpeg", gain_map: input.gainMap },
        c2pa_settings: { include, storage_method: "embed" },
      });
    } else {
      init = { headers: { "X-Generate-Renditions": kind } };
    }

    const catalog = await this.getCatalog();
    const collection = kind === "c2pa_export" ? "exports" : "renditions";
    const { response, url } = await this.send(
      `/v2/catalogs/${catalog.id}/assets/${assetId}/${collection}`,
      { ...init, method: "POST" },
      { allow: [400, 403, 415] },
    );

    const catalogId = url.pathname.split("/")[3];
    const renditionPath = kind === "c2pa_export" ? null : `${url.pathname}/${kind}`;
    const result = { assetId, kind, catalogId };
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 403) {
        return {
          ...result, targetPath: renditionPath, status: "unentitled", message: "Adobe denied access to this export.",
        };
      }
      return {
        ...result, targetPath: renditionPath, status: "unsupported", message: "Adobe does not support this export for the asset.",
      };
    }
    if (renditionPath) await response.body?.cancel();
    const targetPath = renditionPath ?? await this.generatedExportPath(response, url, catalogId);

    const status = await this.pollExport(targetPath, onProgress);
    const messages = {
      ready: "The Lightroom export is ready.",
      pending: "Adobe is still preparing the export.",
      unentitled: "Adobe denied access to this export.",
    };
    return { ...result, targetPath, status, message: messages[status] };
  }

  private async generatedExportPath(response: Response, requestUrl: URL, catalogId: string): Promise<string> {
    type ExportResponse = {
      base?: string;
      id?: string;
      export_id?: string;
      links?: Record<string, { href?: string }>;
    };
    const text = await response.text();
    const data = text.trim() ? parseLrJson<ExportResponse | null>(text) : null;
    const link = data?.links?.["/rels/export"]?.href ?? data?.links?.self?.href;
    const location = response.headers.get("Location");
    const prefix = `${requestUrl.pathname}/`;
    const href = link ?? location;
    if (href !== null && href !== undefined) {
      if (typeof href !== "string" || !href.trim() || href.trimStart().startsWith("//") || /[\\\x00-\x1f\x7f]/.test(href)) {
        throw new Error("Invalid Lightroom export link");
      }
      let base = requestUrl;
      if (link !== undefined && data?.base !== undefined) {
        base = assertLightroomUrl(new URL(data.base, requestUrl));
      } else if (href.startsWith("assets/")) {
        base = new URL(`catalogs/${catalogId}/`, API_BASE);
      } else if (href.startsWith("catalogs/")) {
        base = new URL(API_BASE);
      }
      const target = resolveLrHref(base.href, href);
      if (!target.pathname.startsWith(prefix) || target.search || target.hash) {
        throw new Error("Invalid Lightroom export link");
      }
      return prefix + assertExportId(target.pathname.slice(prefix.length));
    }
    const id = data?.id ?? data?.export_id;
    if (id === undefined) throw new Error("Lightroom did not return an export ID or link");
    return prefix + assertExportId(id);
  }

  private async pollExport(targetPath: string, onProgress?: ProgressReporter): Promise<"ready" | "pending" | "unentitled"> {
    const callerSignal = this.defaultSignal;
    callerSignal?.throwIfAborted();
    const controller = new AbortController();
    const { signal, cleanup } = mergeAbortSignals(callerSignal, controller.signal);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onCallerAbort: (() => void) | undefined;
    const timeout = new Promise<"pending">((resolve) => {
      timer = setTimeout(() => {
        resolve("pending");
        controller.abort();
      }, 10_000);
    });
    const callerAborted = callerSignal
      ? new Promise<never>((_, reject) => {
          onCallerAbort = () => {
            controller.abort();
            reject(callerSignal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
          };
          if (callerSignal.aborted) {
            onCallerAbort();
            return;
          }
          callerSignal.addEventListener("abort", onCallerAbort, { once: true });
        })
      : null;
    const totalSteps = this.maxPolls + 1;
    const poll = async () => {
      const client = this.withSignal(signal);
      for (let attempt = 0; attempt < this.maxPolls; attempt++) {
        if (attempt > 0 && this.pollDelayMs > 0) await this.sleep(this.pollDelayMs, signal);
        signal?.throwIfAborted();
        if (onProgress) {
          reportProgress(onProgress, {
            progress: attempt + 1, total: totalSteps, message: `Checking export readiness (attempt ${attempt + 1}).`,
          });
        }
        try {
          const status = await client.probeReady(targetPath);
          if (status !== "pending") return status;
        } catch (error) {
          signal?.throwIfAborted();
          // Adobe already accepted the export (202) and issued a targetPath; do not
          // lose the signed export_handle on transient readiness probe errors.
          if (
            error instanceof LrApiError &&
            (error.status >= 500 || error.status === 429 || error.status === 0)
          ) {
            return "pending" as const;
          }
          throw error;
        }
      }
      return "pending" as const;
    };
    try {
      return await Promise.race(callerAborted ? [poll(), timeout, callerAborted] : [poll(), timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (callerSignal && onCallerAbort) callerSignal.removeEventListener("abort", onCallerAbort);
      cleanup();
    }
  }

  private static readonly DEFAULT_MAX_IMPORT_BYTES = MAX_SOURCE_URL_IMPORT_BYTES;

  async createAssetMetadata(
    assetId: string,
    meta: {
      filename: string;
      subtype?: "image" | "video";
      captureDate?: string;
      sha256?: string;
      contentType?: string;
      importedBy?: string;
    },
  ): Promise<{ duplicate: boolean }> {
    assertHexId(assetId, "assetId");
    if (!meta.filename.trim()) throw new Error("An import filename is required.");
    const sha256 = meta.sha256 === undefined ? undefined : this.assertSha256(meta.sha256);
    const { id: catalogId } = await this.getCatalog();
    const timestamp = new Date().toISOString();
    const init = jsonBody({
      subtype: meta.subtype ?? "image",
      payload: {
        userCreated: timestamp,
        userUpdated: timestamp,
        captureDate: meta.captureDate ?? "0000-00-00T00:00:00",
        importSource: {
          fileName: meta.filename,
          importedOnDevice: this.env.ADOBE_CLIENT_ID,
          importedBy: meta.importedBy ?? this.accountId,
          importTimestamp: timestamp,
          sha256,
          contentType: meta.contentType,
        },
      },
    });
    const headers = new Headers(init.headers);
    headers.set("If-None-Match", "*");
    const response = await this.request(
      `/v2/catalogs/${catalogId}/assets/${assetId}`,
      { ...init, method: "PUT", headers },
      { allow: [412] },
    );
    await response.body?.cancel();
    return { duplicate: response.status === 412 };
  }

  async findDuplicateBySha256(sha256: string): Promise<AssetSummary | null> {
    const digest = this.assertSha256(sha256);
    const { id: catalogId } = await this.getCatalog();
    const { text } = await this.getText(`/v2/catalogs/${catalogId}/assets?sha256=${digest}`);
    const data = parseLrJson<{ resources?: unknown[] }>(text);
    if (!Array.isArray(data.resources)) throw new Error("Missing Lightroom page resources.");
    for (const resource of data.resources) {
      const asset = assetSummary(resource, { accountId: this.accountId });
      if (asset.sha256 === null || asset.sha256.toLowerCase() === digest) return asset;
    }
    return null;
  }

  async importFromSourceUrl(input: ImportPhotoInput, publicOrigin: string): Promise<ImportPhotoResult> {
    if (!input.sourceUrl) return { status: "rejected", message: "A source URL is required." };
    if (!input.filename.trim()) return { status: "rejected", message: "An import filename is required." };
    if (input.albumId !== undefined) assertHexId(input.albumId, "albumId");
    const expectedDigest = input.sha256 === undefined ? undefined : this.assertSha256(input.sha256);
    const { storageAvailableBytes } = await this.getAccount();
    if (storageAvailableBytes !== null && storageAvailableBytes <= 0) {
      return { status: "rejected", message: "Lightroom has no storage quota available for this import." };
    }
    const requestedMaxBytes = input.maxBytes ?? LightroomClient.DEFAULT_MAX_IMPORT_BYTES;
    if (!Number.isSafeInteger(requestedMaxBytes) || requestedMaxBytes <= 0) {
      return { status: "rejected", message: "The import byte limit must be a positive integer." };
    }
    const maxBytes = Math.min(
      requestedMaxBytes,
      MAX_SOURCE_URL_IMPORT_BYTES,
      storageAvailableBytes ?? Infinity,
    );
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      return { status: "rejected", message: "The import byte limit must be a positive integer." };
    }
    const staged = await this.stageImport(input.sourceUrl, input.filename, publicOrigin, maxBytes);
    if ("message" in staged) return { status: "rejected", message: staged.message };

    const { chunks, size, sha256, contentType, subtype } = staged;
    if (expectedDigest && expectedDigest !== sha256) {
      return { status: "rejected", sha256, message: "The downloaded file does not match the expected SHA-256." };
    }
    const duplicate = await this.findDuplicateBySha256(sha256);
    if (duplicate) {
      return {
        status: "duplicate", existingAssetId: duplicate.id, sha256,
        message: "An asset with this SHA-256 already exists in Lightroom.",
      };
    }

    // Check caller cancellation one final time before crossing the irreversible
    // asset-creation boundary, then detach metadata creation, master upload, and
    // optional album linking from caller HTTP disconnects so an in-flight abort
    // cannot orphan an incomplete asset in the catalog.
    this.defaultSignal?.throwIfAborted();
    const committedClient = this.withoutSignal();

    const assetId = crypto.randomUUID().replaceAll("-", "");
    const created = await committedClient.createAssetMetadata(assetId, {
      filename: input.filename, captureDate: input.captureDate, sha256, contentType, subtype,
    });
    if (created.duplicate) {
      const existing = await committedClient.findDuplicateBySha256(sha256);
      return {
        status: "duplicate", existingAssetId: existing?.id, sha256,
        message: "Lightroom detected a duplicate while creating the asset.",
      };
    }

    const { id: catalogId } = await committedClient.getCatalog();
    const masterPath = `/v2/catalogs/${catalogId}/assets/${assetId}/master`;
    const ranged = size > this.chunkThreshold;
    const partSize = ranged ? this.chunkSize : this.chunkThreshold;
    let offset = 0;
    for (const chunk of chunks) {
      for (let index = 0; index < chunk.byteLength; index += partSize) {
        const body = chunk.subarray(index, index + partSize);
        const end = offset + body.byteLength;
        const headers = new Headers({ "Content-Type": contentType, "Content-Length": String(body.byteLength) });
        if (ranged) headers.set("Content-Range", `bytes ${offset}-${end - 1}/${size}`);
        try {
          const response = await committedClient.request(masterPath, { method: "PUT", headers, body });
          await response.body?.cancel();
        } catch (error) {
          if (!(error instanceof LrApiError)) throw error;
          return {
            status: "rejected", assetId, bytesUploaded: offset, sha256,
            message: "Adobe created the asset metadata, but did not confirm the complete master upload. " +
              "bytesUploaded counts only confirmed bytes.",
          };
        }
        offset = end;
      }
    }

    let message = "Asset imported into Lightroom.";
    if (input.albumId) {
      const result = await committedClient.addAssetsToProjectAlbum(input.albumId, [assetId]);
      if (result.failed.length) message += " Lightroom could not add it to the requested album.";
    }
    return { status: "imported", assetId, bytesUploaded: size, sha256, message };
  }

  private assertSha256(sha256: string): string {
    if (!/^[a-fA-F0-9]{64}$/.test(sha256)) throw new Error("SHA-256 must be a 64-digit hexadecimal string.");
    return sha256.toLowerCase();
  }

  private async fetchImportSource(sourceUrl: string, publicOrigin: string): Promise<Response | { message: string }> {
    const selfHost = new URL(publicOrigin).hostname.replace(/\.+$/, "");
    let url = new URL(sourceUrl);
    for (let redirects = 0; ; redirects++) {
      const host = url.hostname.replace(/\.+$/, "");
      // Workers applies global_fetch_strictly_public to DNS resolution as well.
      if (
        url.protocol !== "https:" || url.username || url.password ||
        host === selfHost || host === "localhost" || host.endsWith(".localhost") ||
        host === "lr.adobe.io" || host === "ims-na1.adobelogin.com" ||
        host.startsWith("[") || /^(?:\d+\.){3}\d+$/.test(host)
      ) {
        return { message: "The source and every redirect must use a public HTTPS host." };
      }
      this.defaultSignal?.throwIfAborted();
      const response = await this.fetchImpl(url.href, { method: "GET", redirect: "manual", signal: this.defaultSignal });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get("Location");
      await response.body?.cancel();
      if (!location || redirects === 3) {
        return { message: "The source exceeded the three-redirect limit or omitted its redirect location." };
      }
      url = new URL(location, url);
    }
  }

  private async stageImport(
    sourceUrl: string,
    filename: string,
    publicOrigin: string,
    maxBytes: number,
  ): Promise<
    | { message: string }
    | {
        chunks: Uint8Array<ArrayBuffer>[];
        size: number;
        sha256: string;
        contentType: string;
        subtype: "image" | "video";
      }
  > {
    let response: Response | { message: string };
    try {
      response = await this.fetchImportSource(sourceUrl, publicOrigin);
    } catch {
      this.defaultSignal?.throwIfAborted();
      return { message: "The public HTTPS source could not be downloaded." };
    }
    if (!(response instanceof Response)) return response;
    const normalizedMedia = normalizeMasterMediaType(response.headers.get("Content-Type"), {
      filename,
      requireExtensionForOctetStream: true,
    });
    const declaredLength = response.headers.get("Content-Length");
    const length = declaredLength !== null && /^\d+$/.test(declaredLength) ? Number(declaredLength) : null;
    const sizeLimitMessage =
      "The source exceeds the 32 MiB in-isolate source_url import limit or storage quota. " +
      "Use mode='upload_session' for larger files with chunked streaming.";
    let rejection: string | undefined;
    if (!response.ok || response.status === 206) rejection = "The source did not return a complete file.";
    else if (!normalizedMedia) rejection = "The source returned an unsupported Content-Type.";
    else if (length !== null && length > maxBytes) rejection = sizeLimitMessage;
    if (rejection || !response.body || !normalizedMedia) {
      await response.body?.cancel();
      return { message: rejection ?? "The source did not return a file body." };
    }

    const { contentType, subtype } = normalizedMedia;

    const identity = response.headers.get("Content-Encoding") ?? "identity";
    const expectedSize = identity.toLowerCase() === "identity" ? length : null;
    const stagingLimit = Math.min(expectedSize ?? maxBytes, maxBytes);
    // A file within the single-PUT threshold fits in one block. Larger
    // files can be uploaded as views with whole part boundaries.
    const blockSize = Math.ceil(this.chunkThreshold / this.chunkSize) * this.chunkSize;
    const { DigestStream: WorkerDigestStream } = crypto as Crypto & { DigestStream: typeof DigestStream };
    const digest = new WorkerDigestStream("SHA-256");
    const reader = response.body.getReader();
    const writer = digest.getWriter();
    // An aborted DigestStream rejects its digest promise.
    void digest.digest.catch(() => undefined);
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let block: Uint8Array<ArrayBuffer> | undefined;
    let filled = 0;
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (size + value.byteLength > maxBytes) {
          return { message: sizeLimitMessage };
        }
        if (size + value.byteLength > stagingLimit) {
          return { message: "The source did not match its declared Content-Length." };
        }
        await writer.write(value);
        let start = 0;
        while (start < value.byteLength) {
          if (!block) {
            block = new Uint8Array(Math.min(blockSize, stagingLimit - size));
            filled = 0;
          }
          const copied = Math.min(block.byteLength - filled, value.byteLength - start);
          block.set(value.subarray(start, start + copied), filled);
          filled += copied;
          size += copied;
          start += copied;
          if (filled === block.byteLength) {
            chunks.push(block);
            block = undefined;
          }
        }
      }
      if (size === 0) return { message: "The source returned an empty file." };
      if (expectedSize !== null && size !== expectedSize) {
        return { message: "The source did not match its declared Content-Length." };
      }
      if (block) chunks.push(block.subarray(0, filled));
      await writer.close();
      const hash = new Uint8Array(await digest.digest);
      const sha256 = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
      return { chunks, size, sha256, contentType, subtype };
    } catch {
      this.defaultSignal?.throwIfAborted();
      return { message: "The source download ended before Lightroom could verify the file." };
    } finally {
      void reader.cancel().catch(() => undefined);
      void writer.abort().catch(() => undefined);
    }
  }
}
