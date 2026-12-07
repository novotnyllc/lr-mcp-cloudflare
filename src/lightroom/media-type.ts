/**
 * Shared Adobe Lightroom Partner API v2 media-type validation/normalization
 * and wire error-body classifiers used by both `LightroomClient` and `/upload/:token`.
 */

const RAW_EXTENSION_REGEX =
  /\.(?:arw|cr2|cr3|dng|erf|iiq|nef|nrw|orf|pef|raf|raw|rw2|srw)$/i;
const VIDEO_EXTENSION_REGEX =
  /\.(?:3gp|avi|m2ts|m4v|mkv|mov|mp4|mpeg|mpg|mts|webm|wmv)$/i;
const IMAGE_EXTENSION_REGEX =
  /\.(?:avif|bmp|gif|heic|heif|jpe?g|png|psd|tiff?|webp)$/i;

const STANDARD_MEDIA_TYPE_REGEX = /^(?:image|video)\/[a-z0-9][a-z0-9.+-]*$/;

export interface NormalizedMasterMediaType {
  contentType: string;
  subtype: "image" | "video";
}

/**
 * Validates and normalizes a Lightroom master upload media type consistently
 * across `import_photo` (`source_url` & `upload_session`) and `PUT /upload/:token`.
 *
 * - Rejects `image/svg+xml` and all non-media types on every path.
 * - Preserves Adobe's documented `application/octet-stream;video` marker as `subtype: "video"`.
 * - Maps Camera Raw masters to `application/octet-stream` (`subtype: "image"`).
 * - When `requireExtensionForOctetStream` is true (used for `source_url`), bare
 *   `application/octet-stream` requires a recognized image/RAW or video filename extension.
 */
export function normalizeMasterMediaType(
  rawContentType: string | null | undefined,
  opts: { filename?: string; requireExtensionForOctetStream?: boolean } = {},
): NormalizedMasterMediaType | null {
  if (typeof rawContentType !== "string") return null;
  const parts = rawContentType
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  const baseType = (parts[0] ?? "").toLowerCase();
  if (!baseType) return null;

  // SVG is never a valid Lightroom master format.
  if (baseType === "image/svg+xml") return null;

  const params = parts.slice(1).map((p) => p.toLowerCase());
  const hasVideoParam = params.includes("video");
  const filename = opts.filename ?? "";
  const isRawFile = filename ? RAW_EXTENSION_REGEX.test(filename) : false;
  const isVideoFile = filename ? VIDEO_EXTENSION_REGEX.test(filename) : false;
  const isImageFile = isRawFile || (filename ? IMAGE_EXTENSION_REGEX.test(filename) : false);

  if (baseType === "application/octet-stream") {
    if (hasVideoParam) {
      return { contentType: "application/octet-stream;video", subtype: "video" };
    }
    if (isVideoFile) {
      return { contentType: "application/octet-stream;video", subtype: "video" };
    }
    if (opts.requireExtensionForOctetStream && !isImageFile) {
      return null;
    }
    if (filename && /\.jpe?g$/i.test(filename)) {
      return { contentType: "image/jpeg", subtype: "image" };
    }
    return { contentType: "application/octet-stream", subtype: "image" };
  }

  if (!STANDARD_MEDIA_TYPE_REGEX.test(baseType)) {
    return null;
  }

  if (baseType.startsWith("video/")) {
    return { contentType: baseType, subtype: "video" };
  }

  // image/*
  if (isRawFile) {
    return { contentType: "application/octet-stream", subtype: "image" };
  }
  return { contentType: baseType, subtype: "image" };
}

/**
 * Matches Adobe Lightroom's stale-catalog 404 body:
 * - Documented wire format: `{ code: 1000, errors: { catalog: ... } }`
 * - Legacy/example label format: `{ subtype: "ResourceNotFoundError", errors: { catalog: ... } }`
 */
export function isStaleCatalogNotFoundBody(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const candidate = body as {
    code?: unknown;
    subtype?: unknown;
    errors?: Record<string, unknown>;
  };
  const hasCatalogError =
    typeof candidate.errors === "object" &&
    candidate.errors !== null &&
    Object.hasOwn(candidate.errors, "catalog") &&
    Boolean(candidate.errors.catalog);
  if (!hasCatalogError) return false;
  return candidate.code === 1000 || candidate.subtype === "ResourceNotFoundError";
}

/**
 * Matches Adobe Lightroom's documented expired-token 403 body (`error_code: "4300"` or `4300`).
 */
export function isExpiredToken403Body(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const candidate = body as { error_code?: unknown };
  return candidate.error_code === "4300" || candidate.error_code === 4300;
}

/**
 * Matches Adobe Lightroom's asset-not-found 404 body (`errors.asset` truthy).
 */
export function isAssetNotFoundBody(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const candidate = body as { errors?: Record<string, unknown> };
  return (
    typeof candidate.errors === "object" &&
    candidate.errors !== null &&
    Object.hasOwn(candidate.errors, "asset") &&
    Boolean(candidate.errors.asset)
  );
}
