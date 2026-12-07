import { DurableObject } from "cloudflare:workers";
import {
  ADOBE_IMS_ORIGIN,
  AdobeReauthRequiredError,
  isAdobeReauthRequiredError,
  LrApiError,
  type AdobeTokenRecord,
  type BeginUploadPartResult,
  type Env,
  type LrVaultRpc,
  type RecordUploadRangeResult,
  type SessionCheckResult,
  type UploadPartInput,
} from "../types.ts";

/** Proactive refresh window: refresh when fewer than 300 seconds remain. */
const REFRESH_BUFFER_SECONDS = 300;
const ADOBE_TOKEN_ENDPOINT = `${ADOBE_IMS_ORIGIN}/ims/token/v3`;

interface TokenRow {
  [key: string]: SqlStorageValue;
  access_token: string;
  refresh_token: string | null;
  expires_in: number;
  token_type: string | null;
  obtained_at: number;
  reauth_required: number;
  reauth_reason: string | null;
}

interface CacheRow {
  [key: string]: SqlStorageValue;
  value: string;
  expires_at: number;
}

interface UploadSessionRow {
  [key: string]: SqlStorageValue;
  asset_id: string;
  total_bytes: number;
  asset_created: number;
  ranges_json: string;
  completed: number;
  expires_at: number;
}

type ByteRange = [number, number];

function parseRanges(rangesJson: string): ByteRange[] {
  try {
    const parsed: unknown = JSON.parse(rangesJson);
    if (!Array.isArray(parsed)) return [];
    const out: ByteRange[] = [];
    for (const entry of parsed) {
      if (
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === "number" &&
        typeof entry[1] === "number" &&
        Number.isSafeInteger(entry[0]) &&
        Number.isSafeInteger(entry[1]) &&
        entry[0] >= 0 &&
        entry[1] >= entry[0]
      ) {
        out.push([entry[0], entry[1]]);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function hasRangeOverlap(ranges: readonly ByteRange[], start: number, end: number): boolean {
  return ranges.some(([rStart, rEnd]) => start <= rEnd && end >= rStart);
}

function mergeContiguousRanges(ranges: readonly ByteRange[]): ByteRange[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: ByteRange[] = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i];
    const last = merged[merged.length - 1];
    if (start <= last[1] + 1) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

interface AdobeImsTokenPayload {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  token_type?: unknown;
  error?: unknown;
  error_description?: unknown;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;

  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }

  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedDateMs)) {
    return Math.max(1, Math.ceil((parsedDateMs - Date.now()) / 1000));
  }

  return undefined;
}

function isPermanentInvalidGrant(
  status: number,
  errorCode: string | undefined,
  errorDescription: string | undefined,
): boolean {
  if (status !== 400 && status !== 401) return false;
  const normalizedError = errorCode?.toLowerCase();
  if (
    normalizedError === "invalid_grant" ||
    normalizedError === "invalid_token"
  ) {
    return true;
  }
  if (
    errorDescription &&
    /refresh[_ ]?token/i.test(errorDescription) &&
    /(invalid|expired|revoked|missing|not found)/i.test(errorDescription)
  ) {
    return true;
  }
  return false;
}

/**
 * Clean-slate per-user SQLite Durable Object token vault and metadata cache.
 *
 * Stores only two tables (`tokens` and `metadata_cache`), serializes all Adobe
 * IMS `/ims/token/v3` refreshes behind an in-memory single-flight lock with
 * stale-token deduplication for reactive 401 retries, and provides short-TTL
 * metadata caching with targeted invalidation.
 */
export class LrVault extends DurableObject<Env> implements LrVaultRpc {
  private refreshPromise: Promise<string> | null = null;
  private tokenGeneration = 0;
  private readonly inFlightUploadRanges = new Map<string, ByteRange[]>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS tokens (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          access_token TEXT NOT NULL,
          refresh_token TEXT,
          expires_in INTEGER NOT NULL,
          token_type TEXT,
          obtained_at INTEGER NOT NULL,
          reauth_required INTEGER NOT NULL DEFAULT 0,
          reauth_reason TEXT
        );
        CREATE TABLE IF NOT EXISTS metadata_cache (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS upload_sessions (
          asset_id TEXT PRIMARY KEY,
          total_bytes INTEGER NOT NULL,
          asset_created INTEGER NOT NULL DEFAULT 0,
          ranges_json TEXT NOT NULL DEFAULT '[]',
          completed INTEGER NOT NULL DEFAULT 0,
          expires_at INTEGER NOT NULL
        );
      `);
    });
  }

  private readTokenRow(): TokenRow | undefined {
    return this.ctx.storage.sql
      .exec<TokenRow>(
        `SELECT access_token, refresh_token, expires_in, token_type, obtained_at, reauth_required, reauth_reason
         FROM tokens
         WHERE id = 1`,
      )
      .toArray()[0];
  }

  private isExpiring(row: TokenRow, now = nowSeconds()): boolean {
    return now >= row.obtained_at + row.expires_in - REFRESH_BUFFER_SECONDS;
  }

  private writeTokenRow(params: {
    access_token: string;
    refresh_token: string | null;
    expires_in: number;
    token_type: string | null;
    obtained_at: number;
  }): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO tokens (
         id, access_token, refresh_token, expires_in, token_type, obtained_at, reauth_required, reauth_reason
       )
       VALUES (1, ?, ?, ?, ?, ?, 0, NULL)
       ON CONFLICT(id) DO UPDATE SET
         access_token = excluded.access_token,
         refresh_token = excluded.refresh_token,
         expires_in = excluded.expires_in,
         token_type = excluded.token_type,
         obtained_at = excluded.obtained_at,
         reauth_required = 0,
         reauth_reason = NULL`,
      params.access_token,
      params.refresh_token,
      params.expires_in,
      params.token_type,
      params.obtained_at,
    );
  }

  private persistReauthRequired(reason: string): void {
    this.ctx.storage.sql.exec(
      `UPDATE tokens
       SET reauth_required = 1, reauth_reason = ?
       WHERE id = 1`,
      reason,
    );
  }

  async putTokens(tokens: AdobeTokenRecord): Promise<void> {
    this.tokenGeneration += 1;
    this.writeTokenRow({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token ?? null,
      expires_in: tokens.expires_in,
      token_type: tokens.token_type ?? null,
      obtained_at: tokens.obtained_at,
    });
  }

  async getAccessToken(opts?: {
    forceRefreshStaleToken?: string;
  }): Promise<string> {
    const row = this.readTokenRow();
    if (!row) {
      throw new AdobeReauthRequiredError(
        "No Adobe tokens stored in vault. Please sign in to Lightroom.",
      );
    }
    if (row.reauth_required === 1) {
      throw new AdobeReauthRequiredError(
        row.reauth_reason ??
          "Adobe session expired or revoked. Please re-authenticate with Lightroom.",
      );
    }

    const expiring = this.isExpiring(row);
    const staleToken = opts?.forceRefreshStaleToken;

    if (staleToken !== undefined) {
      // Another caller already rotated the token and the stored token is fresh.
      if (row.access_token !== staleToken && !expiring) {
        return row.access_token;
      }
    } else if (this.refreshPromise) {
      return await this.refreshPromise;
    } else if (!expiring) {
      return row.access_token;
    }

    return await this.refreshSingleFlight(row);
  }

  async checkOrRefreshSession(): Promise<SessionCheckResult> {
    const row = this.readTokenRow();
    if (!row) {
      return {
        status: "reauth_required",
        reason: "No Adobe tokens stored in vault.",
      };
    }
    if (row.reauth_required === 1) {
      return {
        status: "reauth_required",
        reason:
          row.reauth_reason ??
          "Adobe session expired or revoked. Please re-authenticate with Lightroom.",
      };
    }

    if (!this.refreshPromise && !this.isExpiring(row)) {
      return { status: "ok" };
    }

    try {
      await this.refreshSingleFlight(row);
      return { status: "ok" };
    } catch (err) {
      if (isAdobeReauthRequiredError(err)) {
        const message =
          err instanceof Error
            ? err.message
            : "Adobe session expired or revoked.";
        return { status: "reauth_required", reason: message };
      }
      if (err instanceof LrApiError) {
        return {
          status: "temporarily_unavailable",
          ...(err.retryAfterSeconds !== undefined
            ? { retryAfter: err.retryAfterSeconds }
            : {}),
          reason: err.message,
        };
      }
      return {
        status: "temporarily_unavailable",
        reason:
          err instanceof Error
            ? err.message
            : "Adobe authentication temporarily unavailable.",
      };
    }
  }

  async markReauthRequired(reason?: string): Promise<void> {
    this.persistReauthRequired(
      reason?.trim() ||
        "Adobe session expired or revoked. Please re-authenticate with Lightroom.",
    );
  }

  private async refreshSingleFlight(row: TokenRow): Promise<string> {
    if (!this.refreshPromise) {
      let promise: Promise<string> | null = null;
      promise = (async () => {
        try {
          return await this.performRefresh(row);
        } finally {
          if (this.refreshPromise === promise) {
            this.refreshPromise = null;
          }
        }
      })();
      this.refreshPromise = promise;
    }
    return await this.refreshPromise;
  }

  private async performRefresh(row: TokenRow): Promise<string> {
    const startGeneration = this.tokenGeneration;
    const refreshToken = row.refresh_token?.trim();

    if (!refreshToken) {
      const reason =
        "Adobe refresh token is missing. Please re-authenticate with Lightroom.";
      this.persistReauthRequired(reason);
      throw new AdobeReauthRequiredError(reason);
    }

    const credentials = btoa(
      `${this.env.ADOBE_CLIENT_ID}:${this.env.ADOBE_CLIENT_SECRET}`,
    );
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }).toString();

    let res: Response;
    try {
      res = await fetch(ADOBE_TOKEN_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body,
        redirect: "manual",
      });
    } catch (err) {
      throw new LrApiError(
        "Transient network error while refreshing Adobe access token.",
        {
          status: 503,
          retryable: true,
          cause: err,
        },
      );
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new LrApiError(
        `Adobe IMS token refresh returned unexpected redirect (HTTP ${res.status}).`,
        {
          status: 502,
          retryable: false,
        },
      );
    }

    const retryAfterSeconds = parseRetryAfterSeconds(
      res.headers.get("Retry-After"),
    );

    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      const retryNote =
        retryAfterSeconds !== undefined
          ? ` (Retry-After: ${retryAfterSeconds}s)`
          : "";
      throw new LrApiError(
        `Adobe IMS token refresh temporarily unavailable (HTTP ${res.status})${retryNote}.`,
        {
          status: res.status,
          retryable: true,
          retryAfterSeconds,
        },
      );
    }

    let payload: AdobeImsTokenPayload | null = null;
    try {
      const text = await res.text();
      if (text.trim().length > 0) {
        payload = JSON.parse(text) as AdobeImsTokenPayload;
      }
    } catch {
      payload = null;
    }

    if (res.ok) {
      const newAccessToken =
        typeof payload?.access_token === "string"
          ? payload.access_token.trim()
          : "";
      if (!newAccessToken) {
        throw new LrApiError(
          "Adobe IMS token refresh returned an invalid response without access_token.",
          {
            status: 502,
            retryable: true,
          },
        );
      }

      const rotatedRefreshToken =
        typeof payload?.refresh_token === "string" &&
        payload.refresh_token.trim().length > 0
          ? payload.refresh_token
          : refreshToken;

      const rawExpiresIn = payload?.expires_in;
      const parsedExpiresIn =
        typeof rawExpiresIn === "number"
          ? rawExpiresIn
          : typeof rawExpiresIn === "string"
            ? Number(rawExpiresIn)
            : Number.NaN;
      const expiresIn =
        Number.isFinite(parsedExpiresIn) && parsedExpiresIn > 0
          ? Math.floor(parsedExpiresIn)
          : row.expires_in > 0
            ? row.expires_in
            : 3600;

      const tokenType =
        typeof payload?.token_type === "string" &&
        payload.token_type.trim().length > 0
          ? payload.token_type
          : (row.token_type ?? "bearer");

      // If an interactive OAuth callback wrote fresher tokens while this refresh
      // was in flight, avoid overwriting them with older refresh data.
      if (this.tokenGeneration !== startGeneration) {
        const latest = this.readTokenRow();
        if (latest && latest.reauth_required === 0 && !this.isExpiring(latest)) {
          return latest.access_token;
        }
      }

      this.writeTokenRow({
        access_token: newAccessToken,
        refresh_token: rotatedRefreshToken,
        expires_in: expiresIn,
        token_type: tokenType,
        obtained_at: nowSeconds(),
      });

      return newAccessToken;
    }

    const errorCode =
      typeof payload?.error === "string" ? payload.error : undefined;
    const errorDescription =
      typeof payload?.error_description === "string"
        ? payload.error_description
        : undefined;

    if (isPermanentInvalidGrant(res.status, errorCode, errorDescription)) {
      if (this.tokenGeneration !== startGeneration) {
        const latest = this.readTokenRow();
        if (latest && latest.reauth_required === 0 && !this.isExpiring(latest)) {
          return latest.access_token;
        }
      }

      const reason = errorCode
        ? `Adobe token refresh failed permanently (${errorCode}). Please re-authenticate with Lightroom.`
        : "Adobe token refresh failed permanently. Please re-authenticate with Lightroom.";
      this.persistReauthRequired(reason);
      throw new AdobeReauthRequiredError(reason);
    }

    throw new LrApiError(
      `Adobe IMS token refresh failed (HTTP ${res.status}${errorCode ? `: ${errorCode}` : ""}).`,
      {
        status: res.status,
        retryable: false,
        retryAfterSeconds,
      },
    );
  }

  async getCachedValue<T = unknown>(key: string): Promise<T | null> {
    const row = this.ctx.storage.sql
      .exec<CacheRow>(
        "SELECT value, expires_at FROM metadata_cache WHERE key = ?",
        key,
      )
      .toArray()[0];

    if (!row) return null;

    if (row.expires_at <= nowSeconds()) {
      this.ctx.storage.sql.exec("DELETE FROM metadata_cache WHERE key = ?", key);
      return null;
    }

    try {
      return JSON.parse(row.value) as T;
    } catch {
      this.ctx.storage.sql.exec("DELETE FROM metadata_cache WHERE key = ?", key);
      return null;
    }
  }

  async setCachedValue(
    key: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<void> {
    if (value === undefined) {
      this.ctx.storage.sql.exec("DELETE FROM metadata_cache WHERE key = ?", key);
      return;
    }

    const expiresAt = nowSeconds() + Math.floor(ttlSeconds);
    this.ctx.storage.sql.exec(
      `INSERT INTO metadata_cache (key, value, expires_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         expires_at = excluded.expires_at`,
      key,
      JSON.stringify(value),
      expiresAt,
    );
  }

  async invalidateAlbumCaches(): Promise<void> {
    this.ctx.storage.sql.exec(
      `DELETE FROM metadata_cache
       WHERE key = 'albums'
          OR key GLOB 'albums:*'
          OR key GLOB 'album:*'
          OR key GLOB 'album_count:*'
          OR key GLOB 'album_counts:*'`,
    );
  }

  async invalidateCatalog(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM metadata_cache");
  }

  private pruneExpiredUploadSessions(now = nowSeconds()): void {
    const expired = this.ctx.storage.sql
      .exec<{ asset_id: string }>(
        "SELECT asset_id FROM upload_sessions WHERE expires_at <= ?",
        now,
      )
      .toArray();
    for (const row of expired) {
      this.inFlightUploadRanges.delete(row.asset_id);
    }
    this.ctx.storage.sql.exec(
      "DELETE FROM upload_sessions WHERE expires_at <= ?",
      now,
    );
  }

  private removeInFlightRange(assetId: string, start: number, end: number): void {
    const list = this.inFlightUploadRanges.get(assetId);
    if (!list) return;
    const idx = list.findIndex(([rStart, rEnd]) => rStart === start && rEnd === end);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) this.inFlightUploadRanges.delete(assetId);
  }

  private readUploadSession(assetId: string): UploadSessionRow | undefined {
    return this.ctx.storage.sql
      .exec<UploadSessionRow>(
        `SELECT asset_id, total_bytes, asset_created, ranges_json, completed, expires_at
         FROM upload_sessions
         WHERE asset_id = ?`,
        assetId,
      )
      .toArray()[0];
  }

  async beginUploadPart(input: UploadPartInput): Promise<BeginUploadPartResult> {
    const now = nowSeconds();
    this.pruneExpiredUploadSessions(now);
    const existing = this.readUploadSession(input.assetId);
    if (!existing) {
      this.ctx.storage.sql.exec(
        `INSERT INTO upload_sessions (
           asset_id, total_bytes, asset_created, ranges_json, completed, expires_at
         )
         VALUES (?, ?, 0, '[]', 0, ?)`,
        input.assetId,
        input.totalBytes,
        input.expiresAt,
      );
      this.inFlightUploadRanges.set(input.assetId, [[input.start, input.end]]);
      return { ok: true, assetCreated: false };
    }
    if (existing.completed === 1) {
      return { ok: false, reason: "already_completed" };
    }
    if (existing.total_bytes !== input.totalBytes) {
      return {
        ok: false,
        reason: "total_bytes_mismatch",
        expectedTotalBytes: existing.total_bytes,
      };
    }
    const ranges = parseRanges(existing.ranges_json);
    const inFlight = this.inFlightUploadRanges.get(input.assetId) ?? [];
    if (
      hasRangeOverlap(ranges, input.start, input.end) ||
      hasRangeOverlap(inFlight, input.start, input.end)
    ) {
      return { ok: false, reason: "overlapping_range" };
    }
    inFlight.push([input.start, input.end]);
    this.inFlightUploadRanges.set(input.assetId, inFlight);
    return { ok: true, assetCreated: existing.asset_created === 1 };
  }

  async releaseUploadPart(input: UploadPartInput): Promise<void> {
    this.removeInFlightRange(input.assetId, input.start, input.end);
  }

  async markUploadAssetCreated(assetId: string): Promise<void> {
    this.pruneExpiredUploadSessions();
    this.ctx.storage.sql.exec(
      "UPDATE upload_sessions SET asset_created = 1 WHERE asset_id = ?",
      assetId,
    );
  }

  async recordUploadRange(input: UploadPartInput): Promise<RecordUploadRangeResult> {
    const now = nowSeconds();
    this.pruneExpiredUploadSessions(now);
    let existing = this.readUploadSession(input.assetId);
    if (!existing) {
      this.ctx.storage.sql.exec(
        `INSERT INTO upload_sessions (
           asset_id, total_bytes, asset_created, ranges_json, completed, expires_at
         )
         VALUES (?, ?, 1, '[]', 0, ?)`,
        input.assetId,
        input.totalBytes,
        input.expiresAt,
      );
      existing = this.readUploadSession(input.assetId);
    }
    if (!existing) {
      return { ok: false, reason: "overlapping_range" };
    }
    if (existing.completed === 1) {
      return { ok: false, reason: "already_completed" };
    }
    if (existing.total_bytes !== input.totalBytes) {
      return {
        ok: false,
        reason: "total_bytes_mismatch",
        expectedTotalBytes: existing.total_bytes,
      };
    }
    const ranges = parseRanges(existing.ranges_json);
    if (hasRangeOverlap(ranges, input.start, input.end)) {
      return { ok: false, reason: "overlapping_range" };
    }
    const merged = mergeContiguousRanges([...ranges, [input.start, input.end]]);
    const complete =
      merged.length === 1 &&
      merged[0][0] === 0 &&
      merged[0][1] === input.totalBytes - 1;
    this.ctx.storage.sql.exec(
      `UPDATE upload_sessions
       SET ranges_json = ?, completed = ?, expires_at = ?
       WHERE asset_id = ?`,
      JSON.stringify(merged),
      complete ? 1 : 0,
      Math.max(existing.expires_at, input.expiresAt),
      input.assetId,
    );
    this.removeInFlightRange(input.assetId, input.start, input.end);
    if (complete) {
      this.inFlightUploadRanges.delete(input.assetId);
    }
    return { ok: true, complete };
  }
}
