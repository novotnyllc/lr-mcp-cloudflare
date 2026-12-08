import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AccountInfo, AlbumInfo, AssetDetail, AssetSummary } from "../../types.ts";
import {
  AccountInfoSchema,
  AlbumInfoSchema,
  AssetDetailSchema,
  AssetSummarySchema,
  buildToolMeta,
  CatalogInfoSchema,
  createProgressNotifier,
  lrHexIdSchema,
  PresetInfoSchema,
  runTool,
  structuredResult,
  type ToolContext,
} from "../metadata.ts";

const GIB = 1024 ** 3;

function clip(value: string, max = 60): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

function formatGiB(bytes: number | null): string {
  return bytes === null ? "?" : `${(bytes / GIB).toFixed(2)} GiB`;
}

function formatAccountText(account: AccountInfo, healthOk?: boolean, catalogId?: string): string {
  const name = account.fullName || [account.firstName, account.lastName].filter(Boolean).join(" ") || account.id;
  const lines = [
    `${name} <${account.email}> (id: ${account.id})`,
    `Subscription: ${account.entitlementStatus ?? "unknown"}`,
  ];
  if (account.storageLimitBytes !== null && account.storageUsedBytes !== null) {
    lines.push(
      `Storage: ${formatGiB(account.storageUsedBytes)} used of ${formatGiB(account.storageLimitBytes)} ` +
        `(available: ${formatGiB(account.storageAvailableBytes)})`,
    );
  }
  if (healthOk !== undefined) {
    lines.push(`Lightroom API health: ${healthOk ? "ok" : "unavailable"}${catalogId ? ` (catalog: ${catalogId})` : ""}`);
  }
  return lines.join("\n");
}

function computeAlbumPaths(albums: readonly AlbumInfo[]): Map<string, string> {
  const byId = new Map(albums.map((album) => [album.id, album]));
  const memo = new Map<string, string>();
  const resolve = (album: AlbumInfo, visiting: Set<string>): string => {
    const cached = memo.get(album.id);
    if (cached !== undefined) return cached;
    const name = album.name ?? "(untitled)";
    if (!album.parentId || visiting.has(album.parentId)) {
      memo.set(album.id, name);
      return name;
    }
    const parent = byId.get(album.parentId);
    if (!parent) {
      memo.set(album.id, name);
      return name;
    }
    visiting.add(album.id);
    const full = `${resolve(parent, visiting)} / ${name}`;
    visiting.delete(album.id);
    memo.set(album.id, full);
    return full;
  };
  for (const album of albums) {
    resolve(album, new Set());
  }
  return memo;
}

function formatPhotoLine(photo: AssetSummary): string {
  const parts = [
    photo.id,
    photo.fileName ?? "?",
    photo.captured ? photo.captured.slice(0, 19) : "undated",
  ];
  if (photo.subtype === "video") parts.push("[video]");
  if (photo.rating) parts.push("★".repeat(photo.rating));
  if (photo.flag && photo.flag !== "unflagged") parts.push(photo.flag);
  const exposure = [
    photo.fnumber !== null ? `f/${photo.fnumber}` : null,
    photo.shutter,
    photo.iso !== null ? `ISO${photo.iso}` : null,
    photo.focalLength !== null ? `${Math.round(photo.focalLength)}mm` : null,
  ]
    .filter(Boolean)
    .join(" ");
  if (exposure) parts.push(exposure);
  if (photo.camera) {
    parts.push(photo.lens ? `${photo.camera} + ${photo.lens}` : photo.camera);
  }
  if (photo.title) parts.push(`title: ${clip(photo.title)}`);
  if (photo.caption) parts.push(`caption: ${clip(photo.caption)}`);
  return parts.join(" | ");
}

function formatPhotoDetailText(asset: AssetDetail): string {
  const lines = [formatPhotoLine(asset)];
  if (asset.originalSize) {
    lines.push(
      `Dimensions: ${asset.originalSize[0]}x${asset.originalSize[1]}` +
        (asset.croppedSize ? ` (cropped ${asset.croppedSize[0]}x${asset.croppedSize[1]})` : "") +
        (asset.orientation !== null ? `, orientation ${asset.orientation}` : ""),
    );
  }
  if (asset.location) {
    const place = [
      asset.location.sublocation,
      asset.location.city,
      asset.location.state,
      asset.location.country,
    ]
      .filter(Boolean)
      .join(", ");
    const coords = asset.gps ? `${asset.gps[0]}, ${asset.gps[1]}` : "";
    const locLine = [place, coords].filter(Boolean).join(" — ");
    if (locLine) lines.push(`Location: ${locLine}`);
  }
  if (asset.keywords.length > 0) lines.push(`Keywords: ${asset.keywords.join(", ")}`);
  if (asset.title) lines.push(`Title: ${asset.title}`);
  if (asset.caption) lines.push(`Caption: ${asset.caption}`);
  const availableRenditions = Object.entries(asset.renditions)
    .filter(([, status]) => status.available)
    .map(([kind, status]) => (status.invalid ? `${kind}(invalid)` : kind));
  if (availableRenditions.length > 0) {
    lines.push(`Renditions: ${availableRenditions.join(", ")}`);
  }
  if (asset.develop) {
    const summaryEntries = Object.entries(asset.develop.summary)
      .slice(0, 12)
      .map(([k, v]) => `${k}=${v}`);
    lines.push(
      `Develop: ${summaryEntries.length > 0 ? summaryEntries.join(", ") : "present"}` +
        ` (crop=${asset.develop.hasCrop ? "yes" : "no"}, local=${asset.develop.hasLocalAdjustments ? "yes" : "no"})`,
    );
  }
  return lines.join("\n");
}

export function registerReadTools(server: McpServer, ctx: ToolContext): void {
  // 1. get_account
  server.registerTool(
    "get_account",
    {
      ...buildToolMeta(
        "get_account",
        "Get Adobe Lightroom account details, subscription entitlement, cloud storage quota, and optional API health check.",
        ctx.icons,
      ),
      inputSchema: z.object({
        include_health: z
          .boolean()
          .optional()
          .default(false)
          .describe("When true, also verifies /v2/health connectivity and refreshes /v2/catalog."),
      }),
      outputSchema: z.object({
        account: AccountInfoSchema,
        health_ok: z.boolean().optional(),
        catalog_id: z.string().optional(),
      }),
    },
    async ({ include_health }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          if (include_health) {
            const health = await client.health();
            return structuredResult(
              formatAccountText(health.account, health.ok, health.catalog.id),
              {
                account: health.account,
                health_ok: health.ok,
                catalog_id: health.catalog.id,
              },
            );
          }
          const account = await client.getAccount();
          return structuredResult(formatAccountText(account), { account });
        },
        extra.mcpReq.signal,
      ),
  );

  // 2. get_catalog
  server.registerTool(
    "get_catalog",
    {
      ...buildToolMeta(
        "get_catalog",
        "Get Lightroom cloud catalog metadata (catalog ID, name, subtype, timestamps, and counts when provided).",
        ctx.icons,
      ),
      inputSchema: z.object({
        force_refresh: z
          .boolean()
          .optional()
          .default(false)
          .describe("Bypass the cached catalog metadata and fetch fresh data from Adobe Lightroom."),
      }),
      outputSchema: z.object({
        catalog: CatalogInfoSchema,
      }),
    },
    async ({ force_refresh }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const catalog = await client.getCatalog({ forceRefresh: force_refresh });
          const text = [
            `Catalog: ${catalog.name ?? "(unnamed)"} (${catalog.id})`,
            `Subtype: ${catalog.subtype ?? "unknown"}`,
            catalog.updated ? `Updated: ${catalog.updated}` : null,
            catalog.assetCount !== null ? `Assets: ${catalog.assetCount}` : null,
            catalog.albumCount !== null ? `Albums: ${catalog.albumCount}` : null,
          ]
            .filter(Boolean)
            .join("\n");
          return structuredResult(text, { catalog });
        },
        extra.mcpReq.signal,
      ),
  );

  // 3. list_albums
  server.registerTool(
    "list_albums",
    {
      ...buildToolMeta(
        "list_albums",
        "List Lightroom albums and folders as hierarchical 'Folder / Album' paths with IDs, subtypes, and optional budgeted photo counts.",
        ctx.icons,
      ),
      inputSchema: z.object({
        query: z
          .string()
          .max(200)
          .optional()
          .describe("Case-insensitive substring matched against full 'Folder / Album' paths."),
        subtype: z
          .enum(["collection", "collection_set", "project", "project_set"])
          .optional()
          .describe("Filter by album subtype ('collection', 'collection_set', 'project', or 'project_set')."),
        parent_id: lrHexIdSchema("parent album ID")
          .optional()
          .describe("Return only direct children of this folder or project_set ID."),
        include_folders: z
          .boolean()
          .optional()
          .default(true)
          .describe("Include collection_set and project_set folders in results (default: true)."),
        include_counts: z
          .boolean()
          .optional()
          .default(false)
          .describe("Include per-album photo/video counts (budgeted; cached for 10 minutes)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Maximum number of albums to return (1–500)."),
      }),
      outputSchema: z.object({
        albums: z.array(AlbumInfoSchema.extend({ path: z.string() })),
        total_returned: z.number().int(),
        counts_incomplete: z.boolean(),
        uncounted_album_ids: z.array(z.string()),
      }),
    },
    async ({ query, subtype, parent_id, include_folders, include_counts, limit }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          // Fetch full list first (cached 60s in DO) so nested Folder / Album paths always resolve accurately.
          const allResult = await client.listAlbums({ includeCounts: false });
          const pathMap = computeAlbumPaths(allResult.albums);

          const needle = query?.trim().toLowerCase();
          const isFolder = (s: string | null) => s === "collection_set" || s === "project_set";

          // Filter, sort by full path, and slice to `limit` BEFORE counting selected album IDs
          // so enabling `include_counts` never changes which albums are returned or wastes budget.
          const filtered = allResult.albums
            .filter((album) => {
              if (subtype && album.subtype !== subtype) return false;
              if (parent_id && album.parentId !== parent_id) return false;
              if (!include_folders && isFolder(album.subtype)) return false;
              if (needle) {
                const path = (pathMap.get(album.id) ?? album.name ?? "").toLowerCase();
                if (!path.includes(needle)) return false;
              }
              return true;
            })
            .map((album) => ({
              ...album,
              path: pathMap.get(album.id) ?? album.name ?? "(untitled)",
            }))
            .sort((a, b) => a.path.localeCompare(b.path));

          let sliced = limit !== undefined ? filtered.slice(0, limit) : filtered;
          let countsIncomplete = false;
          let uncountedAlbumIds: string[] = [];

          if (include_counts && sliced.length > 0) {
            const counted = await client.listAlbums({
              includeCounts: true,
              albumIds: sliced.map((a) => a.id),
            });
            const countById = new Map(counted.albums.map((a) => [a.id, a.assetCount]));
            sliced = sliced.map((album) =>
              countById.has(album.id) ? { ...album, assetCount: countById.get(album.id) } : album,
            );
            countsIncomplete = counted.countsIncomplete;
            uncountedAlbumIds = counted.uncountedAlbumIds;
          }

          const returnedIdSet = new Set(sliced.map((a) => a.id));
          const relevantUncounted = uncountedAlbumIds.filter((id) => returnedIdSet.has(id));
          const effectiveIncomplete = countsIncomplete && (relevantUncounted.length > 0 || sliced.length === 0);

          const lines = sliced.map((album) => {
            const tag =
              album.subtype === "collection_set"
                ? "[folder] "
                : album.subtype === "project_set"
                  ? "[project_set] "
                  : album.subtype === "project"
                    ? "[project] "
                    : "";
            const countText =
              include_counts && !isFolder(album.subtype)
                ? `  ${album.assetCount ?? "?"} photo${album.assetCount === 1 ? "" : "s"}`
                : "";
            return `${tag}${album.path} (${album.id})${countText}`;
          });

          const header =
            sliced.length === 0
              ? "No matching Lightroom albums."
              : `${sliced.length} Lightroom album${sliced.length === 1 ? "" : "s"}` +
                (effectiveIncomplete
                  ? ` (${relevantUncounted.length} uncounted due to subrequest budget — call again or filter with query)`
                  : "");

          return structuredResult(
            lines.length > 0 ? `${header}\n${lines.join("\n")}` : header,
            {
              albums: sliced,
              total_returned: sliced.length,
              counts_incomplete: effectiveIncomplete,
              uncounted_album_ids: relevantUncounted,
            },
          );
        },
        extra.mcpReq.signal,
      ),
  );

  // 4. get_album
  server.registerTool(
    "get_album",
    {
      ...buildToolMeta(
        "get_album",
        "Get detailed metadata for a single Lightroom album or folder (name, subtype, sort order, parent, cover, publishInfo).",
        ctx.icons,
      ),
      inputSchema: z.object({
        album_id: lrHexIdSchema("album ID").describe("32-hex Lightroom album ID."),
      }),
      outputSchema: z.object({
        album: AlbumInfoSchema,
      }),
    },
    async ({ album_id }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const album = await client.getAlbum(album_id);
          const text = [
            `Album: ${album.name ?? "(untitled)"} (${album.id})`,
            `Subtype: ${album.subtype ?? "unknown"} | Sort: ${album.sortOrder}`,
            album.parentId ? `Parent: ${album.parentId}` : null,
            album.coverAssetId ? `Cover asset: ${album.coverAssetId}` : null,
            album.updated ? `Updated: ${album.updated}` : null,
          ]
            .filter(Boolean)
            .join("\n");
          return structuredResult(text, { album });
        },
        extra.mcpReq.signal,
      ),
  );

  // 5. list_photos
  server.registerTool(
    "list_photos",
    {
      ...buildToolMeta(
        "list_photos",
        "Search and paginate photos and videos across the catalog or within one album with date, rating, flag, EXIF, keyword, text, location, and orientation filters.",
        ctx.icons,
      ),
      inputSchema: z.object({
        album_id: lrHexIdSchema("album ID")
          .optional()
          .describe("Search inside one album ID; omit to search the entire catalog."),
        captured_after: z
          .string()
          .max(40)
          .optional()
          .describe("Lower capture-date bound ('YYYY-MM-DD' or 'YYYY-MM-DDTHH:MM:SS')."),
        captured_before: z
          .string()
          .max(40)
          .optional()
          .describe("Upper capture-date bound ('YYYY-MM-DD' or 'YYYY-MM-DDTHH:MM:SS'). Omit captured_after for reverse chronological scans."),
        include_undated: z
          .boolean()
          .optional()
          .describe("Include assets without a capture date."),
        subtype: z
          .enum(["image", "video", "all"])
          .optional()
          .describe("Filter by asset type: 'image', 'video', or 'all' (default)."),
        keyword: z
          .string()
          .max(200)
          .optional()
          .describe("Exact case-insensitive keyword tag match."),
        text: z
          .string()
          .max(200)
          .optional()
          .describe("Case-insensitive substring matched against photo title or caption."),
        has_gps: z
          .boolean()
          .optional()
          .describe("Filter to photos with (true) or without (false) GPS coordinates."),
        location: z
          .string()
          .max(200)
          .optional()
          .describe("Case-insensitive substring matched against IPTC location (sublocation, city, state, country)."),
        orientation: z
          .enum(["landscape", "portrait", "square"])
          .optional()
          .describe("Filter by display orientation after crop and EXIF rotation."),
        min_rating: z.number().int().min(0).max(5).optional().describe("Minimum star rating (0–5)."),
        max_rating: z.number().int().min(0).max(5).optional().describe("Maximum star rating (0–5)."),
        unrated: z
          .boolean()
          .optional()
          .describe("When true, return only unrated (0-star) photos; when false, only rated photos."),
        flag: z
          .enum(["pick", "reject", "unflagged"])
          .optional()
          .describe("Filter by review flag ('pick', 'reject', or 'unflagged')."),
        hour_from: z
          .number()
          .int()
          .min(0)
          .max(23)
          .optional()
          .describe("Start hour of day (0–23, camera local time; wraps midnight when hour_from > hour_to)."),
        hour_to: z
          .number()
          .int()
          .min(0)
          .max(23)
          .optional()
          .describe("End hour of day (0–23, camera local time)."),
        min_fnumber: z.number().min(0.5).max(128).optional().describe("Minimum f-number (e.g. 8 for f/8 or narrower)."),
        max_fnumber: z.number().min(0.5).max(128).optional().describe("Maximum f-number (e.g. 2 for f/2 or wider)."),
        camera: z.string().max(120).optional().describe("Case-insensitive substring matched against camera make/model."),
        lens: z.string().max(120).optional().describe("Case-insensitive substring matched against lens name."),
        edited: z
          .boolean()
          .optional()
          .describe("Filter to photos that have (true) or have not (false) been edited after import."),
        sort: z
          .enum(["captureDateAsc", "captureDateDesc", "customAsc"])
          .optional()
          .describe("Sort order ('customAsc' requires album_id)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .default(50)
          .describe("Maximum matching photos to return in this page (1–200, default 50)."),
        cursor: z
          .string()
          .max(4096)
          .optional()
          .describe("Opaque signed pagination cursor returned by a previous list_photos call with the same filters."),
      }),
      outputSchema: z.object({
        items: z.array(AssetSummarySchema),
        total_returned: z.number().int(),
        has_more: z.boolean(),
        next_cursor: z.string().nullable(),
        truncated_by_budget: z.boolean(),
        pages_scanned: z.number().int(),
      }),
    },
    async (args, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const onProgress = createProgressNotifier(extra);
          const res = await client.listPhotos({
            albumId: args.album_id,
            capturedAfter: args.captured_after,
            capturedBefore: args.captured_before,
            includeUndated: args.include_undated,
            subtype: args.subtype,
            keyword: args.keyword,
            text: args.text,
            hasGps: args.has_gps,
            locationText: args.location,
            orientation: args.orientation,
            minRating: args.min_rating,
            maxRating: args.max_rating,
            unrated: args.unrated,
            flag: args.flag,
            hourFrom: args.hour_from,
            hourTo: args.hour_to,
            minFnumber: args.min_fnumber,
            maxFnumber: args.max_fnumber,
            camera: args.camera,
            lens: args.lens,
            edited: args.edited,
            sort: args.sort,
            limit: args.limit,
            cursor: args.cursor,
            ...(onProgress ? { onProgress } : {}),
          });
          const truncated = Boolean(res.truncatedByBudget);
          const pages = res.pagesScanned ?? 0;
          const notes = [
            `scanned ${pages} page${pages === 1 ? "" : "s"}`,
            res.hasMore && res.nextCursor
              ? `more available (next_cursor=${res.nextCursor})`
              : res.hasMore
                ? "more available (pass next_cursor to continue)"
                : null,
            truncated ? "paused at scan budget" : null,
          ].filter(Boolean);
          const header = `${res.totalReturned} photo${res.totalReturned === 1 ? "" : "s"} (${notes.join("; ")})`;
          const lines = res.items.map(formatPhotoLine);
          return structuredResult(
            lines.length > 0 ? `${header}\n${lines.join("\n")}` : header,
            {
              items: res.items,
              total_returned: res.totalReturned,
              has_more: res.hasMore,
              next_cursor: res.nextCursor,
              truncated_by_budget: truncated,
              pages_scanned: pages,
            },
          );
        },
        extra.mcpReq.signal,
      ),
  );

  // 6. get_photo
  server.registerTool(
    "get_photo",
    {
      ...buildToolMeta(
        "get_photo",
        "Get complete metadata for one Lightroom photo or video, including EXIF, IPTC location, keywords, rendition availability/validity, and optional develop XMP settings.",
        ctx.icons,
      ),
      inputSchema: z.object({
        asset_id: lrHexIdSchema("asset ID").describe("32-hex Lightroom asset ID."),
        develop_mode: z
          .enum(["none", "summary", "full"])
          .optional()
          .default("summary")
          .describe("Develop XMP detail level: 'none' (skip XMP), 'summary' (key sliders, default), or 'full' (all grouped sliders + raw XML)."),
      }),
      outputSchema: z.object({
        asset: AssetDetailSchema,
      }),
    },
    async ({ asset_id, develop_mode }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const asset = await client.getPhoto(asset_id, { xmpMode: develop_mode });
          return structuredResult(formatPhotoDetailText(asset), { asset });
        },
        extra.mcpReq.signal,
      ),
  );

  // 7. get_photos
  server.registerTool(
    "get_photos",
    {
      ...buildToolMeta(
        "get_photos",
        "Fetch normalized metadata summaries for 1 to 100 Lightroom photos/videos in a single catalog batch lookup.",
        ctx.icons,
      ),
      inputSchema: z.object({
        asset_ids: z
          .array(lrHexIdSchema("asset ID"))
          .min(1)
          .max(100)
          .describe("1 to 100 32-hex Lightroom asset IDs to fetch."),
      }),
      outputSchema: z.object({
        items: z.array(AssetSummarySchema),
        total_returned: z.number().int(),
        missing_ids: z.array(z.string()),
      }),
    },
    async ({ asset_ids }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const onProgress = createProgressNotifier(extra);
          const items = await client.getPhotosByIds(asset_ids);
          if (onProgress && asset_ids.length > 1) {
            await onProgress({
              progress: asset_ids.length,
              total: asset_ids.length,
              message: `Fetched ${items.length} of ${asset_ids.length} Lightroom photos.`,
            });
          }
          const foundIds = new Set(items.map((item) => item.id.toLowerCase()));
          const seenMissing = new Set<string>();
          const missingIds: string[] = [];
          for (const id of asset_ids) {
            const lower = id.toLowerCase();
            if (!foundIds.has(lower) && !seenMissing.has(lower)) {
              seenMissing.add(lower);
              missingIds.push(id);
            }
          }
          const header =
            `Found ${items.length} of ${asset_ids.length} requested photo${asset_ids.length === 1 ? "" : "s"}` +
            (missingIds.length > 0 ? ` (${missingIds.length} missing: ${missingIds.join(", ")})` : "");
          const lines = items.map(formatPhotoLine);
          return structuredResult(
            lines.length > 0 ? `${header}\n${lines.join("\n")}` : header,
            {
              items,
              total_returned: items.length,
              missing_ids: missingIds,
            },
          );
        },
        extra.mcpReq.signal,
      ),
  );

  // 8. list_presets
  server.registerTool(
    "list_presets",
    {
      ...buildToolMeta(
        "list_presets",
        "List Lightroom develop presets and camera profiles stored in the user's cloud catalog, filterable by subtype, group, name, and favorite status.",
        ctx.icons,
      ),
      inputSchema: z.object({
        subtype: z
          .enum(["preset", "profile", "all"])
          .optional()
          .default("all")
          .describe("Filter by 'preset', 'profile', or 'all' (default)."),
        group: z
          .string()
          .max(120)
          .optional()
          .describe("Case-insensitive substring matched against preset/profile group name."),
        name: z
          .string()
          .max(120)
          .optional()
          .describe("Case-insensitive substring matched against preset/profile name."),
        favorite: z
          .boolean()
          .optional()
          .describe("Filter by favorite status."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .default(100)
          .describe("Maximum number of presets/profiles to return (1–500, default 100)."),
      }),
      outputSchema: z.object({
        items: z.array(PresetInfoSchema),
        total_returned: z.number().int(),
      }),
    },
    async ({ subtype, group, name, favorite, limit }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const items = await client.listPresets({ subtype, group, name, favorite, limit });
          const header = `${items.length} preset${items.length === 1 ? "" : "s"}/profile${items.length === 1 ? "" : "s"}`;
          const lines = items.map(
            (p) =>
              `[${p.subtype}] ${p.group ? `${p.group} / ` : ""}${p.name ?? "(unnamed)"} (${p.id})` +
              (p.favorite ? " ★" : ""),
          );
          return structuredResult(
            lines.length > 0 ? `${header}\n${lines.join("\n")}` : "No matching presets or profiles.",
            {
              items,
              total_returned: items.length,
            },
          );
        },
        extra.mcpReq.signal,
      ),
  );
}
