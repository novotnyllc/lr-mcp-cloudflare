import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { signToken } from "../src/crypto/hmac.ts";
import {
  accountInfo,
  albumInfo,
  assetDetail,
  assetEdited,
  assetSummary,
  catalogInfo,
  isAssetEdited,
  matchesPhotoFilter,
  presetInfo,
  sortAlbumAssets,
} from "../src/lightroom/catalog.ts";
import { computeQueryHash, signCursor, verifyCursor } from "../src/lightroom/cursor.ts";
import { parseDevelopXmp, stripGeometryForCopy, validateXmpPacket } from "../src/lightroom/xmp.ts";
import { LIGHTROOM_API_ORIGIN, type AssetSummary, type Env, type ListPhotosFilter } from "../src/types.ts";
import {
  mockAdobeAccount,
  mockAdobeAlbum,
  mockAdobeAsset,
  mockAdobeCatalog,
  mockDevelopXmp,
  TEST_IDS,
} from "./helpers/mock-adobe.ts";

describe("Lightroom catalog normalization", () => {
  it("uses the hard storage limit and preserves account identity", () => {
    expect(accountInfo(mockAdobeAccount())).toEqual({
      id: TEST_IDS.accountId,
      email: "alice@example.com",
      firstName: "Alice",
      lastName: "Photographer",
      fullName: "Alice Photographer",
      country: "US",
      type: "account",
      entitlementStatus: "subscriber",
      storageLimitBytes: 1_000_000_000_000,
      storageUsedBytes: 125_000_000_000,
      storageAvailableBytes: 875_000_000_000,
    });
    const storage = { limit: 100, used: 75, display_limit: 50 };
    expect(accountInfo(mockAdobeAccount({ entitlement: { storage } })).storageAvailableBytes).toBe(25);
    expect(accountInfo(mockAdobeAccount({ entitlement: {} })).storageAvailableBytes).toBeNull();
  });

  it("normalizes catalog identity, timestamps, and name", () => {
    expect(catalogInfo(mockAdobeCatalog())).toEqual({
      id: TEST_IDS.catalogId,
      type: "catalog",
      subtype: "lightroom",
      name: "Alice's Lightroom Catalog",
      created: "2023-01-15T10:00:00Z",
      updated: "2026-12-01T12:00:00Z",
      assetCount: null,
      albumCount: null,
    });
  });

  it("normalizes album parent, cover, publication details, and sort mode", () => {
    const publishInfo = { serviceId: "service", remoteId: "proofs", remoteHref: "https://example.test/proofs" };
    expect(albumInfo(mockAdobeAlbum({
      subtype: "project",
      payload: {
        parent: { id: TEST_IDS.projectSetId },
        cover: { id: TEST_IDS.assetId1 },
        assetSortOrder: "customAsc",
        publishInfo,
      },
    }))).toMatchObject({
      id: TEST_IDS.albumId,
      name: "Busan Trip",
      parentId: TEST_IDS.projectSetId,
      subtype: "project",
      sortOrder: "customAsc",
      created: "2024-05-01T08:00:00Z",
      updated: "2026-11-20T15:30:00Z",
      coverAssetId: TEST_IDS.assetId1,
      publishInfo,
    });
    expect(albumInfo(mockAdobeAlbum({ payload: { assetSortOrder: null } })).sortOrder).toBe("captureDateAsc");
    expect(albumInfo(mockAdobeAlbum({ payload: { assetSortOrder: "fileNameAsc" } })).sortOrder).toBe("fileNameAsc");
    expect(albumInfo({
      ...mockAdobeAlbum({ payload: { publishInfo: { remoteLinks: { view: { href: publishInfo.remoteHref } } } } }),
      serviceId: publishInfo.serviceId,
    }).publishInfo).toEqual({ serviceId: publishInfo.serviceId, remoteHref: publishInfo.remoteHref });
  });

  it.each(["preset", "profile"] as const)("normalizes a %s", (subtype) => {
    const raw = mockAdobeAsset({
      id: TEST_IDS.presetId,
      subtype,
      payload: { name: "Low Contrast", group: "Portraits", favorite: true },
    });
    expect(presetInfo(raw)).toEqual({
      id: TEST_IDS.presetId,
      subtype,
      name: "Low Contrast",
      group: "Portraits",
      favorite: true,
      created: "2024-05-01T12:00:00Z",
      updated: "2024-06-01T00:00:00Z",
    });
  });

  it("reads the account's preset favorite independently of other accounts", () => {
    const preset = {
      id: TEST_IDS.presetId,
      favorites: { [TEST_IDS.accountId]: false, other: true },
    };
    expect(presetInfo(preset, { accountId: TEST_IDS.accountId }).favorite).toBe(false);
    expect(presetInfo(preset, { accountId: "missing" }).favorite).toBe(false);
    expect(presetInfo(preset).favorite).toBe(true);
  });

  it("normalizes EXIF, IPTC, Dublin Core, ratings, and import metadata", () => {
    expect(assetSummary(mockAdobeAsset())).toMatchObject({
      id: TEST_IDS.assetId1,
      subtype: "image",
      fileName: "DSC0001.ARW",
      captured: "2024-05-01T10:00:00",
      rating: 4,
      flag: "pick",
      camera: "SONY ILCE-7M4",
      lens: "FE 35mm F1.4 GM",
      iso: 200,
      fnumber: 2.8,
      exposureTime: 0.004,
      shutter: "1/250",
      focalLength: 35,
      originalSize: [6000, 4000],
      croppedSize: [5400, 3600],
      orientation: 1,
      gps: [35.1028, 129.0403],
      location: {
        latitude: 35.1028,
        longitude: 129.0403,
        city: "Busan",
        state: "Busan",
        country: "South Korea",
        sublocation: "Haeundae",
      },
      title: "Busan Harbour",
      caption: "Harbour at dusk",
      edited: "2024-06-01T00:00:00Z",
      durationSeconds: null,
      fileSizeBytes: 28_500_000,
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
    expect(assetSummary(mockAdobeAsset({ id: TEST_IDS.videoAssetId, subtype: "video" }))).toMatchObject({
      id: TEST_IDS.videoAssetId,
      subtype: "video",
      fileName: "CLIP0001.MP4",
      durationSeconds: 15,
    });
  });

  it("supports numeric video durations and GPS coordinates at zero", () => {
    const raw = mockAdobeAsset({
      subtype: "video",
      payload: {
        video: { duration: 3.75 },
        location: { latitude: 0, longitude: 0, altitude: [35, 2] },
      },
    });
    expect(assetSummary(raw)).toMatchObject({
      durationSeconds: 3.75,
      gps: [0, 0],
      location: { latitude: 0, longitude: 0, altitude: 17.5 },
    });
  });

  it("retains album order and normalizes rendition availability independently of validity", () => {
    const raw = mockAdobeAsset({
      links: {
        "/rels/rendition_type/2048": {
          href: `assets/${TEST_IDS.assetId1}/renditions/2048`,
          invalid: true,
        },
      },
    });
    expect(assetSummary({ asset: raw, payload: { order: 7 } }).order).toBe("7");
    const detail = assetDetail(raw);
    expect(detail).toMatchObject({
      created: "2024-05-01T12:00:00Z",
      updated: "2024-06-01T00:00:00Z",
      importTimestamp: "2024-05-01T12:00:00Z",
      contentType: "image/x-sony-arw",
    });
    expect(detail.renditions["640"]).toMatchObject({
      available: true,
      href: `assets/${TEST_IDS.assetId1}/renditions/640`,
    });
    expect(detail.renditions["2048"]).toMatchObject({
      available: true,
      invalid: true,
      href: `assets/${TEST_IDS.assetId1}/renditions/2048`,
    });
    expect(assetDetail({ id: TEST_IDS.assetId1 }).renditions["640"]?.available ?? false).toBe(false);
  });

  it.each(["ILCE-7M4", "SONY ILCE-7M4", "sony ILCE-7M4"])("assembles Make and Model once (%s)", (Model) => {
    const raw = mockAdobeAsset({ payload: { xmp: { tiff: { Make: "SONY", Model } } } });
    expect(assetSummary(raw).camera?.toUpperCase()).toBe("SONY ILCE-7M4");
  });

  it.each([
    { exposure: [1, 250], shutter: "1/250", seconds: 0.004 },
    { exposure: [5, 2], shutter: "2.5s", seconds: 2.5 },
    { exposure: 3, shutter: "3s", seconds: 3 },
    { exposure: "1/60", shutter: "1/60", seconds: null },
    { exposure: [1, 0], shutter: null, seconds: null },
    { exposure: [true, 2], shutter: null, seconds: null },
  ])("formats $exposure as $shutter", ({ exposure, shutter, seconds }) => {
    const raw = mockAdobeAsset({ payload: { xmp: { exif: { ExposureTime: exposure } } } });
    expect(assetSummary(raw)).toMatchObject({ shutter, exposureTime: seconds });
  });

  it("normalizes ISO sequences and rejects invalid rationals, sizes, ratings, and flags", () => {
    const raw = {
      id: TEST_IDS.assetId1,
      payload: {
        importSource: { originalWidth: 0, originalHeight: 4000 },
        develop: { croppedWidth: Infinity, croppedHeight: 10, userOrientation: true },
        xmp: { exif: { ISOSpeedRatings: ["800"], FNumber: NaN, FocalLength: [1, 0] } },
        ratings: { user: { rating: 4.5 } },
        reviews: { user: { flag: 42 } },
      },
    };
    expect(assetSummary(raw)).toMatchObject({
      iso: 800,
      fnumber: null,
      focalLength: null,
      originalSize: null,
      croppedSize: null,
      orientation: null,
      rating: null,
      flag: null,
      location: null,
      keywords: [],
    });
    expect(() => assetSummary({ payload: {} })).toThrow(/id/i);
  });

  it("retains Unicode, newlines, and fallback DC text while trimming edges", () => {
    const summary = assetSummary({
      id: TEST_IDS.assetId1,
      payload: {
        xmp: {
          dc: {
            title: { "x-default": " ", ko: " 첫 줄입니다\n둘째 줄 " },
            description: " Harbour\nat dusk ",
            subject: [" 바다 | 밤 ", "line\nbreak", " "],
          },
        },
      },
    });
    expect(summary).toMatchObject({
      title: "첫 줄입니다\n둘째 줄",
      caption: "Harbour\nat dusk",
      keywords: ["바다 | 밤", "line\nbreak"],
    });
    expect(assetSummary(mockAdobeAsset()).keywords).toEqual(expect.arrayContaining(["sea", "dusk"]));
    expect(assetSummary(mockAdobeAsset()).keywords).toHaveLength(2);
  });

  it("prefers the account's rating and flag, then the latest dated entry, then first on ties", () => {
    const raw = mockAdobeAsset({
      payload: {
        ratings: {
          [TEST_IDS.accountId]: { rating: 0, date: "2024-05-01" },
          second: { rating: 5, date: "2024-06-01" },
          third: { rating: 1, date: "2024-06-01" },
        },
        reviews: {
          [TEST_IDS.accountId]: { flag: "Unflagged", date: "2024-05-01" },
          second: { flag: "Reject", date: "2024-06-01" },
          third: { flag: "pick", date: "2024-06-01" },
        },
      },
    });
    expect(assetSummary(raw, { accountId: TEST_IDS.accountId })).toMatchObject({ rating: 0, flag: "unflagged" });
    expect(assetSummary(raw)).toMatchObject({ rating: 5, flag: "reject" });
  });

  it("takes the develop timestamp ahead of asset-wide updates and falls back to changedAtTime", () => {
    const summary = assetSummary(mockAdobeAsset());
    expect(assetEdited(mockAdobeAsset())).toBe(summary.edited);
    expect(assetEdited({
      payload: { develop: { userUpdated: "develop" }, userUpdated: "asset", changedAtTime: "changed" },
    })).toBe("develop");
    expect(assetEdited({ payload: { develop: null, userUpdated: "asset", changedAtTime: "changed" } })).toBe("asset");
    expect(assetEdited({ payload: { develop: {}, userUpdated: "", changedAtTime: "changed" } })).toBe("changed");
    expect(assetEdited({ payload: null })).toBeNull();
    expect(isAssetEdited(summary)).toBe(true);
    expect(isAssetEdited({
      payload: {
        captureDate: "2024-05-01T10:00:00",
        userCreated: "2024-05-01T10:00:00",
        userUpdated: "2024-05-01T10:00:00",
      },
    })).toBe(false);
    expect(isAssetEdited({ payload: {} })).toBe(false);
  });
});

describe("Album asset ordering", () => {
  const entries = [
    { id: "late", captured: "2024-05-03T00:00:00", order: "V" },
    { id: "unknown", captured: null, order: null },
    { id: "early", captured: "2024-05-02T00:00:00", order: "V" },
    { id: "ten", captured: "2024-05-04T00:00:00", order: "10" },
    { id: "two", captured: "2024-05-01T00:00:00", order: "2" },
    { id: "keyless", captured: "2024-05-05T00:00:00", order: null },
  ].map(({ id, captured, order }) => ({
    asset: { id, payload: { captureDate: captured } },
    payload: { order },
  }));

  it.each([
    { sort: "captureDateAsc", ids: ["unknown", "two", "early", "late", "ten", "keyless"] },
    { sort: "captureDateDesc", ids: ["keyless", "ten", "late", "early", "two", "unknown"] },
    { sort: "customAsc", ids: ["ten", "two", "early", "late", "unknown", "keyless"] },
    { sort: "fileNameAsc", ids: ["unknown", "two", "early", "late", "ten", "keyless"] },
  ])("uses $sort with stable ties and missing values", ({ sort, ids }) => {
    expect(sortAlbumAssets(entries, sort).map(({ asset }) => asset.id)).toEqual(ids);
    expect(sortAlbumAssets(entries.map((entry) => assetSummary(entry)), sort).map(({ id }) => id)).toEqual(ids);
  });
});

describe("Photo filters", () => {
  const summary = assetSummary(mockAdobeAsset({
    payload: { captureDate: "2024-05-01T22:10:00-08:00" },
  }));
  const filters: Array<{ label: string; include: ListPhotosFilter; exclude: ListPhotosFilter }> = [
    { label: "keyword", include: { keyword: "SEA" }, exclude: { keyword: "archived" } },
    { label: "title", include: { text: "BUSAN HARBOUR" }, exclude: { text: "mountains" } },
    { label: "caption", include: { text: "at dusk" }, exclude: { text: "DSC0001.ARW" } },
    { label: "subtype", include: { subtype: "image" }, exclude: { subtype: "video" } },
    { label: "GPS", include: { hasGps: true }, exclude: { hasGps: false } },
    { label: "location", include: { locationText: "HAEUNDAE" }, exclude: { locationText: "Tokyo" } },
    { label: "orientation", include: { orientation: "landscape" }, exclude: { orientation: "portrait" } },
    { label: "rating minimum", include: { minRating: 4 }, exclude: { minRating: 5 } },
    { label: "rating maximum", include: { maxRating: 4 }, exclude: { maxRating: 3 } },
    { label: "unrated", include: { unrated: false }, exclude: { unrated: true } },
    { label: "flag", include: { flag: "pick" }, exclude: { flag: "reject" } },
    { label: "local hour", include: { hourFrom: 20, hourTo: 22 }, exclude: { hourFrom: 0, hourTo: 8 } },
    { label: "midnight", include: { hourFrom: 22, hourTo: 4 }, exclude: { hourFrom: 23, hourTo: 4 } },
    { label: "aperture minimum", include: { minFnumber: 2.8 }, exclude: { minFnumber: 3 } },
    { label: "aperture maximum", include: { maxFnumber: 2.8 }, exclude: { maxFnumber: 2 } },
    { label: "camera", include: { camera: "ilce" }, exclude: { camera: "Nikon" } },
    { label: "lens", include: { lens: "35mm f1.4" }, exclude: { lens: "50 mm" } },
    { label: "edit status", include: { edited: true }, exclude: { edited: false } },
    { label: "lower date", include: { capturedAfter: "2024-05-01" }, exclude: { capturedAfter: "2024-05-02" } },
    { label: "upper date", include: { capturedBefore: "2024-05-01" }, exclude: { capturedBefore: "2024-04-30" } },
  ];

  it.each(filters)("matches $label against the summary", ({ include, exclude }) => {
    expect(matchesPhotoFilter(summary, null, include)).toBe(true);
    expect(matchesPhotoFilter(summary, null, exclude)).toBe(false);
  });

  it("checks the requested album when the membership resource identifies it", () => {
    const membership = { payload: { album: { id: TEST_IDS.albumId } } };
    expect(matchesPhotoFilter(summary, membership, { albumId: TEST_IDS.albumId })).toBe(true);
    expect(matchesPhotoFilter(summary, membership, { albumId: TEST_IDS.projectAlbumId })).toBe(false);
  });

  it("compares a develop timestamp to creation when asset-wide updates are newer", () => {
    const raw = mockAdobeAsset({
      payload: {
        captureDate: "2024-05-01T10:00:00",
        userCreated: "2024-05-01T12:00:00Z",
        userUpdated: "2024-06-01T00:00:00Z",
        develop: { userUpdated: "2024-05-01T12:00:00Z" },
      },
    });
    expect(matchesPhotoFilter(assetSummary(raw), raw, { edited: false })).toBe(true);
  });

  it("accepts snake_case aliases and combines the supplied criteria", () => {
    const filter = {
      subtype: "all" as const,
      captured_after: "2024-05-01",
      captured_before: "2024-05-01",
      has_gps: true,
      location: "South Korea",
      min_rating: 4,
      max_rating: 4,
      hour_from: 22,
      hour_to: 4,
      min_fnumber: 2.8,
      max_fnumber: 2.8,
      include_undated: false,
    };
    expect(matchesPhotoFilter(summary, null, filter)).toBe(true);
    expect(matchesPhotoFilter(summary, null, { ...filter, has_gps: false })).toBe(false);
    expect(matchesPhotoFilter(summary, null, { ...filter, max_fnumber: 2.7 })).toBe(false);
  });

  it("allows undated assets by opt-in but cannot infer their hour", () => {
    const undated = { ...summary, captured: null };
    const filter = { capturedAfter: "2024-05-01" };
    expect(matchesPhotoFilter(undated, null, filter)).toBe(false);
    expect(matchesPhotoFilter(undated, null, { ...filter, includeUndated: true })).toBe(true);
    expect(matchesPhotoFilter(undated, null, { ...filter, include_undated: true })).toBe(true);
    expect(matchesPhotoFilter(undated, null, { ...filter, includeUndated: true, hourFrom: 0 })).toBe(false);
    expect(assetSummary(mockAdobeAsset({ payload: { captureDate: "0000-00-00T00:00:00" } })).captured).toBeNull();
    expect(matchesPhotoFilter({ ...summary, captured: "2024-05-01T02:12:00" }, null, { hourFrom: 22, hourTo: 4 })).toBe(true);
  });

  it.each([5, 6, 7, 8])("swaps width and height for EXIF orientation %s", (orientation) => {
    expect(matchesPhotoFilter({ ...summary, orientation }, null, { orientation: "portrait" })).toBe(true);
    expect(matchesPhotoFilter({ ...summary, orientation }, null, { orientation: "landscape" })).toBe(false);
  });

  it("prefers cropped dimensions and falls back to original dimensions", () => {
    const square: AssetSummary = { ...summary, croppedSize: [500, 500], orientation: 8 };
    expect(matchesPhotoFilter(square, null, { orientation: "square" })).toBe(true);
    expect(matchesPhotoFilter({ ...summary, croppedSize: null }, null, { orientation: "landscape" })).toBe(true);
    expect(matchesPhotoFilter({ ...summary, croppedSize: null, originalSize: null }, null, { orientation: "landscape" })).toBe(false);
  });

  it("matches zero and absent ratings as unrated and can search partial IPTC locations", () => {
    for (const rating of [null, 0]) {
      expect(matchesPhotoFilter({ ...summary, rating }, null, { unrated: true })).toBe(true);
    }
    expect(matchesPhotoFilter({ ...summary, gps: null }, null, { locationText: "busan", hasGps: false })).toBe(true);
  });

  it("uses the precomputed aperture without re-reading the raw asset", () => {
    const readPayload = vi.fn(() => mockAdobeAsset().payload);
    const raw = {
      id: summary.id,
      get payload() {
        return readPayload();
      },
    };
    expect(matchesPhotoFilter(summary, raw, { minFnumber: 2.8, maxFnumber: 2.8 })).toBe(true);
    expect(matchesPhotoFilter(summary, raw, { maxFnumber: 2 })).toBe(false);
    expect(readPayload).not.toHaveBeenCalled();
  });
});

const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const CRS = "http://ns.adobe.com/camera-raw-settings/1.0/";

function developPacket(attributes: string, content = ""): string {
  return `<rdf:RDF xmlns:rdf="${RDF}" xmlns:crs="${CRS}">
  <rdf:Description rdf:about="" ${attributes}>${content}</rdf:Description>
</rdf:RDF>`;
}

describe("Develop XMP", () => {
  const summaryFields = {
    CameraProfile: "Adobe Color",
    LookName: "Vintage",
    WhiteBalance: "Custom",
    Temperature: 5600,
    Tint: 8,
    Exposure2012: 0.65,
    Contrast2012: 15,
    Highlights2012: -35,
    Shadows2012: 40,
    Whites2012: -12,
    Blacks2012: 5,
    Texture: 10,
    Clarity2012: 5,
    Dehaze: 4,
    Vibrance: 12,
    Saturation: 0,
    ParametricShadows: -1,
    ParametricDarks: 2,
    ParametricLights: 3,
    ParametricHighlights: 4,
    SharpenDetail: 20,
    Sharpness: 40,
    LuminanceSmoothing: 15,
    ColorNoiseReduction: 25,
    PostCropVignetteAmount: -10,
    GrainAmount: 12,
    ProcessVersion: "15.4",
    Version: "17.0",
    HasSettings: true,
    HasCrop: true,
    CropAngle: 1.5,
  };

  const correctionNames = [
    "MaskGroupBasedCorrections",
    "RetouchAreas",
    "CircularGradientBasedCorrections",
    "GradientBasedCorrections",
    "PaintBasedCorrections",
    "DepthBasedCorrections",
  ];

  const fullPacket = developPacket(
    `${Object.entries(summaryFields)
      .filter(([key]) => key !== "LookName")
      .map(([key, value]) => `crs:${key}='${value}'`)
      .join("\n")} crs:HueAdjustmentRed='-5' crs:LensProfileEnable='1' crs:PerspectiveVertical='-10'`,
    `<crs:Look><rdf:Description crs:Name="Vintage"/></crs:Look>
    <crs:ToneCurvePV2012><rdf:Seq><rdf:li>0, 0</rdf:li><rdf:li>255, 255</rdf:li></rdf:Seq></crs:ToneCurvePV2012>
    ${correctionNames.map((key) => `<crs:${key}><rdf:Seq><rdf:li crs:CorrectionName="Sky"/></rdf:Seq></crs:${key}>`).join("\n")}`,
  );

  it("reads the Camera Raw summary and derives crop and local adjustment presence", () => {
    const settings = parseDevelopXmp(fullPacket);
    expect(settings.summary).toMatchObject(summaryFields);
    expect(settings.hasCrop).toBe(true);
    expect(settings.hasLocalAdjustments).toBe(true);
    expect(settings.groups).toBeUndefined();
    expect(settings.rawXml).toBeUndefined();
  });

  it("groups tone curves, adjustments, optics, and all five local correction types in full mode", () => {
    const settings = parseDevelopXmp(fullPacket, "full");
    expect(settings.rawXml).toBe(fullPacket);
    expect(settings.groups).toMatchObject({
      whiteBalance: { WhiteBalance: "Custom", Temperature: 5600, Tint: 8 },
      tone: { Exposure2012: 0.65, ToneCurvePV2012: ["0, 0", "255, 255"] },
      presence: { Texture: 10, Clarity2012: 5 },
      color: { HueAdjustmentRed: -5 },
      detail: { Sharpness: 40, ColorNoiseReduction: 25 },
      effects: { PostCropVignetteAmount: -10, GrainAmount: 12 },
      opticsAndGeometry: { LensProfileEnable: 1, PerspectiveVertical: -10 },
      masksAndLocal: {
        count: correctionNames.length,
        counts: Object.fromEntries(correctionNames.map((key) => [key, 1])),
      },
    });
    expect(settings.groups?.masksAndLocal?.MaskGroupBasedCorrections).toMatchObject({
      count: 1,
      items: expect.arrayContaining([expect.objectContaining({ CorrectionName: "Sky" })]),
    });
  });

  it("uses namespace URIs independently of prefixes and supports empty local lists", () => {
    const xml = `<r:RDF xmlns:r="${RDF}" xmlns:c="${CRS}">
      <r:Description c:HasCrop="False" c:Exposure2012="1.5">
        <c:MaskGroupBasedCorrections><r:Seq/></c:MaskGroupBasedCorrections>
      </r:Description>
    </r:RDF>`;
    expect(validateXmpPacket(xml)).toBe(xml);
    expect(parseDevelopXmp(xml)).toMatchObject({
      summary: { Exposure2012: 1.5, HasCrop: false },
      hasCrop: false,
      hasLocalAdjustments: false,
    });
  });

  it("recognizes a crop angle without treating an unchanged crop rectangle as a crop", () => {
    const bounds = 'crs:CropLeft="0" crs:CropTop="0" crs:CropRight="1" crs:CropBottom="1"';
    expect(parseDevelopXmp(developPacket(bounds)).hasCrop).toBe(false);
    expect(parseDevelopXmp(developPacket(bounds + ' crs:CropAngle="-2"')).hasCrop).toBe(true);
  });

  it("accepts a complete packet with processing instructions and built-in XML escaping", () => {
    const xml = `<?xpacket begin="?"?>${developPacket('crs:CameraProfile="Black &amp; White"')}<?xpacket end="w"?>`;
    expect(validateXmpPacket(` \n${xml} \n`)).toBe(xml);
    expect(parseDevelopXmp(xml).summary.CameraProfile).toBe("Black & White");
    const envelope = mockDevelopXmp();
    expect(validateXmpPacket(envelope)).toBe(envelope);
  });

  it.each([
    { label: "empty packet", xml: "" },
    { label: "partial fragment", xml: '<crs:Exposure2012 crs:Value="+0.5" />' },
    { label: "unclosed root", xml: developPacket("").replace("</rdf:RDF>", "") },
    { label: "mismatched description", xml: developPacket("").replace("</rdf:Description>", "</rdf:Bag>") },
    { label: "malformed quotes", xml: developPacket('crs:Exposure2012="0.5') },
    { label: "unquoted attributes", xml: developPacket("crs:Exposure2012=0.5") },
    { label: "missing RDF namespace", xml: developPacket("").replace(` xmlns:rdf="${RDF}"`, "") },
    { label: "missing CRS namespace", xml: developPacket("").replace(` xmlns:crs="${CRS}"`, "") },
    { label: "incorrect CRS namespace", xml: developPacket("").replace(CRS, "https://example.test/crs") },
    { label: "undeclared entity", xml: developPacket('crs:CameraProfile="&unknown;"') },
    { label: "DOCTYPE declaration", xml: `<!DOCTYPE rdf:RDF>${developPacket("")}` },
    { label: "ENTITY declaration", xml: `<!ENTITY text "test">${developPacket("")}` },
    { label: "multiple roots", xml: developPacket("") + developPacket("") },
    { label: "RDF without description", xml: `<rdf:RDF xmlns:rdf="${RDF}" xmlns:crs="${CRS}"/>` },
    { label: "non-XMP envelope", xml: `<other>${developPacket("")}</other>` },
    {
      label: "excessive XML namespace declarations (> 64)",
      xml: `<rdf:RDF xmlns:rdf="${RDF}" xmlns:crs="${CRS}" ${Array.from({ length: 65 }, (_, i) => `xmlns:ns${i}="https://example.test/ns/${i}"`).join(" ")}><rdf:Description rdf:about=""/></rdf:RDF>`,
    },
  ])("rejects $label", ({ xml }) => {
    expect(() => validateXmpPacket(xml)).toThrow();
  });

  it("strips source geometry and local corrections while keeping lens corrections and tone", () => {
    const source = developPacket(
      'crs:Exposure2012="+0.65" crs:Vibrance="+10" crs:HasCrop="True" crs:CropTop="0.05" crs:CropConstrainToWarp="1" crs:UprightVersion="4" crs:LensProfileEnable="1" crs:AutoLateralCA="1"',
      `<crs:PerspectiveVertical>-10</crs:PerspectiveVertical><crs:TransformScale>115</crs:TransformScale>
      <crs:RetouchInfo>spot</crs:RetouchInfo><crs:RedEyeInfo>eye</crs:RedEyeInfo>
      ${correctionNames.map((key) => `<crs:${key}><rdf:Seq><rdf:li/></rdf:Seq></crs:${key}>`).join("\n")}`,
    );
    const result = stripGeometryForCopy(source);
    expect(validateXmpPacket(result)).toBe(result);
    expect(result).not.toMatch(/CropTop|CropConstrainToWarp|UprightVersion|PerspectiveVertical|TransformScale|Retouch|RedEye|Corrections/);
    expect(result).toContain("LensProfileEnable");
    expect(result).toContain("AutoLateralCA");
    expect(parseDevelopXmp(result)).toMatchObject({
      hasCrop: false,
      hasLocalAdjustments: false,
      summary: { Exposure2012: 0.65, Vibrance: 10 },
    });
  });

  it("merges target crop elements into a self-closing source description", () => {
    const source = developPacket('crs:Exposure2012="0.5"').replace(/><\/rdf:Description>/, "/>");
    const target = developPacket('crs:HasCrop="True"', "<crs:CropAngle>3</crs:CropAngle>");
    expect(parseDevelopXmp(stripGeometryForCopy(source, target))).toMatchObject({
      hasCrop: true,
      summary: { Exposure2012: 0.5, CropAngle: 3 },
    });
  });

  it("retains target crop and geometry elements even when target and source use different prefixes", () => {
    const source = mockDevelopXmp({ includeCrop: true, includeUpright: true, includeMasks: true, includeRetouch: true });
    const target = `<r:RDF xmlns:r="${RDF}" xmlns:c="${CRS}">
      <r:Description c:HasCrop="True" c:CropTop="0.22" c:CropLeft="0.31" c:Exposure2012="-2.1">
        <c:CropAngle>-2.25</c:CropAngle><c:PerspectiveVertical>7</c:PerspectiveVertical>
        <c:UprightVersion>35</c:UprightVersion><c:TransformScale>125</c:TransformScale>
        <c:PaintBasedCorrections><r:Seq><r:li/></r:Seq></c:PaintBasedCorrections>
      </r:Description>
    </r:RDF>`;
    const result = stripGeometryForCopy(source, target);
    expect(validateXmpPacket(result)).toBe(result);
    expect(parseDevelopXmp(result, "full")).toMatchObject({
      hasCrop: true,
      hasLocalAdjustments: false,
      summary: { Exposure2012: 0.65, CropAngle: -2.25 },
      groups: {
        opticsAndGeometry: { CropTop: 0.22, CropLeft: 0.31, PerspectiveVertical: 7, UprightVersion: 35, TransformScale: 125 },
      },
    });
    expect(() => stripGeometryForCopy(source, "<incomplete>")).toThrow();
    expect(() => stripGeometryForCopy("<incomplete>", target)).toThrow();
  });
});

describe("Signed intra-page cursors", () => {
  const secret = (env as unknown as Env).ADOBE_CLIENT_SECRET;
  const now = 1_800_000_000;
  const context = {
    accountId: TEST_IDS.accountId,
    catalogId: TEST_IDS.catalogId,
    queryHash: "780fd8e050f755b0b678e8a551487e44f07f1e62cdcfc1e9c6bd890cc333fbd4",
  };
  const input = {
    ...context,
    currentHref: "assets?limit=500",
    nextHref: `${LIGHTROOM_API_ORIGIN}/v2/catalogs/${TEST_IDS.catalogId}/assets?captured_after=2024-05-01`,
    resumeAfterAssetId: TEST_IDS.assetId1,
    direction: "asc" as const,
    exp: now + 600,
  };

  it("hashes recursively sorted criteria and ignores undefined object values", async () => {
    const first = { dates: { after: "a", before: "b" }, keywords: [{ value: "day", weight: 1 }, "night"] };
    const same = {
      keywords: [{ weight: 1, ignore: undefined, value: "day" }, undefined, "night"],
      dates: { before: "b", after: "a" },
      absent: undefined,
    };
    const hash = await computeQueryHash(first);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(await computeQueryHash(same)).toBe(hash);
    expect(await computeQueryHash({ ...first, dates: { ...first.dates, after: "c" } })).not.toBe(hash);
    expect(await computeQueryHash({ ...first, keywords: [...first.keywords].reverse() })).not.toBe(hash);
  });

  it("round-trips the signed current page, next page, and asset anchor", async () => {
    const token = await signCursor(secret, input);
    expect(await verifyCursor(secret, token, context, now)).toEqual({
      ok: true,
      payload: { v: 1, ...input },
    });
  });

  it("defaults to one hour of validity", async () => {
    const before = Math.floor(Date.now() / 1000);
    const token = await signCursor(secret, { ...input, exp: undefined });
    const result = await verifyCursor(secret, token, context);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.payload.exp).toBeGreaterThanOrEqual(before + 3600);
    expect(result.payload.exp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3600);
  });

  it("rejects expired, tampered, and malformed tokens", async () => {
    const token = await signCursor(secret, input);
    const [payload, signature] = token.split(".");
    const tampered = `${payload}.${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
    expect(await verifyCursor(secret, tampered, context, now)).toEqual({ ok: false, reason: "invalid_signature" });
    expect(await verifyCursor(secret, token, context, input.exp)).toEqual({ ok: false, reason: "expired" });
    expect(await verifyCursor(secret, "not-a-token", context, now)).toEqual({ ok: false, reason: "malformed" });
  });

  it.each([
    { accountId: "another-account" },
    { catalogId: TEST_IDS.projectSetId },
    { queryHash: "another-query" },
  ])("rejects a cursor outside its expected context (%o)", async (overrides) => {
    const token = await signCursor(secret, input);
    expect(await verifyCursor(secret, token, { ...context, ...overrides }, now)).toEqual({
      ok: false,
      reason: "context_mismatch",
    });
  });

  it.each([
    "https://example.test/assets?limit=500",
    `//lr.adobe.io/v2/catalogs/${context.catalogId}/assets`,
    `https://lr.adobe.io/v2/catalogs/${TEST_IDS.projectSetId}/assets`,
    "../assets",
    "%2e%2e/assets",
  ])("rejects invalid current and next links (%s) at signing and verification", async (href) => {
    for (const key of ["currentHref", "nextHref"] as const) {
      const invalid = { ...input, [key]: href };
      await expect(signCursor(secret, invalid)).rejects.toThrow();
      const signed = await signToken(secret, "lr-mcp:cursor-v1", { v: 1, ...invalid });
      expect(await verifyCursor(secret, signed, context, now)).toEqual({ ok: false, reason: "invalid_href" });
    }
  });

  it.each([
    { v: 2 },
    { catalogId: "unknown" },
    { resumeAfterAssetId: "" },
    { direction: "sideways" },
  ])("rejects a correctly signed but malformed cursor (%o)", async (overrides) => {
    const signed = await signToken(secret, "lr-mcp:cursor-v1", { v: 1, ...input, ...overrides });
    expect(await verifyCursor(secret, signed, context, now)).toEqual({ ok: false, reason: "malformed" });
  });
});
