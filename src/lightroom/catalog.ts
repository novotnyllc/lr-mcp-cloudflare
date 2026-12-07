import type {
  AccountInfo,
  AlbumInfo,
  AlbumSortOrder,
  AssetDetail,
  AssetLocation,
  AssetSummary,
  CatalogInfo,
  DevelopSettings,
  ListPhotosFilter,
  PresetInfo,
  RenditionStatus,
} from "../types.ts";

type Resource = Record<string, unknown>;
type AccountOptions = { accountId?: string };

function isRecord(value: unknown): value is Resource {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Resource {
  return isRecord(value) ? value : {};
}

function string(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function resourceId(raw: Resource, type: string, fallback?: string): string {
  const id = string(raw.id) || fallback;
  if (!id) throw new TypeError(`Invalid Lightroom ${type} resource: no string id.`);
  return id;
}

export function accountInfo(raw: unknown): AccountInfo {
  const account = record(raw);
  const entitlement = record(account.entitlement);
  const storage = record(entitlement.storage);
  const storageLimitBytes = number(storage.limit);
  const storageUsedBytes = number(storage.used);
  return {
    id: resourceId(account, "account"),
    email: string(account.email) ?? "",
    fullName: string(account.full_name),
    firstName: string(account.first_name),
    lastName: string(account.last_name),
    country: string(account.country),
    type: string(account.type),
    entitlementStatus: string(entitlement.status),
    storageLimitBytes,
    storageUsedBytes,
    storageAvailableBytes: storageLimitBytes === null || storageUsedBytes === null
      ? null
      : storageLimitBytes - storageUsedBytes,
  };
}

export function catalogInfo(raw: unknown): CatalogInfo {
  const catalog = record(raw);
  const payload = record(catalog.payload);
  return {
    id: resourceId(catalog, "catalog"),
    type: string(catalog.type),
    subtype: string(catalog.subtype),
    name: string(payload.name),
    created: string(catalog.created) ?? string(payload.userCreated),
    updated: string(catalog.updated) ?? string(payload.userUpdated),
    assetCount: number(payload.assetCount) ?? number(catalog.assetCount),
    albumCount: number(payload.albumCount) ?? number(catalog.albumCount),
  };
}

export function albumInfo(raw: unknown, fallbackId?: string): AlbumInfo {
  const album = record(raw);
  const payload = record(album.payload);
  const publish = record(payload.publishInfo);
  const remoteLinks = record(publish.remoteLinks);
  const serviceId = string(album.serviceId) ?? string(publish.serviceId) ?? string(payload.serviceId);
  const remoteId = string(publish.remoteId);
  const remoteHref = string(publish.remoteHref)
    ?? string(record(remoteLinks.view).href)
    ?? string(record(remoteLinks.edit).href);
  return {
    id: resourceId(album, "album", fallbackId),
    name: string(payload.name),
    parentId: string(record(payload.parent).id),
    subtype: string(album.subtype),
    sortOrder: string(payload.assetSortOrder) || "captureDateAsc",
    created: string(album.created) ?? string(payload.userCreated),
    updated: string(album.updated) ?? string(payload.userUpdated),
    coverAssetId: string(record(payload.cover).id) ?? string(payload.coverAssetId),
    assetCount: number(payload.assetCount) ?? number(album.assetCount),
    publishInfo: serviceId || remoteId || remoteHref
      ? {
          ...(serviceId !== null && { serviceId }),
          ...(remoteId !== null && { remoteId }),
          ...(remoteHref !== null && { remoteHref }),
        }
      : null,
  };
}

function localizedText(value: unknown, depth = 0): string | null {
  const item = Array.isArray(value) ? value[0] : value;
  if (typeof item === "string") return item.trim() || null;
  if (depth >= 2) return null;
  const fields = record(item);
  const primary = string(fields["x-default"])?.trim();
  if (primary) return primary;
  for (const field of Object.values(fields)) {
    const alternative = localizedText(field, depth + 1);
    if (alternative) return alternative;
  }
  return null;
}

export function presetInfo(raw: unknown, options: AccountOptions = {}): PresetInfo {
  const preset = record(raw);
  const payload = record(preset.payload);
  const favorites = record(preset.favorites ?? payload.favorites);
  const ownFavorite = options.accountId !== undefined && Object.hasOwn(favorites, options.accountId)
    ? favorites[options.accountId]
    : undefined;
  const favorite = preset.favorite ?? payload.favorite;
  return {
    id: resourceId(preset, "preset"),
    subtype: string(preset.subtype) ?? "preset",
    name: localizedText(payload.name ?? preset.name),
    group: localizedText(payload.group ?? preset.group),
    favorite: typeof favorite === "boolean"
      ? favorite
      : options.accountId !== undefined
        ? Boolean(ownFavorite)
        : Object.values(favorites).some(Boolean),
    created: string(preset.created) ?? string(payload.userCreated),
    updated: string(preset.updated) ?? string(payload.userUpdated),
  };
}

function rationalPair(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const numerator = number(value[0]);
  const denominator = number(value[1]);
  return numerator !== null && denominator !== null && denominator !== 0
    ? [numerator, denominator]
    : null;
}

function rational(value: unknown): number | null {
  const pair = rationalPair(value);
  return pair ? number(pair[0] / pair[1]) : number(value);
}

function shutter(value: unknown): { seconds: number | null; label: string | null } {
  const pair = rationalPair(value);
  const seconds = pair ? number(pair[0] / pair[1]) : number(value);
  if (seconds === null) return { seconds, label: string(value) };
  const label = pair && seconds > 0 && seconds < 1
    ? `${pair[0]}/${pair[1]}`
    : `${pair ? Number(seconds.toPrecision(6)) : seconds}s`;
  return { seconds, label };
}

function iso(value: unknown): number | null {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && /^\d+$/.test(first)
    ? number(Number(first))
    : number(first);
}

function dimensions(width: unknown, height: unknown): [number, number] | null {
  const w = number(width);
  const h = number(height);
  return w !== null && h !== null && w > 0 && h > 0 ? [w, h] : null;
}

function keywords(value: unknown): string[] {
  const tags = record(value);
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? [value]
      : Object.keys(tags).filter((key) => Boolean(tags[key]));
  return values.map((entry) => localizedText(entry)).filter((entry) => entry !== null);
}

function latestEntry(source: unknown, key: "flag" | "rating", accountId?: string): unknown {
  const values = record(source);
  const own = accountId !== undefined && Object.hasOwn(values, accountId)
    ? values[accountId]
    : undefined;
  if (isRecord(own)) return own[key];
  let latest: Resource | undefined;
  for (const entry of Array.isArray(source) ? source : Object.values(values)) {
    if (!isRecord(entry)) continue;
    if (!latest || (string(entry.date) ?? "") > (string(latest.date) ?? "")) {
      latest = entry;
    }
  }
  return latest?.[key];
}

function flag(value: unknown): AssetSummary["flag"] {
  switch (string(value)?.trim().toLowerCase()) {
    case "pick":
    case "picked":
      return "pick";
    case "reject":
    case "rejected":
      return "reject";
    case "unflagged":
    case "none":
      return "unflagged";
    default:
      return null;
  }
}

function cameraName(makeValue: unknown, modelValue: unknown): string | null {
  const make = string(makeValue)?.trim();
  const model = string(modelValue)?.trim();
  if (!make || !model) return model || make || null;
  const modelPrefix = model.slice(0, make.length);
  const separator = model[make.length];
  return modelPrefix.toLowerCase() === make.toLowerCase() && (!separator || /[\s_-]/.test(separator))
    ? model
    : `${make} ${model}`;
}

function assetResource(raw: unknown): Resource {
  return record(record(raw).asset ?? raw);
}

function editTimestamp(payload: Resource): string | null {
  return string(record(payload.develop).userUpdated)
    || string(payload.userUpdated)
    || string(payload.changedAtTime)
    || null;
}

export function assetEdited(raw: unknown): string | null {
  return editTimestamp(record(assetResource(raw).payload));
}

function validCapture(value: unknown): string | null {
  const captured = string(value);
  return captured && !captured.startsWith("0000-00-00") ? captured : null;
}

function timestampAfter(value: string, baseline: string): boolean {
  // Treat zone-free timestamps consistently in Workers and local consumers.
  const localTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/;
  const time = Date.parse(localTime.test(value) ? value + "Z" : value);
  const start = Date.parse(localTime.test(baseline) ? baseline + "Z" : baseline);
  return Number.isFinite(time) && Number.isFinite(start) ? time > start : value > baseline;
}

export function isAssetEdited(rawOrSummary: unknown): boolean {
  const asset = assetResource(rawOrSummary);
  const payload = record(asset.payload);
  const develop = record(payload.develop);
  const developUpdated = string(develop.userUpdated);
  const edited = editTimestamp(payload) ?? string(asset.edited);
  if (!edited) return false;
  const baseline = (developUpdated ? string(develop.userCreated) : null)
    || string(payload.userCreated)
    || string(asset.created)
    || validCapture(payload.captureDate ?? asset.captured);
  return baseline ? timestampAfter(edited, baseline) : true;
}

function assetLocation(payload: Resource, xmp: Resource): (AssetLocation & { altitude?: number }) | null {
  const location = record(payload.location);
  const photoshop = record(xmp.photoshop);
  const iptc = record(xmp.iptc ?? xmp.iptcCore ?? xmp.Iptc4xmpCore);
  const exif = record(xmp.exif);
  const altitude = rational(location.altitude) ?? rational(exif.GPSAltitude);
  const info = {
    latitude: rational(location.latitude) ?? rational(exif.GPSLatitude),
    longitude: rational(location.longitude) ?? rational(exif.GPSLongitude),
    city: localizedText(location.city ?? photoshop.City ?? iptc.City),
    state: localizedText(location.state ?? location.province ?? photoshop.State ?? iptc.ProvinceState),
    country: localizedText(location.country ?? photoshop.Country ?? iptc.CountryName),
    sublocation: localizedText(location.sublocation ?? location.subLocation ?? iptc.Location ?? iptc.Sublocation),
  };
  if (altitude === null && Object.values(info).every((value) => value === null)) return null;
  return altitude === null ? info : { ...info, altitude };
}

function orderString(value: unknown): string | null {
  return string(value) ?? (number(value) !== null ? String(value) : null);
}

export function assetSummary(raw: unknown, options: AccountOptions = {}): AssetSummary {
  const wrapper = record(raw);
  const asset = assetResource(raw);
  const payload = record(asset.payload);
  const imported = record(payload.importSource);
  const develop = record(payload.develop);
  const xmp = record(payload.xmp);
  const exif = record(xmp.exif);
  const tiff = record(xmp.tiff);
  const dc = record(xmp.dc);
  const location = assetLocation(payload, xmp);
  const exposure = shutter(exif.ExposureTime);
  const rating = number(latestEntry(payload.ratings, "rating", options.accountId));
  const subtype = string(asset.subtype);
  return {
    id: resourceId(asset, "asset"),
    subtype,
    fileName: string(imported.fileName),
    captured: validCapture(payload.captureDate),
    rating: rating !== null && Number.isInteger(rating) && rating >= 0 && rating <= 5 ? rating : null,
    flag: flag(latestEntry(payload.reviews, "flag", options.accountId)),
    camera: cameraName(tiff.Make ?? exif.Make, tiff.Model ?? exif.Model),
    lens: string(record(xmp.aux).Lens) ?? string(exif.LensModel),
    iso: iso(exif.ISOSpeedRatings ?? exif.PhotographicSensitivity),
    fnumber: rational(exif.FNumber),
    shutter: exposure.label,
    exposureTime: exposure.seconds,
    focalLength: rational(exif.FocalLength),
    originalSize: dimensions(imported.originalWidth, imported.originalHeight),
    croppedSize: dimensions(develop.croppedWidth, develop.croppedHeight),
    orientation: number(develop.userOrientation) ?? number(tiff.Orientation) ?? number(exif.Orientation),
    gps: location && location.latitude !== null && location.longitude !== null
      ? [location.latitude, location.longitude]
      : null,
    location,
    title: localizedText(dc.title),
    caption: localizedText(dc.description),
    keywords: keywords(dc.subject),
    edited: editTimestamp(payload),
    durationSeconds: subtype === "video"
      ? rational(record(payload.video).duration) ?? rational(imported.duration) ?? rational(payload.duration)
      : null,
    fileSizeBytes: number(imported.fileSize),
    sha256: string(imported.sha256),
    order: orderString(record(wrapper.payload).order ?? wrapper.order ?? payload.order),
  };
}

function renditionLinks(links: unknown): Record<string, RenditionStatus> {
  const result: Array<[string, RenditionStatus]> = [];
  for (const [rel, value] of Object.entries(record(links))) {
    const kind = /^\/rels\/rendition_type\/([^/]+)$/.exec(rel)?.[1];
    if (!kind) continue;
    const link = record(value);
    const href = string(link.href ?? value);
    const invalid = link.invalid === true || link.invalid === "true";
    result.push([kind, {
      available: Boolean(href),
      ...(link.invalid !== undefined && { invalid }),
      ...(href && { href }),
    }]);
  }
  return Object.fromEntries(result);
}

export function assetDetail(
  raw: unknown,
  options: AccountOptions & { develop?: DevelopSettings | null } = {},
): AssetDetail {
  const asset = assetResource(raw);
  const payload = record(asset.payload);
  const imported = record(payload.importSource);
  return {
    ...assetSummary(raw, options),
    created: string(asset.created) ?? string(payload.userCreated),
    updated: string(asset.updated) ?? string(payload.userUpdated),
    importTimestamp: string(imported.importTimestamp),
    contentType: string(imported.contentType) ?? string(payload.contentType) ?? string(asset.contentType),
    renditions: renditionLinks(asset.links),
    ...(options.develop !== undefined && { develop: options.develop }),
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function sortAlbumAssets<T>(items: readonly T[], sortOrder: AlbumSortOrder): T[] {
  return items.map((item) => {
    const wrapper = record(item);
    const payload = record(assetResource(item).payload);
    return {
      item,
      captured: validCapture(payload.captureDate ?? wrapper.captured) ?? "",
      order: orderString(record(wrapper.payload).order ?? wrapper.order ?? payload.order),
    };
  }).sort((left, right) => {
    if (sortOrder === "customAsc" && left.order !== right.order) {
      if (left.order === null) return 1;
      if (right.order === null) return -1;
      return compareText(left.order, right.order);
    }
    const captureOrder = compareText(left.captured, right.captured);
    return sortOrder === "captureDateDesc" ? -captureOrder : captureOrder;
  }).map(({ item }) => item);
}

export type ListPhotosFilterInput = ListPhotosFilter & {
  album_id?: string;
  captured_after?: string;
  captured_before?: string;
  include_undated?: boolean;
  has_gps?: boolean;
  location?: string;
  min_rating?: number;
  max_rating?: number;
  hour_from?: number;
  hour_to?: number;
  min_fnumber?: number;
  max_fnumber?: number;
};

export function normalizePhotoFilter(filter: ListPhotosFilterInput): ListPhotosFilter {
  const {
    album_id, captured_after, captured_before, include_undated, has_gps, location,
    min_rating, max_rating, hour_from, hour_to, min_fnumber, max_fnumber, ...canonical
  } = filter;
  return {
    ...canonical,
    albumId: canonical.albumId ?? album_id,
    capturedAfter: canonical.capturedAfter ?? captured_after,
    capturedBefore: canonical.capturedBefore ?? captured_before,
    includeUndated: canonical.includeUndated ?? include_undated,
    hasGps: canonical.hasGps ?? has_gps,
    locationText: canonical.locationText ?? location,
    minRating: canonical.minRating ?? min_rating,
    maxRating: canonical.maxRating ?? max_rating,
    hourFrom: canonical.hourFrom ?? hour_from,
    hourTo: canonical.hourTo ?? hour_to,
    minFnumber: canonical.minFnumber ?? min_fnumber,
    maxFnumber: canonical.maxFnumber ?? max_fnumber,
  };
}

function contains(value: string | null | undefined, term: string): boolean {
  return value?.toLowerCase().includes(term.toLowerCase()) ?? false;
}

function displayOrientation(summary: AssetSummary): ListPhotosFilter["orientation"] {
  const size = summary.croppedSize ?? summary.originalSize;
  if (!size) return undefined;
  let [width, height] = size;
  if (summary.orientation !== null && summary.orientation >= 5 && summary.orientation <= 8) {
    [width, height] = [height, width];
  }
  return width === height ? "square" : width > height ? "landscape" : "portrait";
}

function captureBound(value: string, endOfDay: boolean): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? value + (endOfDay ? "T23:59:59" : "T00:00:00")
    : value.slice(0, 19);
}

export function matchesPhotoFilter(
  summary: AssetSummary,
  detailOrRaw: Resource | AssetDetail | null | undefined,
  filter: ListPhotosFilterInput,
): boolean {
  const albumId = filter.albumId ?? filter.album_id;
  // The client scopes album requests upstream. When membership identifies the album,
  // also check it here so callers can filter mixed sets of album assets.
  if (albumId) {
    const entry = record(detailOrRaw);
    const membership = record(entry.payload);
    const actualAlbumId = string(entry.albumId ?? membership.albumId ?? record(membership.album).id);
    if (actualAlbumId !== null && actualAlbumId !== albumId) return false;
  }
  if (filter.subtype && filter.subtype !== "all" && summary.subtype !== filter.subtype) return false;

  const capturedAfter = filter.capturedAfter ?? filter.captured_after;
  const capturedBefore = filter.capturedBefore ?? filter.captured_before;
  const includeUndated = filter.includeUndated ?? filter.include_undated;
  const captured = validCapture(summary.captured)?.slice(0, 19);
  if (captured) {
    if (capturedAfter && captured < captureBound(capturedAfter, false)) return false;
    if (capturedBefore && captured > captureBound(capturedBefore, true)) return false;
  } else if (includeUndated !== true && (includeUndated === false || capturedAfter || capturedBefore)) {
    return false;
  }

  const hourFrom = filter.hourFrom ?? filter.hour_from;
  const hourTo = filter.hourTo ?? filter.hour_to;
  if (hourFrom !== undefined || hourTo !== undefined) {
    const hourText = captured && /T(\d\d):/.exec(captured)?.[1];
    if (!hourText) return false;
    const hour = Number(hourText);
    if (hour > 23) return false;
    const from = hourFrom ?? 0;
    const to = hourTo ?? 23;
    if (from <= to ? hour < from || hour > to : hour < from && hour > to) return false;
  }

  const hasGps = filter.hasGps ?? filter.has_gps;
  if (hasGps !== undefined && Boolean(summary.gps) !== hasGps) return false;
  const locationText = filter.locationText ?? filter.location;
  if (locationText) {
    const location = summary.location;
    if (!location || !contains(
      [location.sublocation, location.city, location.state, location.country].filter(Boolean).join(" "),
      locationText,
    )) return false;
  }
  if (filter.orientation && displayOrientation(summary) !== filter.orientation) return false;
  const keyword = filter.keyword?.toLowerCase();
  if (keyword && !summary.keywords.some((word) => word.toLowerCase() === keyword)) return false;
  if (filter.text && !contains(summary.title, filter.text) && !contains(summary.caption, filter.text)) return false;

  const rating = summary.rating ?? 0;
  const minRating = filter.minRating ?? filter.min_rating;
  const maxRating = filter.maxRating ?? filter.max_rating;
  if (minRating !== undefined && rating < minRating) return false;
  if (maxRating !== undefined && rating > maxRating) return false;
  if (filter.unrated !== undefined && (rating === 0) !== filter.unrated) return false;
  if (filter.flag && (summary.flag ?? "unflagged") !== filter.flag) return false;
  const minFnumber = filter.minFnumber ?? filter.min_fnumber;
  const maxFnumber = filter.maxFnumber ?? filter.max_fnumber;
  if (minFnumber !== undefined && (summary.fnumber === null || summary.fnumber < minFnumber)) return false;
  if (maxFnumber !== undefined && (summary.fnumber === null || summary.fnumber > maxFnumber)) return false;
  if (filter.camera && !contains(summary.camera, filter.camera)) return false;
  if (filter.lens && !contains(summary.lens, filter.lens)) return false;
  if (filter.edited !== undefined && isAssetEdited(detailOrRaw ?? summary) !== filter.edited) return false;
  return true;
}
