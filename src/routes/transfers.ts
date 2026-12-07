import { isEmailAllowed } from "../auth/allowlist.ts";
import { openToken, sealToken } from "../crypto/hmac.ts";
import { parseLrJson } from "../lightroom/client.ts";
import {
  isExpiredToken403Body,
  isStaleCatalogNotFoundBody,
  normalizeMasterMediaType,
} from "../lightroom/media-type.ts";
import {
  isAdobeReauthRequiredError,
  LIGHTROOM_API_ORIGIN,
  LR_HEX_ID_REGEX,
  type Env,
  type LrVaultRpc,
  type TransferTokenPayload,
  type UploadSessionConflictReason,
} from "../types.ts";

const TRANSFER_DOMAIN = "lr-mcp:transfer-v1";

/** Per-request upload cap, safely under Cloudflare Free/Pro's 100 MB edge body limit. */
export const MAX_UPLOAD_CHUNK_BYTES = 95 * 1024 * 1024;

// The export id may not be dots only: "." / ".." would normalize to a different Adobe resource.
const DOWNLOAD_PATH_REGEX =
  /^\/v2\/catalogs\/([a-fA-F0-9]{32})\/assets\/([a-fA-F0-9]{32})\/(?:renditions\/(?:thumbnail2x|640|1280|2048|2560|fullsize)|exports\/(?!\.+$)[A-Za-z0-9._-]+)$/;
const UPLOAD_PATH_REGEX =
  /^\/v2\/catalogs\/([a-fA-F0-9]{32})\/assets\/([a-fA-F0-9]{32})\/master$/;
const CONTENT_RANGE_REGEX = /^bytes (\d+)-(\d+)\/(\d+)$/;
const SHA256_REGEX = /^[a-fA-F0-9]{64}$/;

type Vault = DurableObjectStub<LrVaultRpc>;
type Session = { vault: Vault; token: string };

const optionalString = (value: unknown) => value === undefined || typeof value === "string";

/** Strict structural check shared by minting and by both handlers (defense in depth). */
function isValidPayload(
  value: unknown,
  kind: TransferTokenPayload["kind"],
): value is TransferTokenPayload {
  if (typeof value !== "object" || value === null) return false;
  const p = value as Partial<TransferTokenPayload>;
  if (p.v !== 1 || p.kind !== kind) return false;
  if (typeof p.accountId !== "string" || !p.accountId) return false;
  if (typeof p.email !== "string" || !p.email.trim()) return false;
  if (typeof p.exp !== "number" || !Number.isFinite(p.exp)) return false;
  if (typeof p.catalogId !== "string" || !LR_HEX_ID_REGEX.test(p.catalogId)) return false;
  if (typeof p.assetId !== "string" || !LR_HEX_ID_REGEX.test(p.assetId)) return false;
  if (typeof p.targetPath !== "string" || p.targetPath.includes("..")) return false;
  const match = (kind === "download" ? DOWNLOAD_PATH_REGEX : UPLOAD_PATH_REGEX).exec(p.targetPath);
  if (!match || match[1] !== p.catalogId || match[2] !== p.assetId) return false;
  if (!optionalString(p.filename) || !optionalString(p.captureDate)) return false;
  if (p.contentType !== undefined && normalizeMasterMediaType(p.contentType) === null) return false;
  if (p.sha256 !== undefined && (typeof p.sha256 !== "string" || !SHA256_REGEX.test(p.sha256))) {
    return false;
  }
  if (p.maxBytes !== undefined && !(Number.isSafeInteger(p.maxBytes) && p.maxBytes > 0)) {
    return false;
  }
  return true;
}

/** Encrypts and authenticates a transfer token after validating its allowlisted Adobe path. */
export async function mintTransferToken(
  secret: string,
  payload: TransferTokenPayload,
): Promise<string> {
  const kind = (payload as { kind?: unknown } | null)?.kind;
  if ((kind !== "download" && kind !== "upload") || !isValidPayload(payload, kind)) {
    throw new Error("Invalid transfer token payload or non-allowlisted targetPath.");
  }
  return sealToken(secret, TRANSFER_DOMAIN, payload);
}

function json(status: number, body: unknown, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

const forbidden = () => json(403, { error: "Invalid transfer link." });
const reauthRequired = () =>
  json(401, { error: "Adobe session expired or revoked. Reconnect Lightroom and try again." });

/** Never includes Adobe's response body, tokens, or API key. */
function upstreamError(status: number): Response {
  return status === 401
    ? reauthRequired()
    : json(502, { error: "Lightroom request failed.", upstream_status: status });
}

function proxyError(err: unknown): Response {
  return isAdobeReauthRequiredError(err)
    ? reauthRequired()
    : json(502, { error: "Lightroom is temporarily unavailable." });
}

function uploadConflictResponse(reason: UploadSessionConflictReason): Response {
  switch (reason) {
    case "already_completed":
      return json(409, {
        error: "Upload session is already complete.",
        code: reason,
      });
    case "total_bytes_mismatch":
      return json(409, {
        error: "Upload total size does not match the active upload session.",
        code: reason,
      });
    case "overlapping_range":
      return json(409, {
        error: "Upload byte range overlaps an already accepted part.",
        code: reason,
      });
  }
}

/** Edge checks (AEAD decrypt/verify, expiry, payload shape, allowlist) that must pass before any DO is addressed. */
async function authorize(
  env: Env,
  token: string,
  kind: TransferTokenPayload["kind"],
): Promise<TransferTokenPayload | Response> {
  const verified = await openToken<TransferTokenPayload>(
    env.ADOBE_CLIENT_SECRET,
    TRANSFER_DOMAIN,
    token,
  );
  if (!verified.ok) {
    return verified.reason === "expired"
      ? json(410, { error: "Transfer link expired. Request a new one." })
      : forbidden();
  }
  if (!isValidPayload(verified.payload, kind)) return forbidden();
  if (!isEmailAllowed(env.ALLOWED_EMAILS, verified.payload.email)) {
    return json(403, { error: "Access denied." });
  }
  return verified.payload;
}

async function openSession(env: Env, accountId: string): Promise<Session> {
  const vault = env.LR_VAULT.get(env.LR_VAULT.idFromName(accountId));
  return { vault, token: await vault.getAccessToken() };
}

function lrFetch(env: Env, token: string, path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("X-API-Key", env.ADOBE_CLIENT_ID);
  return fetch(`${LIGHTROOM_API_ORIGIN}${path}`, {
    ...init,
    headers,
    redirect: "manual",
  });
}

async function parseErrorBody(res: Response): Promise<{ text: string; parsed: unknown }> {
  const text = await res.text().catch(() => "");
  if (!text.trim()) return { text, parsed: null };
  try {
    return { text, parsed: parseLrJson(text) };
  } catch {
    return { text, parsed: null };
  }
}

/**
 * Force-refreshes the token and retries once on 401 or Adobe's expired-token
 * 403 (`error_code: "4300"`). Only for replayable (non-stream) bodies.
 */
async function lrFetchRetry401(
  env: Env,
  session: Session,
  path: string,
  init: RequestInit,
): Promise<Response> {
  const res = await lrFetch(env, session.token, path, init);
  if (res.status === 401) {
    await res.body?.cancel();
    session.token = await session.vault.getAccessToken({ forceRefreshStaleToken: session.token });
    return lrFetch(env, session.token, path, init);
  }
  if (res.status === 403 && /json|text/i.test(res.headers.get("Content-Type") ?? "")) {
    const { text, parsed } = await parseErrorBody(res);
    if (isExpiredToken403Body(parsed)) {
      session.token = await session.vault.getAccessToken({ forceRefreshStaleToken: session.token });
      return lrFetch(env, session.token, path, init);
    }
    return new Response(text, { status: 403, headers: res.headers });
  }
  return res;
}

/** Drops directories and control characters so a name is safe as a JSON value or (after ASCII folding) a header. */
function baseName(name: string | undefined, fallback: string): string {
  const base = (name ?? "")
    .split(/[\\/]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 255);
  return base && !/^\.+$/.test(base) ? base : fallback;
}

async function checkStaleCatalog404(res: Response, session: Session): Promise<Response | null> {
  if (res.status !== 404) return null;
  const { parsed } = await parseErrorBody(res);
  if (isStaleCatalogNotFoundBody(parsed)) {
    await session.vault.invalidateCatalog();
    return json(409, {
      error: "Lightroom catalog changed or is stale. Mint a fresh upload session and retry.",
      code: "stale_catalog",
      retryable: true,
    });
  }
  return null;
}

export async function handleSignedDownload(
  req: Request,
  env: Env,
  token: string,
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return json(405, { error: "Method not allowed." }, { Allow: "GET, HEAD" });
  }
  const payload = await authorize(env, token, "download");
  if (payload instanceof Response) return payload;

  try {
    const session = await openSession(env, payload.accountId);
    // Always GET upstream: Adobe defines no HEAD on rendition/export routes.
    const upstream = await lrFetchRetry401(env, session, payload.targetPath, { method: "GET" });
    if (upstream.status !== 200) {
      await upstream.body?.cancel();
      return upstream.status === 404
        ? json(404, { error: "Export not ready or expired." })
        : upstreamError(upstream.status);
    }

    // shortcut: non-ASCII filename characters become "_"; add RFC 5987 filename* if that matters.
    const filename = baseName(payload.filename, `${payload.assetId}.jpg`).replace(
      /[^A-Za-z0-9._ -]/g,
      "_",
    );
    const headers = new Headers({
      "Content-Type": upstream.headers.get("Content-Type") || "image/jpeg",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    const length = upstream.headers.get("Content-Length");
    // A decoded (Content-Encoding) body no longer matches the upstream length.
    if (length && /^\d+$/.test(length) && !upstream.headers.has("Content-Encoding")) {
      headers.set("Content-Length", length);
    }
    if (req.method === "HEAD") await upstream.body?.cancel();
    return new Response(req.method === "HEAD" ? null : upstream.body, { status: 200, headers });
  } catch (err) {
    return proxyError(err);
  }
}

export async function handleSignedUpload(
  req: Request,
  env: Env,
  token: string,
): Promise<Response> {
  if (req.method !== "PUT") {
    return json(405, { error: "Method not allowed." }, { Allow: "PUT" });
  }
  const payload = await authorize(env, token, "upload");
  if (payload instanceof Response) return payload;

  const rawLength = req.headers.get("Content-Length");
  if (rawLength === null) {
    return json(411, { error: "Content-Length is required." });
  }
  const contentLength = /^\d+$/.test(rawLength.trim()) ? Number(rawLength) : NaN;
  if (!Number.isSafeInteger(contentLength) || contentLength <= 0 || !req.body) {
    return json(400, { error: "Content-Length must be a positive integer matching a non-empty body." });
  }
  if (contentLength > MAX_UPLOAD_CHUNK_BYTES) {
    return json(413, {
      error: `Request body exceeds ${MAX_UPLOAD_CHUNK_BYTES} bytes (95 MB). Split the file and send each part with a Content-Range header ("bytes <start>-<end>/<total>"), at most ${MAX_UPLOAD_CHUNK_BYTES} bytes per request.`,
      max_chunk_bytes: MAX_UPLOAD_CHUNK_BYTES,
    });
  }
  const tooLarge = () =>
    json(413, { error: "Upload exceeds the size allowed for this link.", max_bytes: payload.maxBytes });
  if (payload.maxBytes !== undefined && contentLength > payload.maxBytes) return tooLarge();

  const requestMedia = normalizeMasterMediaType(req.headers.get("Content-Type"), {
    filename: payload.filename,
  });
  if (requestMedia === null) {
    return json(415, {
      error: "Content-Type must be image/* (excluding image/svg+xml), video/*, or application/octet-stream.",
    });
  }
  // The type pinned at mint time (already validated there) wins over the caller's header.
  const pinnedMedia =
    payload.contentType !== undefined
      ? normalizeMasterMediaType(payload.contentType, { filename: payload.filename })
      : null;
  const media = pinnedMedia ?? requestMedia;

  const rawRange = req.headers.get("Content-Range");
  let start = 0;
  let end = contentLength - 1;
  let totalBytes = contentLength;
  let firstChunk = true;
  if (rawRange !== null) {
    const match = CONTENT_RANGE_REGEX.exec(rawRange);
    const [parsedStart = NaN, parsedEnd = NaN, parsedTotal = NaN] = (match ?? []).slice(1).map(Number);
    if (
      !Number.isSafeInteger(parsedStart) ||
      !Number.isSafeInteger(parsedEnd) ||
      !Number.isSafeInteger(parsedTotal) ||
      parsedStart > parsedEnd ||
      parsedEnd >= parsedTotal ||
      parsedEnd - parsedStart + 1 !== contentLength
    ) {
      return json(400, {
        error: 'Content-Range must be "bytes <start>-<end>/<total>" and span exactly Content-Length bytes.',
      });
    }
    if (payload.maxBytes !== undefined && parsedTotal > payload.maxBytes) return tooLarge();
    start = parsedStart;
    end = parsedEnd;
    totalBytes = parsedTotal;
    firstChunk = start === 0;
  }

  try {
    const session = await openSession(env, payload.accountId);
    const partInput = {
      assetId: payload.assetId,
      totalBytes,
      start,
      end,
      expiresAt: payload.exp,
    };
    const partCheck = await session.vault.beginUploadPart(partInput);
    if (!partCheck.ok) {
      await req.body.cancel().catch(() => {});
      return uploadConflictResponse(partCheck.reason);
    }

    let rangeRecorded = false;
    try {
      // Deferred one-time creation: asset record exists only once real bytes arrive,
      // and safe retries of part 0 skip re-creating the asset once recorded.
      if (firstChunk && !partCheck.assetCreated) {
        const created = await lrFetchRetry401(
          env,
          session,
          `/v2/catalogs/${payload.catalogId}/assets/${payload.assetId}`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              "If-None-Match": "*",
            },
            body: JSON.stringify({
              subtype: media.subtype,
              payload: {
                captureDate: payload.captureDate ?? "0000-00-00T00:00:00",
                importSource: {
                  fileName: baseName(payload.filename, payload.assetId),
                  importedOnDevice: env.ADOBE_CLIENT_ID,
                  importedBy: payload.accountId,
                  importTimestamp: new Date().toISOString(),
                  ...(payload.sha256 ? { sha256: payload.sha256 } : {}),
                },
              },
            }),
          },
        );
        const staleRes = await checkStaleCatalog404(created, session);
        if (staleRes) {
          await req.body.cancel().catch(() => {});
          return staleRes;
        }
        if (!created.bodyUsed) await created.body?.cancel();
        if (created.status === 412) {
          await req.body.cancel().catch(() => {});
          return json(409, {
            status: "duplicate",
            asset_id: payload.assetId,
            message: "Asset already exists in catalog (SHA-256 duplicate).",
          });
        }
        if (!created.ok) {
          await req.body.cancel().catch(() => {});
          return upstreamError(created.status);
        }
        await session.vault.markUploadAssetCreated(payload.assetId);
      }

      // Streamed straight through (never buffered), so a 401 here cannot be retried.
      const masterHeaders: Record<string, string> = {
        "Content-Type": media.contentType,
        "Content-Length": String(contentLength),
      };
      if (rawRange !== null) masterHeaders["Content-Range"] = rawRange;
      const master = await lrFetch(env, session.token, payload.targetPath, {
        method: "PUT",
        headers: masterHeaders,
        body: req.body,
      });
      const staleMasterRes = await checkStaleCatalog404(master, session);
      if (staleMasterRes) return staleMasterRes;
      if (!master.bodyUsed) await master.body?.cancel();
      if (!master.ok) return upstreamError(master.status);

      const recorded = await session.vault.recordUploadRange(partInput);
      rangeRecorded = recorded.ok;
      if (!recorded.ok) return uploadConflictResponse(recorded.reason);
      return json(200, {
        status: "uploaded",
        asset_id: payload.assetId,
        complete: recorded.complete,
      });
    } finally {
      if (!rangeRecorded) {
        await session.vault.releaseUploadPart?.(partInput)?.catch(() => {});
      }
    }
  } catch (err) {
    return proxyError(err);
  }
}
