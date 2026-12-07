import { LIGHTROOM_API_ORIGIN } from "../../src/types.ts";

export const LR_HIJACK_PREFIX = "while (1) {}\n";

/**
 * Valid 32-hex Lightroom identifiers and test constants shared across unit/integration tests.
 */
export const TEST_IDS = {
  accountId: "a1b2c3d4e5f60718293a4b5c6d7e8f90",
  catalogId: "c1d2e3f4a5b60718293a4b5c6d7e8f01",
  albumId: "11111111222222223333333344444444",
  projectAlbumId: "22222222333333334444444455555555",
  projectSetId: "33333333444444445555555566666666",
  assetId1: "aaaaaaaaaaaaaaaa1111111111111111",
  assetId2: "bbbbbbbbbbbbbbbb2222222222222222",
  videoAssetId: "cccccccccccccccc3333333333333333",
  presetId: "dddddddddddddddd4444444444444444",
} as const;

/**
 * Formats a JSON payload with Lightroom Partner API v2's `while (1) {}` hijack prefix.
 */
export function lrJsonBody(data: unknown, prefix = LR_HIJACK_PREFIX): string {
  return `${prefix}${JSON.stringify(data)}`;
}

/**
 * Builds a `Response` mimicking Adobe Lightroom Partner API v2 JSON output
 * (prefixed with `while (1) {}\n`).
 */
export function lrJsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: HeadersInit,
): Response {
  const headers = new Headers(extraHeaders);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json; charset=utf-8");
  }
  return new Response(lrJsonBody(data), { status, headers });
}

/**
 * Builds an Adobe Lightroom Partner API v2 error response with `while (1) {}\n`.
 */
export function mockAdobeErrorResponse(
  status: number,
  opts: {
    code?: number;
    description?: string;
    subtype?: string;
    errors?: Record<string, unknown>;
    headers?: HeadersInit;
  } = {},
): Response {
  const body: Record<string, unknown> = {
    code: opts.code ?? status,
    description: opts.description ?? `Lightroom error (${status})`,
  };
  if (opts.subtype !== undefined) body.subtype = opts.subtype;
  if (opts.errors !== undefined) body.errors = opts.errors;
  return lrJsonResponse(body, status, opts.headers);
}

/**
 * Builds an Adobe IMS `/ims/token/v3` JSON response payload.
 */
export function mockImsTokenResponse(
  overrides: Partial<{
    access_token: string;
    refresh_token: string;
    expires_in: number;
    token_type: string;
    sub: string;
  }> = {},
): Record<string, unknown> {
  return {
    access_token: "ims-access-token-default",
    refresh_token: "ims-refresh-token-default",
    expires_in: 86400,
    token_type: "bearer",
    ...overrides,
  };
}

/**
 * Builds a realistic Adobe `/v2/account` resource.
 */
export function mockAdobeAccount(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    base: `${LIGHTROOM_API_ORIGIN}/v2/`,
    id: TEST_IDS.accountId,
    type: "account",
    email: "alice@example.com",
    full_name: "Alice Photographer",
    first_name: "Alice",
    last_name: "Photographer",
    country: "US",
    entitlement: {
      status: "subscriber",
      storage: {
        limit: 1_000_000_000_000,
        used: 125_000_000_000,
        display_limit: 1_000_000_000_000,
      },
    },
    ...overrides,
  };
}

/**
 * Builds a realistic Adobe `/v2/catalog` resource.
 */
export function mockAdobeCatalog(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const id = (overrides.id as string | undefined) ?? TEST_IDS.catalogId;
  return {
    base: `${LIGHTROOM_API_ORIGIN}/v2/`,
    id,
    type: "catalog",
    subtype: "lightroom",
    created: "2023-01-15T10:00:00Z",
    updated: "2026-12-01T12:00:00Z",
    payload: {
      name: "Alice's Lightroom Catalog",
    },
    links: {
      self: { href: `catalogs/${id}` },
    },
    ...overrides,
  };
}

/**
 * Builds a realistic Adobe `/v2/catalogs/{cid}/albums/{aid}` resource.
 */
export function mockAdobeAlbum(
  overrides: {
    id?: string;
    subtype?: string;
    created?: string;
    updated?: string;
    payload?: Record<string, unknown>;
    links?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  const id = overrides.id ?? TEST_IDS.albumId;
  return {
    id,
    type: "album",
    subtype: overrides.subtype ?? "collection",
    created: overrides.created ?? "2024-05-01T08:00:00Z",
    updated: overrides.updated ?? "2026-11-20T15:30:00Z",
    payload: {
      name: "Busan Trip",
      assetSortOrder: "captureDateAsc",
      userCreated: "2024-05-01T08:00:00Z",
      userUpdated: "2026-11-20T15:30:00Z",
      ...overrides.payload,
    },
    links: {
      self: { href: `albums/${id}` },
      ...(overrides.links ?? {}),
    },
  };
}

/**
 * Builds a realistic Adobe Lightroom Partner API v2 asset resource with EXIF,
 * IPTC location, keywords, ratings, pick flag, and rendition links.
 */
export function mockAdobeAsset(
  overrides: {
    id?: string;
    subtype?: string;
    created?: string;
    updated?: string;
    payload?: Record<string, unknown>;
    links?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  const id = overrides.id ?? TEST_IDS.assetId1;
  const subtype = overrides.subtype ?? "image";
  const basePayload: Record<string, unknown> = {
    captureDate: "2024-05-01T10:00:00",
    userCreated: "2024-05-01T12:00:00Z",
    userUpdated: "2024-06-01T00:00:00Z",
    changedAtTime: "2024-06-01T00:00:00Z",
    importSource: {
      fileName: subtype === "video" ? "CLIP0001.MP4" : "DSC0001.ARW",
      originalWidth: 6000,
      originalHeight: 4000,
      fileSize: 28_500_000,
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      contentType: subtype === "video" ? "video/mp4" : "image/x-sony-arw",
      importTimestamp: "2024-05-01T12:00:00Z",
      ...(subtype === "video" ? { duration: [15000, 1000] } : {}),
    },
    xmp: {
      exif: {
        ISOSpeedRatings: 200,
        FNumber: [28, 10],
        ExposureTime: [1, 250],
        FocalLength: [35, 1],
      },
      tiff: {
        Make: "SONY",
        Model: "ILCE-7M4",
      },
      aux: {
        Lens: "FE 35mm F1.4 GM",
      },
      dc: {
        title: { "x-default": "Busan Harbour" },
        description: { "x-default": "Harbour at dusk" },
        subject: { sea: true, dusk: true, archived: false },
      },
    },
    develop: {
      croppedWidth: 5400,
      croppedHeight: 3600,
      userOrientation: 1,
      userUpdated: "2024-06-01T00:00:00Z",
    },
    location: {
      latitude: 35.1028,
      longitude: 129.0403,
      city: "Busan",
      state: "Busan",
      country: "South Korea",
      sublocation: "Haeundae",
    },
    ratings: {
      [TEST_IDS.accountId]: { rating: 4, date: "2024-05-02T00:00:00Z" },
    },
    reviews: {
      [TEST_IDS.accountId]: { flag: "pick", date: "2024-05-02T00:00:00Z" },
    },
  };

  return {
    id,
    type: "asset",
    subtype,
    created: overrides.created ?? "2024-05-01T12:00:00Z",
    updated: overrides.updated ?? "2024-06-01T00:00:00Z",
    payload: {
      ...basePayload,
      ...(overrides.payload ?? {}),
    },
    links: {
      self: { href: `assets/${id}` },
      "/rels/rendition_type/thumbnail2x": {
        href: `assets/${id}/renditions/thumbnail2x`,
      },
      "/rels/rendition_type/640": {
        href: `assets/${id}/renditions/640`,
      },
      "/rels/rendition_type/1280": {
        href: `assets/${id}/renditions/1280`,
      },
      "/rels/rendition_type/2048": {
        href: `assets/${id}/renditions/2048`,
      },
      "/rels/rendition_type/2560": {
        href: `assets/${id}/renditions/2560`,
      },
      "/rels/rendition_type/fullsize": {
        href: `assets/${id}/renditions/fullsize`,
      },
      "/rels/xmp/develop": {
        href: `assets/${id}/xmp/develop`,
      },
      ...(overrides.links ?? {}),
    },
  };
}

/**
 * Builds a paginated Adobe Partner API v2 collection page (`{ base, resources, links }`).
 */
export function mockAdobePage(
  resources: unknown[],
  opts: {
    catalogId?: string;
    base?: string;
    nextHref?: string;
    prevHref?: string;
  } = {},
): Record<string, unknown> {
  const catalogId = opts.catalogId ?? TEST_IDS.catalogId;
  const links: Record<string, { href: string }> = {};
  if (opts.nextHref) links.next = { href: opts.nextHref };
  if (opts.prevHref) links.prev = { href: opts.prevHref };
  return {
    base: opts.base ?? `${LIGHTROOM_API_ORIGIN}/v2/catalogs/${catalogId}/`,
    resources,
    links,
  };
}

/**
 * Builds a complete Adobe Camera Raw XMP/RDF XML packet suitable for testing
 * `GET`/`PUT /xmp/develop`, parsing, and copy-geometry stripping.
 */
export function mockDevelopXmp(
  opts: {
    exposure?: string;
    contrast?: string;
    temperature?: string;
    tint?: string;
    includeCrop?: boolean;
    includeUpright?: boolean;
    includeMasks?: boolean;
    includeRetouch?: boolean;
  } = {},
): string {
  const exposure = opts.exposure ?? "+0.65";
  const contrast = opts.contrast ?? "+15";
  const temperature = opts.temperature ?? "5600";
  const tint = opts.tint ?? "+8";

  const cropAttrs = opts.includeCrop
    ? `\n      crs:HasCrop="True"\n      crs:CropTop="0.05"\n      crs:CropLeft="0.05"\n      crs:CropBottom="0.95"\n      crs:CropRight="0.95"\n      crs:CropAngle="1.5"`
    : "";

  const uprightAttrs = opts.includeUpright
    ? `\n      crs:PerspectiveUpright="1"\n      crs:PerspectiveVertical="-10"\n      crs:UprightVersion="151388160"`
    : "";

  const retouchBlock = opts.includeRetouch
    ? `\n      <crs:RetouchAreas><rdf:Seq><rdf:li crs:SpotType="heal"/></rdf:Seq></crs:RetouchAreas>`
    : "";

  const masksBlock = opts.includeMasks
    ? `\n      <crs:MaskGroupBasedCorrections><rdf:Seq><rdf:li crs:What="Correction" crs:CorrectionName="Sky"/></rdf:Seq></crs:MaskGroupBasedCorrections>`
    : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 7.0-c000">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
      crs:Version="17.0"
      crs:ProcessVersion="15.4"
      crs:WhiteBalance="Custom"
      crs:Temperature="${temperature}"
      crs:Tint="${tint}"
      crs:Exposure2012="${exposure}"
      crs:Contrast2012="${contrast}"
      crs:Highlights2012="-35"
      crs:Shadows2012="+40"
      crs:Vibrance="+12"
      crs:Saturation="0"
      crs:HasSettings="True"${cropAttrs}${uprightAttrs}>${retouchBlock}${masksBlock}
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`;
}
