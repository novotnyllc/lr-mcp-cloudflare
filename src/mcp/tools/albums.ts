import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkDestructiveConfirmation } from "../confirmation.ts";
import {
  AlbumInfoSchema,
  buildToolMeta,
  createWriteScopeChallenge,
  lrHexIdSchema,
  runTool,
  structuredResult,
  type ToolContext,
} from "../metadata.ts";

const HTTP_URL_SCHEMA = z
  .string()
  .url()
  .max(1024)
  .refine((u) => /^https?:\/\//i.test(u), "URL must use http:// or https://.");

const ADOBE_LEX64_ORDER_REGEX = /^[-0-9A-Z_a-z]{1,1024}$/;

export function registerAlbumTools(server: McpServer, ctx: ToolContext): void {
  const writeScopeChallenge = createWriteScopeChallenge(ctx.grantedScopes);
  // 9. create_project_set
  server.registerTool(
    "create_project_set",
    {
      ...buildToolMeta(
        "create_project_set",
        "Create a server-owned project_set folder to organize project albums. Does not modify regular user collection_set folders.",
        ctx.icons,
      ),
      scopeChallenge: writeScopeChallenge,
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .describe("Display name for the new project_set folder."),
        parent_id: lrHexIdSchema("parent project_set ID")
          .optional()
          .describe("Optional parent project_set ID to nest this folder under."),
        remote_id: z
          .string()
          .max(255)
          .optional()
          .describe("Optional external remote ID stored in publishInfo."),
        remote_href: HTTP_URL_SCHEMA
          .optional()
          .describe("Optional external http(s) view URL stored in publishInfo."),
      }),
      outputSchema: z.object({
        album: AlbumInfoSchema,
      }),
    },
    async ({ name, parent_id, remote_id, remote_href }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const album = await client.createProjectSet(name, {
            ...(parent_id !== undefined ? { parentId: parent_id } : {}),
            ...(remote_id !== undefined ? { remoteId: remote_id } : {}),
            ...(remote_href !== undefined ? { remoteHref: remote_href } : {}),
          });
          return structuredResult(
            `Created project_set "${album.name ?? name}" (${album.id}).`,
            { album },
          );
        },
        extra.mcpReq.signal,
      ),
  );

  // 10. create_project_album
  server.registerTool(
    "create_project_album",
    {
      ...buildToolMeta(
        "create_project_album",
        "Create a server-owned project album for curating photos. Regular user collection albums cannot be created via Partner API v2.",
        ctx.icons,
      ),
      scopeChallenge: writeScopeChallenge,
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .describe("Display name for the new project album."),
        parent_id: lrHexIdSchema("parent project_set ID")
          .optional()
          .describe("Optional parent project_set ID to place the album inside."),
        remote_id: z
          .string()
          .max(255)
          .optional()
          .describe("Optional external remote ID stored in publishInfo."),
        remote_href: HTTP_URL_SCHEMA
          .optional()
          .describe("Optional external http(s) view URL stored in publishInfo."),
      }),
      outputSchema: z.object({
        album: AlbumInfoSchema,
      }),
    },
    async ({ name, parent_id, remote_id, remote_href }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const album = await client.createProjectAlbum(name, {
            ...(parent_id !== undefined ? { parentId: parent_id } : {}),
            ...(remote_id !== undefined ? { remoteId: remote_id } : {}),
            ...(remote_href !== undefined ? { remoteHref: remote_href } : {}),
          });
          return structuredResult(
            `Created project album "${album.name ?? name}" (${album.id}).`,
            { album },
          );
        },
        extra.mcpReq.signal,
      ),
  );

  // 11. update_project_album
  server.registerTool(
    "update_project_album",
    {
      ...buildToolMeta(
        "update_project_album",
        "Update metadata on a server-owned project or project_set album (name, parent, cover asset, or publishInfo). Cannot modify user-created collection albums.",
        ctx.icons,
      ),
      scopeChallenge: writeScopeChallenge,
      inputSchema: z.object({
        album_id: lrHexIdSchema("project album ID").describe("32-hex ID of the server-owned project or project_set album."),
        name: z.string().trim().min(1).max(255).optional().describe("New display name."),
        parent_id: lrHexIdSchema("parent project_set ID")
          .nullable()
          .optional()
          .describe("New parent project_set ID, or null to detach from its parent."),
        cover_asset_id: lrHexIdSchema("cover asset ID")
          .nullable()
          .optional()
          .describe("32-hex asset ID to use as the album cover, or null to clear."),
        remote_id: z.string().max(255).optional().describe("Updated publishInfo remoteId."),
        remote_href: HTTP_URL_SCHEMA
          .optional()
          .describe("Updated publishInfo external http(s) view URL."),
      }),
      outputSchema: z.object({
        album: AlbumInfoSchema,
      }),
    },
    async ({ album_id, name, parent_id, cover_asset_id, remote_id, remote_href }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          if (
            name === undefined &&
            parent_id === undefined &&
            cover_asset_id === undefined &&
            remote_id === undefined &&
            remote_href === undefined
          ) {
            throw new Error(
              "Provide at least one field to update (name, parent_id, cover_asset_id, remote_id, or remote_href).",
            );
          }
          const album = await client.updateProjectAlbum({
            albumId: album_id,
            ...(name !== undefined ? { name } : {}),
            ...(parent_id !== undefined ? { parentId: parent_id } : {}),
            ...(cover_asset_id !== undefined ? { coverAssetId: cover_asset_id } : {}),
            ...(remote_id !== undefined ? { remoteId: remote_id } : {}),
            ...(remote_href !== undefined ? { remoteHref: remote_href } : {}),
          });
          return structuredResult(
            `Updated project album "${album.name ?? album.id}" (${album.id}).`,
            { album },
          );
        },
        extra.mcpReq.signal,
      ),
  );

  // 12. add_photos_to_project_album
  server.registerTool(
    "add_photos_to_project_album",
    {
      ...buildToolMeta(
        "add_photos_to_project_album",
        "Add photos or videos to a server-owned project album (automatically chunked at 50 assets/call, with optional custom order, cover selection, and duplicate/failure reporting). Adobe Partner API v2 has no endpoint to remove individual photos from an album.",
        ctx.icons,
      ),
      scopeChallenge: writeScopeChallenge,
      inputSchema: z.object({
        album_id: lrHexIdSchema("project album ID").describe("32-hex ID of the server-owned project album."),
        asset_ids: z
          .array(lrHexIdSchema("asset ID"))
          .min(1)
          .max(500)
          .optional()
          .describe("1 to 500 32-hex asset IDs to add. Provide either asset_ids or items."),
        items: z
          .array(
            z.object({
              asset_id: lrHexIdSchema("asset ID").describe("32-hex Lightroom asset ID."),
              order: z
                .string()
                .regex(
                  ADOBE_LEX64_ORDER_REGEX,
                  "Order must be 1–1024 Adobe lex64 characters (-, 0-9, A-Z, _, a-z).",
                )
                .optional()
                .describe("Optional Adobe lex64 sort-order key (1–1024 chars of [-0-9A-Z_a-z]) for customAsc album ordering."),
              cover: z.boolean().optional().describe("When true, sets this asset as the album cover."),
            }),
          )
          .min(1)
          .max(500)
          .optional()
          .describe("Detailed asset entries with optional order/cover flags. Provide either items or asset_ids."),
        cover_asset_id: lrHexIdSchema("cover asset ID")
          .optional()
          .describe("Optional asset ID to mark as the album cover when using asset_ids."),
      }),
      outputSchema: z.object({
        album_id: z.string(),
        requested_count: z.number().int(),
        added_ids: z.array(z.string()),
        duplicate_ids: z.array(z.string()),
        failed: z.array(
          z.object({
            asset_id: z.string(),
            status: z.number().int(),
            reason: z.string(),
          }),
        ),
        cover_asset_id: z.string().nullable().optional(),
      }),
    },
    async ({ album_id, asset_ids, items, cover_asset_id }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const hasAssetIds = asset_ids !== undefined && asset_ids.length > 0;
          const hasItems = items !== undefined && items.length > 0;
          if (hasAssetIds && hasItems) {
            throw new Error("Provide either asset_ids or items, not both.");
          }
          if (!hasAssetIds && !hasItems) {
            throw new Error("Provide either asset_ids or items with at least one Lightroom asset ID.");
          }
          const normalized: Array<{ assetId: string; order?: string; cover?: boolean }> = [];
          if (hasItems) {
            const coverLower = cover_asset_id?.toLowerCase();
            for (const entry of items!) {
              normalized.push({
                assetId: entry.asset_id,
                ...(entry.order !== undefined ? { order: entry.order } : {}),
                ...(entry.cover !== undefined
                  ? { cover: entry.cover }
                  : coverLower && entry.asset_id.toLowerCase() === coverLower
                    ? { cover: true }
                    : {}),
              });
            }
          } else {
            const coverLower = cover_asset_id?.toLowerCase();
            for (const id of asset_ids!) {
              normalized.push({
                assetId: id,
                ...(coverLower && id.toLowerCase() === coverLower ? { cover: true } : {}),
              });
            }
          }
          if (
            cover_asset_id &&
            !normalized.some((item) => item.assetId.toLowerCase() === cover_asset_id.toLowerCase())
          ) {
            throw new Error("cover_asset_id must match one of the asset IDs being added to the album.");
          }

          const res = await client.addAssetsToProjectAlbum(album_id, normalized);
          const failed = res.failed.map((f) => ({
            asset_id: f.assetId,
            status: f.status,
            reason: f.reason,
          }));
          const summary = [
            `Album ${res.albumId}: added ${res.addedIds.length}`,
            res.duplicateIds.length > 0 ? `${res.duplicateIds.length} already present` : null,
            failed.length > 0 ? `${failed.length} failed` : null,
            res.coverAssetId ? `cover=${res.coverAssetId}` : null,
          ]
            .filter(Boolean)
            .join(", ");

          return structuredResult(summary, {
            album_id: res.albumId,
            requested_count: res.requestedCount,
            added_ids: res.addedIds,
            duplicate_ids: res.duplicateIds,
            failed,
            ...(res.coverAssetId !== undefined ? { cover_asset_id: res.coverAssetId } : {}),
          });
        },
        extra.mcpReq.signal,
      ),
  );

  // 13. delete_project_album
  server.registerTool(
    "delete_project_album",
    {
      ...buildToolMeta(
        "delete_project_album",
        "Permanently delete a server-owned project or project_set album (idempotent on 404). Photos inside the album remain in the Lightroom catalog.",
        ctx.icons,
      ),
      scopeChallenge: writeScopeChallenge,
      inputSchema: z.object({
        album_id: lrHexIdSchema("project album ID").describe("32-hex ID of the server-owned project or project_set album to delete."),
        child_albums: z
          .boolean()
          .optional()
          .default(false)
          .describe("When deleting a project_set, also delete its child project albums (default: false)."),
      }),
      outputSchema: z.object({
        album_id: z.string(),
        deleted: z.boolean(),
        already_absent: z.boolean(),
        deleted_child_albums: z.boolean(),
      }),
    },
    async ({ album_id, child_albums }, extra) =>
      runTool(
        ctx.reauthSentinel,
        async () => {
          const confirmation = await checkDestructiveConfirmation(ctx.confirmationCodec, extra, {
            tool: "delete_project_album",
            era: ctx.era,
            canonicalArgs: { album_id, delete_children: child_albums },
            message:
              `Permanently delete Lightroom project album ${album_id}` +
              `${child_albums ? " and all of its child project albums" : ""}? ` +
              "Photos inside the album remain in the Lightroom catalog.",
          });
          if (!confirmation.proceed) return confirmation.response;

          const client = ctx.client.withSignal(extra.mcpReq.signal);
          const res = await client.deleteProjectAlbum(album_id, { childAlbums: child_albums });
          const text = res.alreadyAbsent
            ? `Project album ${res.albumId} was already absent.`
            : `Deleted project album ${res.albumId}${res.deletedChildAlbums ? " (including child albums)" : ""}. Catalog photos were not deleted.`;
          return structuredResult(text, {
            album_id: res.albumId,
            deleted: res.deleted,
            already_absent: res.alreadyAbsent,
            deleted_child_albums: res.deletedChildAlbums,
          });
        },
        extra.mcpReq.signal,
      ),
  );
}
