import {
  fromBase64Url,
  sha256Hex,
  signToken,
  toBase64Url,
  verifyToken,
  type VerifyTokenResult,
} from "../crypto/hmac.ts";
import { LIGHTROOM_API_ORIGIN, LR_HEX_ID_REGEX, type CursorPayload } from "../types.ts";

const CURSOR_DOMAIN = "lr-mcp:cursor-v1";
const CURSOR_TTL_SECONDS = 3600;

type CursorInput = Omit<CursorPayload, "v" | "exp"> & { exp?: number };
type CursorContext = Pick<CursorPayload, "accountId" | "queryHash"> & { catalogId?: string };
type CursorResult = VerifyTokenResult<CursorPayload> | {
  ok: false;
  reason: "context_mismatch" | "invalid_href";
};

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function resolveCursorHref(catalogId: string, href: string): URL {
  if (!LR_HEX_ID_REGEX.test(catalogId)) throw new Error("Invalid cursor catalog ID");
  if (!nonEmptyString(href) || href.trimStart().startsWith("//") || /[\\\x00-\x1f\x7f]/.test(href)) {
    throw new Error("Invalid cursor href");
  }

  const prefix = `/v2/catalogs/${catalogId}/`;
  let url: URL;
  try {
    url = new URL(href, `${LIGHTROOM_API_ORIGIN}${prefix}`);
  } catch {
    throw new Error("Invalid cursor href");
  }
  if (
    url.origin !== LIGHTROOM_API_ORIGIN ||
    url.username ||
    url.password ||
    !url.pathname.startsWith(prefix) ||
    // Prevent a downstream decoder from introducing additional path separators.
    /%(?:25|2f|5c)/i.test(url.pathname)
  ) {
    throw new Error("Cursor href must stay within the Lightroom catalog");
  }
  return url;
}

function isCursorPayload(payload: Partial<CursorPayload>): payload is CursorPayload {
  return (
    payload.v === 1 &&
    nonEmptyString(payload.accountId) &&
    nonEmptyString(payload.catalogId) &&
    LR_HEX_ID_REGEX.test(payload.catalogId) &&
    nonEmptyString(payload.queryHash) &&
    nonEmptyString(payload.currentHref) &&
    (payload.nextHref === null || nonEmptyString(payload.nextHref)) &&
    (payload.resumeAfterAssetId === null || nonEmptyString(payload.resumeAfterAssetId)) &&
    (payload.direction === "asc" || payload.direction === "desc" || payload.direction === "custom") &&
    Number.isSafeInteger(payload.exp)
  );
}

function validateHrefs(payload: CursorPayload): void {
  resolveCursorHref(payload.catalogId, payload.currentHref);
  if (payload.nextHref !== null) resolveCursorHref(payload.catalogId, payload.nextHref);
}

export async function signCursor(secret: string, input: CursorInput): Promise<string> {
  const payload: CursorPayload = {
    ...input,
    v: 1,
    exp: input.exp ?? Math.floor(Date.now() / 1000) + CURSOR_TTL_SECONDS,
  };
  if (!isCursorPayload(payload)) throw new Error("Invalid cursor payload");
  validateHrefs(payload);
  return signToken(secret, CURSOR_DOMAIN, payload);
}

export async function verifyCursor(
  secret: string,
  token: string,
  expected: CursorContext,
  nowSeconds?: number,
): Promise<CursorResult> {
  const result = await verifyToken<CursorPayload>(secret, CURSOR_DOMAIN, token, nowSeconds);
  if (!result.ok) return result;

  // Require canonical base64url, including the unused bits of the last signature character.
  const signature = token.slice(token.indexOf(".") + 1);
  const signatureBytes = fromBase64Url(signature);
  if (!signatureBytes || toBase64Url(signatureBytes) !== signature) {
    return { ok: false, reason: "invalid_signature" };
  }

  const { payload } = result;
  if (!isCursorPayload(payload)) return { ok: false, reason: "malformed" };
  if (
    payload.accountId !== expected.accountId ||
    payload.queryHash !== expected.queryHash ||
    (expected.catalogId !== undefined && payload.catalogId !== expected.catalogId)
  ) {
    return { ok: false, reason: "context_mismatch" };
  }
  try {
    validateHrefs(payload);
  } catch {
    return { ok: false, reason: "invalid_href" };
  }
  return result;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

function sortedJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${sortedJson(value[key])}`);
  return `{${entries.join(",")}}`;
}

export async function computeQueryHash(params: unknown): Promise<string> {
  const json = JSON.stringify(params, (_key, value: unknown) =>
    Array.isArray(value) ? value.filter(item => item !== undefined) : value);
  const value = JSON.parse(json ?? "null") as JsonValue;
  return sha256Hex(sortedJson(value));
}
