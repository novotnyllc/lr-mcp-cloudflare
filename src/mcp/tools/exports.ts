import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { signToken, verifyToken } from "../../crypto/hmac.ts";
import { mintTransferToken } from "../../routes/transfers.ts";
import {
  isAdobeReauthRequiredError,
  LrApiError,
  LR_HEX_ID_REGEX,
  type ExportHandlePayload,
  type ExportKind,
} from "../../types.ts";
import {
  buildToolMeta,
  createProgressNotifier,
  formatToolError,
  isAbortError,
  lrHexIdSchema,
  runTool,
  structuredResult,
  type ToolContext,
} from "../metadata.ts";

/** Hard cumulative base64 response budget for `view_photos` (KTD7, AE5). */
export const MAX_VIEW_BASE64_BYTES = 3_500_000;
export const VIEW_FETCH_CONCURRENCY = 4;

const EXPORT_HANDLE_DOMAIN = "lr-mcp:export-v1" as const;
const EXPORT_HANDLE_TTL_SECONDS = 3600;
const DOWNLOAD_URL_TTL_SECONDS = 600;

/**
 * Encodes bytes to standard Base64 in 24 KiB (multiple of 3) chunks so
 * intermediate slices produce no padding and avoid blowing call-stack limits.
 */
function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const chunkSize = 24_576; // 3 * 8192 bytes -> exact base64 blocks
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
    let binary = "";
    for (let i = 0; i < slice.length; i++) {
      binary += String.fromCharCode(slice[i]);
    }
    parts.push(btoa(binary));
  }
  return parts.join("");
}

const ExportStatusOutputSchema = z.object({
  status: z.enum(["ready", "pending", "unentitled", "unsupported"]),
  asset_id: z.string(),
  kind: z.enum(["2560", "fullsize", "c2pa_export"]),
  export_handle: z.string().optional(),
  download_url: z.string().optional(),
  expires_at: z.number().int().optional(),
  message: z.string(),
});

function formatExportMessage(
  status: "ready" | "pending" | "unentitled" | "unsupported",
  kind: ExportKind,
  assetId: string,
  downloadUrl?: string,
  exportHandle?: string,
): string {
  switch (status) {
    case "ready":
      return (
        `Export (${kind}) for asset ${assetId} is ready. ` +
        `Download URL (valid for 10 minutes): ${downloadUrl}`
      );
    case "pending":
      return (
        `Export (${kind}) for asset ${assetId} is still generating on Adobe Lightroom. ` +
        `Poll get_export with export_handle="${exportHandle}" shortly.`
      );
    case "unentitled":
      return (
        `Adobe denied access (HTTP 403) to ${kind} export for asset ${assetId}. ` +
        "The registered Adobe Developer Console API key may require high-resolution or C2PA export entitlement."
      );
    case "unsupported":
      return `Adobe Lightroom does not support ${kind} export for asset ${assetId} (for example, videos or unsupported formats).`;
  }
}

export function registerExportTools(server: McpServer, ctx: ToolContext): void {
  // 14. view_photos (omits outputSchema per KTD7 to preserve ImageContent compatibility)
  server.registerTool(
    "view_photos",
    {
      ...buildToolMeta(
        "view_photos",
        "Fetch 1 to 12 photo renditions inline for visual inspection (bounded concurrency, partial-failure isolation, and 3.5 MB cumulative base64 cap).",
        ctx.icons,
      ),
      inputSchema: z.object({
        asset_ids: z
          .array(lrHexIdSchema("asset ID"))
          .min(1)
          .max(12)
          .describe("1 to 12 32-hex Lightroom asset IDs to view inline."),
        size: z
          .enum(["thumbnail2x", "640", "1280", "2048"])
          .optional()
          .default("640")
          .describe("Rendition long-edge size: 'thumbnail2x', '640' (default), '1280', or '2048'."),
      }),
    },
    async ({ asset_ids, size }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const signal = extra.mcpReq.signal;
          const client = ctx.client.withSignal(signal);
          const onProgress = createProgressNotifier(extra);

          // Deduplicate while preserving requested order.
          const seen = new Set<string>();
          const orderedIds: string[] = [];
          for (const id of asset_ids) {
            const lower = id.toLowerCase();
            if (!seen.has(lower)) {
              seen.add(lower);
              orderedIds.push(id);
            }
          }

          type FetchSlot =
            | { kind: "image"; assetId: string; bytes?: Uint8Array<ArrayBuffer>; mimeType: string }
            | { kind: "omitted"; assetId: string }
            | { kind: "error"; assetId: string; error: string };

          const slots: Array<FetchSlot | undefined> = new Array(orderedIds.length);
          const imageBlocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
          const returnedIds: string[] = [];
          const errors: Array<{ asset_id: string; error: string }> = [];
          const omittedAssetIds: string[] = [];
          let cumulativeBase64Bytes = 0;
          let nextToEmit = 0;
          let completed = 0;

          const remainingRawBudget = () =>
            Math.floor(Math.max(0, MAX_VIEW_BASE64_BYTES - cumulativeBase64Bytes) / 4) * 3;

          // Encode completed slots in input order as soon as the head slot settles,
          // releasing raw byte buffers immediately to keep Worker memory bounded.
          const drainReadySlots = () => {
            while (nextToEmit < slots.length && slots[nextToEmit] !== undefined) {
              const slot = slots[nextToEmit]!;
              nextToEmit += 1;
              if (slot.kind === "error") {
                errors.push({ asset_id: slot.assetId, error: slot.error });
                continue;
              }
              if (slot.kind === "omitted") {
                omittedAssetIds.push(slot.assetId);
                continue;
              }
              const bytes = slot.bytes;
              slot.bytes = undefined;
              if (!bytes) continue;

              const encodedLength = Math.ceil(bytes.byteLength / 3) * 4;
              if (cumulativeBase64Bytes + encodedLength > MAX_VIEW_BASE64_BYTES) {
                omittedAssetIds.push(slot.assetId);
                continue;
              }

              const base64 = bytesToBase64(bytes);
              cumulativeBase64Bytes += base64.length;
              returnedIds.push(slot.assetId);
              imageBlocks.push({
                type: "image",
                data: base64,
                mimeType: slot.mimeType,
              });
            }
          };

          let nextIndex = 0;
          let fatalReauthError: unknown = null;
          let fatalAbortError: unknown = null;

          const worker = async () => {
            while (!fatalReauthError && !fatalAbortError && !signal.aborted) {
              const idx = nextIndex++;
              if (idx >= orderedIds.length) break;
              if (signal.aborted) break;
              const assetId = orderedIds[idx];
              const maxRaw = remainingRawBudget();
              if (maxRaw <= 0) {
                slots[idx] = { kind: "omitted", assetId };
                drainReadySlots();
                completed += 1;
                if (onProgress && !signal.aborted) {
                  await onProgress({
                    progress: completed,
                    total: orderedIds.length,
                    message: `Processed ${completed} of ${orderedIds.length} photo${orderedIds.length === 1 ? "" : "s"}.`,
                  });
                }
                continue;
              }
              try {
                const rendition = await client.getRenditionBytes(assetId, size, maxRaw);
                slots[idx] = {
                  kind: "image",
                  assetId,
                  bytes: rendition.bytes,
                  mimeType: rendition.contentType || "image/jpeg",
                };
              } catch (err) {
                if (isAdobeReauthRequiredError(err)) {
                  fatalReauthError = err;
                  return;
                }
                if (signal.aborted || isAbortError(err)) {
                  fatalAbortError = err;
                  return;
                }
                if (err instanceof LrApiError && (err.subtype === "ResponseTooLarge" || err.status === 413)) {
                  slots[idx] = { kind: "omitted", assetId };
                } else {
                  slots[idx] = {
                    kind: "error",
                    assetId,
                    error: formatToolError(err),
                  };
                }
              }
              drainReadySlots();
              completed += 1;
              if (onProgress && !signal.aborted) {
                await onProgress({
                  progress: completed,
                  total: orderedIds.length,
                  message: `Processed ${completed} of ${orderedIds.length} photo${orderedIds.length === 1 ? "" : "s"}.`,
                });
              }
            }
          };

          const workerCount = Math.min(VIEW_FETCH_CONCURRENCY, orderedIds.length);
          await Promise.all(Array.from({ length: workerCount }, () => worker()));

          if (fatalReauthError) {
            throw fatalReauthError;
          }
          if (fatalAbortError || signal.aborted) {
            throw fatalAbortError ?? signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
          }

          drainReadySlots();

          const summaryLines = [
            `Returned ${returnedIds.length} of ${orderedIds.length} photo${orderedIds.length === 1 ? "" : "s"} ` +
              `(size=${size}, encoded=${cumulativeBase64Bytes} bytes / ${MAX_VIEW_BASE64_BYTES} byte budget).`,
          ];
          if (returnedIds.length > 0) {
            summaryLines.push(`returned_asset_ids: ${returnedIds.join(", ")}`);
          }
          if (errors.length > 0) {
            summaryLines.push(
              `errors (${errors.length}):\n` +
                errors.map((e) => `- ${e.asset_id}: ${e.error}`).join("\n"),
            );
          }
          if (omittedAssetIds.length > 0) {
            const singleTooLargeHint =
              returnedIds.length === 0
                ? " Try a smaller size (e.g. '1280' or '640') or use request_export for high-resolution download."
                : " Call view_photos again with those remaining asset_ids (or use a smaller size such as '1280' or '640').";
            summaryLines.push(
              `omitted_asset_ids (${omittedAssetIds.length}, 3.5 MB response budget reached): ${omittedAssetIds.join(", ")}.${singleTooLargeHint}`,
            );
          }

          if (returnedIds.length === 0 && errors.length === orderedIds.length) {
            return {
              isError: true,
              content: [{ type: "text" as const, text: summaryLines.join("\n") }],
            };
          }

          return {
            content: [
              { type: "text" as const, text: summaryLines.join("\n") },
              ...imageBlocks,
            ],
          };
        },
        extra.mcpReq.signal,
      ),
  );

  // 15. request_export
  server.registerTool(
    "request_export",
    {
      ...buildToolMeta(
        "request_export",
        "Request an on-demand 2560, fullsize, or August 2026 C2PA signed JPEG export from Adobe Lightroom. Returns a 10-minute signed download URL if ready or an export_handle to poll with get_export.",
        ctx.icons,
      ),
      inputSchema: z.object({
        asset_id: lrHexIdSchema("asset ID").describe("32-hex Lightroom asset ID to export."),
        kind: z
          .enum(["2560", "fullsize", "c2pa_export"])
          .describe("Export type: '2560', 'fullsize', or 'c2pa_export' (C2PA signed JPEG)."),
        long_side: z
          .enum(["2048", "4096", "fullsize"])
          .optional()
          .describe("Long-edge resolution for 'c2pa_export' ('2048', '4096', or 'fullsize'; default '2048')."),
        gain_map: z
          .boolean()
          .optional()
          .describe("Include HDR gain map in 'c2pa_export' output."),
        include_actions: z
          .boolean()
          .optional()
          .describe("Include C2PA edit_list actions assertion in 'c2pa_export' manifest."),
        include_author: z
          .boolean()
          .optional()
          .describe("Include C2PA producer/author assertion in 'c2pa_export' manifest."),
        filename: z
          .string()
          .max(255)
          .optional()
          .describe("Optional download filename hint (defaults to '<asset_id>.jpg')."),
      }),
      outputSchema: ExportStatusOutputSchema,
    },
    async ({ asset_id, kind, long_side, gain_map, include_actions, include_author, filename }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const onProgress = createProgressNotifier(extra);
          const res = await client.requestExport(
            {
              assetId: asset_id,
              kind,
              ...(long_side !== undefined ? { longSide: long_side } : {}),
              ...(gain_map !== undefined ? { gainMap: gain_map } : {}),
              ...(include_actions !== undefined || include_author !== undefined
                ? {
                    c2paSettings: {
                      ...(include_actions !== undefined ? { includeActions: include_actions } : {}),
                      ...(include_author !== undefined ? { includeAuthor: include_author } : {}),
                    },
                  }
                : {}),
            },
            onProgress ? { onProgress } : undefined,
          );

          const now = Math.floor(Date.now() / 1000);
          const origin = ctx.env.PUBLIC_ORIGIN.replace(/\/+$/, "");

          if (res.status === "unentitled" || res.status === "unsupported" || !res.targetPath) {
            const finalStatus = res.status === "unentitled" ? "unentitled" : "unsupported";
            const message = formatExportMessage(finalStatus, kind, asset_id);
            return structuredResult(message, {
              status: finalStatus,
              asset_id,
              kind,
              message,
            });
          }

          const handlePayload: ExportHandlePayload = {
            v: 1,
            accountId: ctx.props.accountId,
            catalogId: res.catalogId,
            assetId: asset_id,
            kind,
            targetPath: res.targetPath,
            ...(filename ? { filename } : {}),
            exp: now + EXPORT_HANDLE_TTL_SECONDS,
          };
          const exportHandle = await signToken(
            ctx.env.ADOBE_CLIENT_SECRET,
            EXPORT_HANDLE_DOMAIN,
            handlePayload,
          );

          if (res.status === "ready") {
            const expiresAt = now + DOWNLOAD_URL_TTL_SECONDS;
            const downloadToken = await mintTransferToken(ctx.env.ADOBE_CLIENT_SECRET, {
              v: 1,
              kind: "download",
              accountId: ctx.props.accountId,
              email: ctx.props.email,
              catalogId: res.catalogId,
              assetId: asset_id,
              targetPath: res.targetPath,
              ...(filename ? { filename } : {}),
              exp: expiresAt,
            });
            const downloadUrl = `${origin}/download/${downloadToken}`;
            const message = formatExportMessage("ready", kind, asset_id, downloadUrl, exportHandle);
            return structuredResult(message, {
              status: "ready",
              asset_id,
              kind,
              export_handle: exportHandle,
              download_url: downloadUrl,
              expires_at: expiresAt,
              message,
            });
          }

          const message = formatExportMessage("pending", kind, asset_id, undefined, exportHandle);
          return structuredResult(message, {
            status: "pending",
            asset_id,
            kind,
            export_handle: exportHandle,
            message,
          });
        },
        extra.mcpReq.signal,
      ),
  );

  // 16. get_export
  server.registerTool(
    "get_export",
    {
      ...buildToolMeta(
        "get_export",
        "Check readiness of an export started by request_export and mint a 10-minute edge-verified signed download URL once ready.",
        ctx.icons,
      ),
      inputSchema: z.object({
        export_handle: z
          .string()
          .min(10)
          .max(4096)
          .describe("Signed export_handle returned by request_export."),
        filename: z
          .string()
          .max(255)
          .optional()
          .describe("Optional download filename hint (defaults to '<asset_id>.jpg')."),
      }),
      outputSchema: ExportStatusOutputSchema,
    },
    async ({ export_handle, filename }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const verified = await verifyToken<ExportHandlePayload>(
            ctx.env.ADOBE_CLIENT_SECRET,
            EXPORT_HANDLE_DOMAIN,
            export_handle,
          );
          if (!verified.ok) {
            throw new Error(
              verified.reason === "expired"
                ? "Export handle expired. Call request_export to start a new export."
                : "Invalid export_handle signature or format.",
            );
          }
          const payload = verified.payload;
          if (
            payload.v !== 1 ||
            payload.accountId !== ctx.props.accountId ||
            !LR_HEX_ID_REGEX.test(payload.catalogId) ||
            !LR_HEX_ID_REGEX.test(payload.assetId)
          ) {
            throw new Error("Export handle does not belong to the current Lightroom account.");
          }

          const probeStatus = await client.probeReady(payload.targetPath);
          const now = Math.floor(Date.now() / 1000);
          const origin = ctx.env.PUBLIC_ORIGIN.replace(/\/+$/, "");

          if (probeStatus === "ready") {
            const expiresAt = now + DOWNLOAD_URL_TTL_SECONDS;
            const effectiveFilename = filename ?? payload.filename;
            const downloadToken = await mintTransferToken(ctx.env.ADOBE_CLIENT_SECRET, {
              v: 1,
              kind: "download",
              accountId: ctx.props.accountId,
              email: ctx.props.email,
              catalogId: payload.catalogId,
              assetId: payload.assetId,
              targetPath: payload.targetPath,
              ...(effectiveFilename ? { filename: effectiveFilename } : {}),
              exp: expiresAt,
            });
            const downloadUrl = `${origin}/download/${downloadToken}`;
            const message = formatExportMessage("ready", payload.kind, payload.assetId, downloadUrl, export_handle);
            return structuredResult(message, {
              status: "ready",
              asset_id: payload.assetId,
              kind: payload.kind,
              export_handle,
              download_url: downloadUrl,
              expires_at: expiresAt,
              message,
            });
          }

          const message = formatExportMessage(probeStatus, payload.kind, payload.assetId, undefined, export_handle);
          return structuredResult(message, {
            status: probeStatus,
            asset_id: payload.assetId,
            kind: payload.kind,
            export_handle,
            message,
          });
        },
        extra.mcpReq.signal,
      ),
  );
}
