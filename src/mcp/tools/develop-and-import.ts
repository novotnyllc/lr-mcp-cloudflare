import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MAX_SOURCE_URL_IMPORT_BYTES } from "../../lightroom/client.ts";
import { normalizeMasterMediaType } from "../../lightroom/media-type.ts";
import { parseDevelopXmp } from "../../lightroom/xmp.ts";
import { MAX_UPLOAD_CHUNK_BYTES, mintTransferToken } from "../../routes/transfers.ts";
import {
  checkDestructiveConfirmation,
  formatSafeUrlForPrompt,
  sanitizePromptValue,
} from "../confirmation.ts";
import {
  buildToolMeta,
  createWriteScopeChallenge,
  DevelopSettingsSchema,
  lrHexIdSchema,
  runTool,
  structuredResult,
  type ToolContext,
} from "../metadata.ts";

const UPLOAD_URL_TTL_SECONDS = 600;
const SHA256_REGEX = /^[a-fA-F0-9]{64}$/;

export function registerDevelopAndImportTools(server: McpServer, ctx: ToolContext): void {
  const writeScopeChallenge = createWriteScopeChallenge(ctx.grantedScopes);
  // 17. get_develop_xmp
  server.registerTool(
    "get_develop_xmp",
    {
      ...buildToolMeta(
        "get_develop_xmp",
        "Fetch and parse an asset's external Camera Raw develop XMP settings (summary or full grouped sliders + raw XML).",
        ctx.icons,
      ),
      inputSchema: z.object({
        asset_id: lrHexIdSchema("asset ID").describe("32-hex Lightroom asset ID."),
        mode: z
          .enum(["summary", "full"])
          .optional()
          .default("summary")
          .describe("Detail level: 'summary' (key sliders + crop/mask flags, default) or 'full' (all grouped sliders + raw XML)."),
      }),
      outputSchema: z.object({
        asset_id: z.string(),
        has_develop_xmp: z.boolean(),
        develop: DevelopSettingsSchema.nullable(),
        message: z.string(),
      }),
    },
    async ({ asset_id, mode }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const xml = await client.getDevelopXmp(asset_id);
          if (xml === null) {
            const message = `Asset ${asset_id} has no external develop XMP.`;
            return structuredResult(message, {
              asset_id,
              has_develop_xmp: false,
              develop: null,
              message,
            });
          }
          const develop = parseDevelopXmp(xml, mode);
          const summaryPairs = Object.entries(develop.summary)
            .slice(0, 12)
            .map(([k, v]) => `${k}=${v}`);
          const message =
            `Develop XMP (${mode}) for ${asset_id}: ${summaryPairs.length > 0 ? summaryPairs.join(", ") : "parsed"}` +
            ` (crop=${develop.hasCrop ? "yes" : "no"}, localAdjustments=${develop.hasLocalAdjustments ? "yes" : "no"}).`;
          return structuredResult(message, {
            asset_id,
            has_develop_xmp: true,
            develop,
            message,
          });
        },
        extra.mcpReq.signal,
      ),
  );

  // 18. set_develop_xmp (destructive!)
  server.registerTool(
    "set_develop_xmp",
    {
      ...buildToolMeta(
        "set_develop_xmp",
        "DESTRUCTIVE: Overwrite an asset's external develop XMP packet via PUT /xmp/develop, either from a validated complete XMP/RDF XML packet or by copying from another edited asset (stripping source crop, upright/transform, spot removal, and masks by default while preserving target crop).",
        ctx.icons,
      ),
      scopeChallenge: writeScopeChallenge,
      inputSchema: z.object({
        asset_id: lrHexIdSchema("target asset ID").describe("32-hex Lightroom target asset ID to overwrite."),
        xmp_xml: z
          .string()
          .min(1)
          .max(2_000_000)
          .optional()
          .describe("Complete Adobe Camera Raw XMP/RDF XML packet (partial XML fragments are rejected). Provide either xmp_xml or copy_from_asset_id."),
        copy_from_asset_id: lrHexIdSchema("source asset ID")
          .optional()
          .describe("32-hex Lightroom source asset ID to copy develop XMP from. Strips crop, transform/upright, spot removal, and masks by default."),
        include_geometry: z
          .boolean()
          .optional()
          .default(false)
          .describe("Only for copy_from_asset_id: when true, copies crop, transform/upright, spot removal, and masks instead of stripping them (default: false)."),
      }),
      outputSchema: z.object({
        asset_id: z.string(),
        updated: z.boolean(),
        mode: z.enum(["raw_xmp", "copy_from_asset"]),
        source_asset_id: z.string().nullable(),
        geometry_stripped: z.boolean(),
        message: z.string(),
      }),
    },
    async ({ asset_id, xmp_xml, copy_from_asset_id, include_geometry }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          if ((xmp_xml === undefined) === (copy_from_asset_id === undefined)) {
            throw new Error("Provide exactly one of xmp_xml or copy_from_asset_id.");
          }
          const confirmation = await checkDestructiveConfirmation(ctx.confirmationCodec, extra, {
            tool: "set_develop_xmp",
            era: ctx.era,
            canonicalArgs: { asset_id, xmp_xml, copy_from_asset_id, include_geometry },
            message:
              xmp_xml !== undefined
                ? `Overwrite external develop XMP settings on Lightroom asset ${asset_id} from the provided XMP/RDF XML packet? Existing external develop settings on this asset will be replaced.`
                : `Overwrite external develop XMP settings on Lightroom asset ${asset_id} by copying from ${copy_from_asset_id}` +
                  `${include_geometry ? " (including crop, transform, spot removal, and masks)" : " (stripping source geometry and preserving target crop)"}?`,
          });
          if (!confirmation.proceed) return confirmation.response;

          const client = ctx.client.withSignal(extra.mcpReq.signal);
          await client.setDevelopXmp(asset_id, {
            ...(xmp_xml !== undefined ? { xmpXml: xmp_xml } : {}),
            ...(copy_from_asset_id !== undefined ? { copyFromAssetId: copy_from_asset_id } : {}),
            includeGeometry: include_geometry,
          });
          const mode = xmp_xml !== undefined ? "raw_xmp" : "copy_from_asset";
          const geometryStripped = mode === "copy_from_asset" && !include_geometry;
          const message =
            mode === "raw_xmp"
              ? `Overwrote develop XMP on asset ${asset_id} from validated XMP/RDF packet.`
              : `Copied develop XMP from ${copy_from_asset_id} to ${asset_id}` +
                (geometryStripped
                  ? " (stripped source crop/transform/spot/mask geometry and preserved target crop)."
                  : " (included source geometry and local adjustments).");
          return structuredResult(message, {
            asset_id,
            updated: true,
            mode,
            source_asset_id: copy_from_asset_id ?? null,
            geometry_stripped: geometryStripped,
            message,
          });
        },
        extra.mcpReq.signal,
      ),
  );

  // 19. import_photo (destructive & irreversible, open-world)
  server.registerTool(
    "import_photo",
    {
      ...buildToolMeta(
        "import_photo",
        "IRREVERSIBLE: Import a new photo or video into Adobe Lightroom cloud storage via a public HTTPS source_url or an orphan-free 10-minute signed upload_session URL. Adobe Partner API v2 provides NO asset-deletion endpoint.",
        ctx.icons,
      ),
      scopeChallenge: writeScopeChallenge,
      inputSchema: z.object({
        mode: z
          .enum(["source_url", "upload_session"])
          .describe(
            `'source_url' fetches and imports a public HTTPS URL directly (hard-capped at 32 MiB / ${MAX_SOURCE_URL_IMPORT_BYTES} bytes in-isolate); ` +
              "'upload_session' mints a 10-minute signed PUT /upload/:token URL with deferred asset creation and chunked streaming up to 500 MiB.",
          ),
        source_url: z
          .string()
          .url()
          .max(2048)
          .optional()
          .describe("Public HTTPS URL of the photo/video to import (required when mode='source_url')."),
        filename: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .describe("Original filename with extension (e.g. 'IMG_1234.JPG', 'DSC0001.ARW', 'CLIP.MP4')."),
        content_type: z
          .string()
          .max(120)
          .optional()
          .describe("Optional MIME type (image/*, video/*, or application/octet-stream)."),
        capture_date: z
          .string()
          .max(40)
          .optional()
          .describe("Optional capture timestamp ('YYYY-MM-DDTHH:MM:SS')."),
        sha256: z
          .string()
          .regex(SHA256_REGEX, "Expected a 64-character hexadecimal SHA-256 digest.")
          .optional()
          .describe("Optional 64-hex SHA-256 digest for duplicate detection before creating any asset."),
        max_bytes: z
          .number()
          .int()
          .min(1)
          .max(500 * 1024 * 1024)
          .optional()
          .describe(
            "Optional maximum upload size in bytes (up to 500 MiB for upload_session; clamped to 32 MiB in source_url mode — use upload_session for larger files).",
          ),
        album_id: lrHexIdSchema("project album ID")
          .optional()
          .describe("Optional server-owned project album ID to add the imported asset to (source_url mode)."),
      }),
      outputSchema: z.object({
        status: z.enum(["imported", "duplicate", "upload_ready", "rejected"]),
        asset_id: z.string().optional(),
        existing_asset_id: z.string().optional(),
        upload_url: z.string().optional(),
        expires_at: z.number().int().optional(),
        max_chunk_bytes: z.number().int().optional(),
        bytes_uploaded: z.number().int().optional(),
        sha256: z.string().optional(),
        message: z.string(),
      }),
    },
    async ({ mode, source_url, filename, content_type, capture_date, sha256, max_bytes, album_id }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const safeFilename = sanitizePromptValue(filename);
          const safeSourceUrl = formatSafeUrlForPrompt(source_url);
          const confirmation = await checkDestructiveConfirmation(ctx.confirmationCodec, extra, {
            tool: "import_photo",
            era: ctx.era,
            canonicalArgs: {
              filename,
              mode,
              source_url,
              content_type,
              capture_date,
              max_bytes,
              album_id,
              sha256,
            },
            message:
              mode === "source_url"
                ? `Irreversibly import "${safeFilename}" into Adobe Lightroom cloud storage from ${safeSourceUrl}` +
                  `${album_id ? ` and add it to project album ${album_id}` : ""}? Adobe Partner API v2 has no asset-deletion endpoint.`
                : `Create a signed upload session to irreversibly import "${safeFilename}" into Adobe Lightroom cloud storage? Once uploaded, Adobe Partner API v2 has no asset-deletion endpoint.`,
          });
          if (!confirmation.proceed) return confirmation.response;

          const client = ctx.client.withSignal(extra.mcpReq.signal);
          if (mode === "source_url") {
            const result = await client.importFromSourceUrl(
              {
                mode: "source_url",
                sourceUrl: source_url,
                filename,
                contentType: content_type,
                captureDate: capture_date,
                sha256,
                maxBytes: max_bytes,
                albumId: album_id,
              },
              ctx.env.PUBLIC_ORIGIN,
            );
            return structuredResult(result.message, {
              status: result.status,
              ...(result.assetId !== undefined ? { asset_id: result.assetId } : {}),
              ...(result.existingAssetId !== undefined ? { existing_asset_id: result.existingAssetId } : {}),
              ...(result.bytesUploaded !== undefined ? { bytes_uploaded: result.bytesUploaded } : {}),
              ...(result.sha256 !== undefined ? { sha256: result.sha256 } : {}),
              message: result.message,
            });
          }

          // upload_session mode: validate optional media type, check storage headroom FIRST,
          // check optional SHA-256 duplicate, and mint a 10-minute sealed PUT /upload/:token URL
          // WITHOUT calling PUT /assets/{id} upfront.
          let normalizedContentType: string | undefined;
          if (content_type !== undefined) {
            const normalized = normalizeMasterMediaType(content_type, { filename });
            if (!normalized) {
              const message =
                "Unsupported content_type. Use image/* (excluding image/svg+xml), video/*, application/octet-stream, or application/octet-stream;video.";
              return structuredResult(message, { status: "rejected", message });
            }
            normalizedContentType = normalized.contentType;
          }

          const account = await client.getAccount();
          if (account.storageAvailableBytes !== null && account.storageAvailableBytes <= 0) {
            const message = "Lightroom has no storage quota available for this import.";
            return structuredResult(message, { status: "rejected", message });
          }

          if (sha256) {
            const duplicate = await client.findDuplicateBySha256(sha256);
            if (duplicate) {
              const message = `An asset with this SHA-256 already exists in Lightroom (${duplicate.id}).`;
              return structuredResult(message, {
                status: "duplicate",
                existing_asset_id: duplicate.id,
                sha256: sha256.toLowerCase(),
                message,
              });
            }
          }

          const catalog = await client.getCatalog();
          const assetId = crypto.randomUUID().replaceAll("-", "");
          const now = Math.floor(Date.now() / 1000);
          const expiresAt = now + UPLOAD_URL_TTL_SECONDS;
          const MAX_UPLOAD_SESSION_BYTES = 500 * 1024 * 1024;
          const requestedCeiling = Math.min(
            max_bytes ?? MAX_UPLOAD_SESSION_BYTES,
            MAX_UPLOAD_SESSION_BYTES,
          );
          const effectiveMaxBytes =
            account.storageAvailableBytes !== null
              ? Math.min(account.storageAvailableBytes, requestedCeiling)
              : requestedCeiling;

          const targetPath = `/v2/catalogs/${catalog.id}/assets/${assetId}/master`;
          const token = await mintTransferToken(ctx.env.ADOBE_CLIENT_SECRET, {
            v: 1,
            kind: "upload",
            accountId: ctx.props.accountId,
            email: ctx.props.email,
            catalogId: catalog.id,
            assetId,
            targetPath,
            filename,
            ...(normalizedContentType ? { contentType: normalizedContentType } : {}),
            ...(capture_date ? { captureDate: capture_date } : {}),
            ...(sha256 ? { sha256: sha256.toLowerCase() } : {}),
            ...(effectiveMaxBytes !== undefined && Number.isSafeInteger(effectiveMaxBytes) && effectiveMaxBytes > 0
              ? { maxBytes: effectiveMaxBytes }
              : {}),
            exp: expiresAt,
          });

          const origin = ctx.env.PUBLIC_ORIGIN.replace(/\/+$/, "");
          const uploadUrl = `${origin}/upload/${token}`;
          const message =
            `Upload session ready for asset ${assetId}. Send PUT to ${uploadUrl} within 10 minutes ` +
            `with Content-Length (<= ${MAX_UPLOAD_CHUNK_BYTES} bytes per request; use Content-Range for larger files). ` +
            "Catalog asset creation is deferred until upload bytes arrive so abandoned sessions leave no orphans. " +
            "Warning: once uploaded, Adobe Partner API v2 has no asset-deletion endpoint.";

          return structuredResult(message, {
            status: "upload_ready",
            asset_id: assetId,
            upload_url: uploadUrl,
            expires_at: expiresAt,
            max_chunk_bytes: MAX_UPLOAD_CHUNK_BYTES,
            ...(sha256 ? { sha256: sha256.toLowerCase() } : {}),
            message,
          });
        },
        extra.mcpReq.signal,
      ),
  );
}
