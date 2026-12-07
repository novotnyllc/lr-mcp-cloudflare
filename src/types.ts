import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

// ---------------------------------------------------------------------------
// Shared Constants
// ---------------------------------------------------------------------------

export const ADOBE_SCOPES =
  "AdobeID,openid,lr_partner_apis,lr_partner_rendition_apis,offline_access";

export const ADOBE_IMS_ORIGIN = "https://ims-na1.adobelogin.com";
export const LIGHTROOM_API_ORIGIN = "https://lr.adobe.io";

export const LR_HEX_ID_REGEX = /^[a-fA-F0-9]{32}$/;
export const LR_EXPORT_ID_REGEX = /^[A-Za-z0-9._-]+$/;

// ---------------------------------------------------------------------------
// HKDF Domain Separation
// ---------------------------------------------------------------------------

export type HmacDomainInfo =
  | "lr-mcp:cursor-v1"
  | "lr-mcp:transfer-v1"
  | "lr-mcp:export-v1";

// ---------------------------------------------------------------------------
// Token Vault & Durable Object RPC Contract
// ---------------------------------------------------------------------------

export interface AdobeTokenRecord {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type?: string;
  obtained_at: number;
  reauth_required?: boolean;
}

export type SessionCheckResult =
  | { status: "ok" }
  | { status: "reauth_required"; reason: string }
  | { status: "temporarily_unavailable"; retryAfter?: number; reason: string };

export type UploadSessionConflictReason =
  | "already_completed"
  | "total_bytes_mismatch"
  | "overlapping_range";

export interface UploadPartInput {
  assetId: string;
  totalBytes: number;
  start: number;
  end: number;
  expiresAt: number;
}

export type BeginUploadPartResult =
  | { ok: true; assetCreated: boolean }
  | { ok: false; reason: UploadSessionConflictReason; expectedTotalBytes?: number };

export type RecordUploadRangeResult =
  | { ok: true; complete: boolean }
  | { ok: false; reason: UploadSessionConflictReason; expectedTotalBytes?: number };

export interface LrVaultRpc extends Rpc.DurableObjectBranded {
  putTokens(tokens: AdobeTokenRecord): Promise<void>;
  getAccessToken(opts?: { forceRefreshStaleToken?: string }): Promise<string>;
  checkOrRefreshSession(): Promise<SessionCheckResult>;
  markReauthRequired(reason?: string): Promise<void>;
  getCachedValue<T = unknown>(key: string): Promise<T | null>;
  setCachedValue(
    key: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<void>;
  invalidateAlbumCaches(): Promise<void>;
  invalidateCatalog(): Promise<void>;
  beginUploadPart(input: UploadPartInput): Promise<BeginUploadPartResult>;
  releaseUploadPart(input: UploadPartInput): Promise<void>;
  markUploadAssetCreated(assetId: string): Promise<void>;
  recordUploadRange(input: UploadPartInput): Promise<RecordUploadRangeResult>;
}

// ---------------------------------------------------------------------------
// Worker Environment & OAuth Props
// ---------------------------------------------------------------------------

export interface Env {
  LR_VAULT: DurableObjectNamespace<LrVaultRpc>;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  ADOBE_CLIENT_ID: string;
  ADOBE_CLIENT_SECRET: string;
  ALLOWED_EMAILS: string;
  PUBLIC_ORIGIN: string;
}

export interface Props {
  /** Raw Adobe account.id passed to LR_VAULT.idFromName (distinct from colon-sanitized OAuth userId). */
  accountId: string;
  email: string;
  /** Unix timestamp (seconds) when the OAuth grant was created; enforces 365-day absolute lifetime cap. */
  grantCreatedAt: number;
}

// ---------------------------------------------------------------------------
// Shared Error Classes
// ---------------------------------------------------------------------------

export const ADOBE_REAUTH_REQUIRED_CODE = "ADOBE_REAUTH_REQUIRED" as const;

export class AdobeReauthRequiredError extends Error {
  override readonly name = "AdobeReauthRequiredError";
  readonly code = ADOBE_REAUTH_REQUIRED_CODE;

  constructor(
    message = "Adobe session expired or revoked. Please re-authenticate with Lightroom.",
    options?: ErrorOptions,
  ) {
    const prefixed = message.includes(ADOBE_REAUTH_REQUIRED_CODE)
      ? message
      : `[${ADOBE_REAUTH_REQUIRED_CODE}] ${message}`;
    super(prefixed, options);
  }
}

/**
 * Detects `AdobeReauthRequiredError` both in-process and across Cloudflare
 * Durable Object RPC boundaries where custom error prototypes are not preserved.
 */
export function isAdobeReauthRequiredError(err: unknown): boolean {
  if (err instanceof AdobeReauthRequiredError) return true;
  if (typeof err !== "object" || err === null) return false;
  const candidate = err as { name?: unknown; code?: unknown; message?: unknown };
  if (candidate.code === ADOBE_REAUTH_REQUIRED_CODE) return true;
  if (candidate.name === "AdobeReauthRequiredError") return true;
  if (
    typeof candidate.message === "string" &&
    candidate.message.includes(ADOBE_REAUTH_REQUIRED_CODE)
  ) {
    return true;
  }
  return false;
}

export interface LrApiErrorOptions {
  status: number;
  retryable?: boolean;
  subtype?: string;
  errors?: Record<string, unknown>;
  retryAfterSeconds?: number;
  cause?: unknown;
}

export class LrApiError extends Error {
  override readonly name = "LrApiError";
  readonly status: number;
  readonly retryable: boolean;
  readonly subtype?: string;
  readonly errors?: Record<string, unknown>;
  readonly retryAfterSeconds?: number;

  constructor(message: string, options: LrApiErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.status = options.status;
    this.retryable =
      options.retryable ??
      (options.status === 429 ||
        options.status === 502 ||
        options.status === 503 ||
        options.status === 504);
    this.subtype = options.subtype;
    this.errors = options.errors;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

// ---------------------------------------------------------------------------
// Normalized Lightroom Partner API v2 Models
// ---------------------------------------------------------------------------

export interface AccountInfo {
  id: string;
  email: string;
  fullName: string | null;
  firstName: string | null;
  lastName: string | null;
  country: string | null;
  type: string | null;
  entitlementStatus: string | null;
  storageLimitBytes: number | null;
  storageUsedBytes: number | null;
  storageAvailableBytes: number | null;
}

export interface CatalogInfo {
  id: string;
  type: string | null;
  subtype: string | null;
  name: string | null;
  created: string | null;
  updated: string | null;
  assetCount: number | null;
  albumCount: number | null;
}

export type AlbumSubtype =
  | "collection"
  | "collection_set"
  | "project"
  | "project_set";

export type AlbumSortOrder =
  | "captureDateAsc"
  | "captureDateDesc"
  | "customAsc"
  | (string & {});

export interface AlbumPublishInfo {
  serviceId?: string;
  remoteId?: string;
  remoteHref?: string;
}

export interface AlbumInfo {
  id: string;
  name: string | null;
  parentId: string | null;
  subtype: AlbumSubtype | (string & {}) | null;
  sortOrder: AlbumSortOrder;
  created: string | null;
  updated: string | null;
  coverAssetId: string | null;
  assetCount?: number | null;
  publishInfo?: AlbumPublishInfo | null;
}

export interface AssetLocation {
  latitude: number | null;
  longitude: number | null;
  city: string | null;
  state: string | null;
  country: string | null;
  sublocation: string | null;
}

export interface RenditionStatus {
  available: boolean;
  invalid?: boolean;
  href?: string;
}

export interface DevelopSettings {
  summary: Record<string, string | number | boolean | null>;
  groups?: Record<string, Record<string, unknown>>;
  rawXml?: string;
  hasCrop?: boolean;
  hasLocalAdjustments?: boolean;
}

export interface AssetSummary {
  id: string;
  subtype: string | null;
  fileName: string | null;
  captured: string | null;
  rating: number | null;
  flag: "pick" | "reject" | "unflagged" | (string & {}) | null;
  camera: string | null;
  lens: string | null;
  iso: number | null;
  fnumber: number | null;
  shutter: string | null;
  exposureTime: number | null;
  focalLength: number | null;
  originalSize: [number, number] | null;
  croppedSize: [number, number] | null;
  orientation: number | null;
  gps: [number, number] | null;
  location: AssetLocation | null;
  title: string | null;
  caption: string | null;
  keywords: string[];
  edited: string | null;
  durationSeconds: number | null;
  fileSizeBytes: number | null;
  sha256: string | null;
  order?: string | null;
}

export interface AssetDetail extends AssetSummary {
  created: string | null;
  updated: string | null;
  importTimestamp: string | null;
  contentType: string | null;
  renditions: Record<string, RenditionStatus>;
  develop?: DevelopSettings | null;
}

export interface PresetInfo {
  id: string;
  subtype: "preset" | "profile" | (string & {});
  name: string | null;
  group: string | null;
  favorite: boolean;
  created: string | null;
  updated: string | null;
}

export interface PaginatedResult<T> {
  items: T[];
  totalReturned: number;
  nextCursor: string | null;
  hasMore: boolean;
  truncatedByBudget?: boolean;
  pagesScanned?: number;
}

export interface ListPhotosFilter {
  albumId?: string;
  capturedAfter?: string;
  capturedBefore?: string;
  includeUndated?: boolean;
  subtype?: "image" | "video" | "all";
  keyword?: string;
  text?: string;
  hasGps?: boolean;
  locationText?: string;
  orientation?: "landscape" | "portrait" | "square";
  minRating?: number;
  maxRating?: number;
  unrated?: boolean;
  flag?: "pick" | "reject" | "unflagged";
  hourFrom?: number;
  hourTo?: number;
  minFnumber?: number;
  maxFnumber?: number;
  camera?: string;
  lens?: string;
  edited?: boolean;
  sort?: "captureDateAsc" | "captureDateDesc" | "customAsc";
  limit?: number;
  cursor?: string;
}

export interface ProjectAlbumCreateInput {
  name: string;
  subtype: "project" | "project_set";
  parentId?: string;
  serviceId?: string;
  remoteId?: string;
  remoteHref?: string;
}

export interface ProjectAlbumUpdateInput {
  albumId: string;
  name?: string;
  parentId?: string | null;
  coverAssetId?: string | null;
  serviceId?: string;
  remoteId?: string;
  remoteHref?: string;
}

export interface AddToAlbumResult {
  albumId: string;
  requestedCount: number;
  addedIds: string[];
  duplicateIds: string[];
  failed: Array<{ assetId: string; status: number; reason: string }>;
  coverAssetId?: string | null;
}

export interface DeleteAlbumResult {
  albumId: string;
  deleted: boolean;
  alreadyAbsent: boolean;
  deletedChildAlbums: boolean;
}

export type ExportKind = "2560" | "fullsize" | "c2pa_export";

export interface ExportRequestInput {
  assetId: string;
  kind: ExportKind;
  longSide?: number;
  gainMap?: boolean;
  c2paSettings?: {
    includeActions?: boolean;
    includeAuthor?: boolean;
    authorName?: string;
  };
}

export interface ExportStatusResult {
  status: "ready" | "pending" | "unentitled" | "unsupported";
  assetId: string;
  kind: ExportKind;
  exportHandle?: string;
  downloadUrl?: string;
  expiresAt?: number;
  message: string;
}

export interface ImportPhotoInput {
  mode: "source_url" | "upload_session";
  sourceUrl?: string;
  filename: string;
  contentType?: string;
  captureDate?: string;
  sha256?: string;
  maxBytes?: number;
  albumId?: string;
}

export interface ImportPhotoResult {
  status: "imported" | "duplicate" | "upload_ready" | "rejected";
  assetId?: string;
  existingAssetId?: string;
  uploadUrl?: string;
  expiresAt?: number;
  maxChunkBytes?: number;
  bytesUploaded?: number;
  sha256?: string;
  message: string;
}

// ---------------------------------------------------------------------------
// Edge-Verified Signed Token Payloads
// ---------------------------------------------------------------------------

export interface CursorPayload {
  v: 1;
  accountId: string;
  catalogId: string;
  queryHash: string;
  currentHref: string;
  nextHref: string | null;
  resumeAfterAssetId: string | null;
  direction: "asc" | "desc" | "custom";
  exp: number;
}

export interface TransferTokenPayload {
  v: 1;
  kind: "download" | "upload";
  accountId: string;
  email: string;
  catalogId: string;
  assetId: string;
  targetPath: string;
  filename?: string;
  contentType?: string;
  captureDate?: string;
  sha256?: string;
  maxBytes?: number;
  exp: number;
}

export interface ExportHandlePayload {
  v: 1;
  accountId: string;
  catalogId: string;
  assetId: string;
  kind: ExportKind;
  targetPath: string;
  filename?: string;
  exp: number;
}
