# lr-mcp-cloudflare

A remote MCP server for the Adobe Photoshop Lightroom Partner API v2, written in TypeScript and run directly on Cloudflare Workers. Each person signs in with their own Adobe account and gets their own SQLite Durable Object (`LrVault`) that holds their Adobe tokens. There is no container runtime, so there are no cold starts.

Any AI app or local agent that supports remote MCP servers with OAuth can connect to it. This project is not affiliated with Adobe.

## How it works

- **Worker.** One Worker is both the OAuth 2.1 authorization server ([workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider)) and the MCP endpoint at `/mcp` (Streamable HTTP, stateless, JSON responses). OAuth clients, grants and MCP tokens live in one KV namespace (`OAUTH_KV`).
- **`LrVault`.** One SQLite Durable Object per Adobe account stores that account's Adobe access and refresh tokens, a short-lived cache of catalog and album metadata, and the progress of chunked uploads. It refreshes the Adobe token five minutes before expiry, one refresh at a time. Adobe tokens never reach the MCP client.
- **Lightroom calls.** Every Lightroom request is pinned to `https://lr.adobe.io/v2/`, and every catalog, album and asset ID must be a 32-character hex string.
- **Tool selection.** The server instructions tell AI apps to use these tools for the Lightroom cloud catalog and Adobe's own Creative Cloud connector for everything else. Every tool description starts with "Lightroom (cloud) catalog:". Local Lightroom Classic catalogs are not supported.

| Route | Purpose |
|---|---|
| `/mcp` | MCP endpoint. Requires an OAuth bearer token with `lightroom:read` (baseline) or `lightroom:write` (step-up for catalog mutations; legacy `lightroom` implies both). |
| `/authorize` | Consent page (`GET`) and consent decision (`POST`). |
| `/callback` | Return address for the Adobe sign-in. |
| `/oauth/token`, `/oauth/register` | Token endpoint and Dynamic Client Registration. |
| `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource/mcp` | OAuth discovery. |
| `/download/:token` | Short-lived export download (`GET`, `HEAD`). |
| `/upload/:token` | Short-lived import upload (`PUT`). |
| `/` | Landing page showing the MCP URL. |

## Tools

There are 19 tools. All IDs are 32-character hex Lightroom IDs. Tools that return data also return it as structured content with an output schema, except `view_photos`, which returns images.

### Account and catalog

| Tool | What it does | Parameters |
|---|---|---|
| `get_account` | Account details, subscription status and cloud storage quota. | `include_health` (default `false`) also checks API health and refreshes the catalog. |
| `get_catalog` | Catalog ID, name, subtype, timestamps, and counts when Adobe provides them. | `force_refresh` (default `false`) bypasses the cached copy. |

### Albums

| Tool | What it does | Parameters |
|---|---|---|
| `list_albums` | Albums and folders as `Folder / Album` paths with IDs and subtypes, sorted by path. | `query` (substring of the path), `subtype` (`collection`, `collection_set`, `project`, `project_set`), `parent_id`, `include_folders` (default `true`), `include_counts` (default `false`; counts are cached for 10 minutes and may be incomplete, in which case `uncounted_album_ids` lists the rest), `limit` (1–500). |
| `get_album` | One album or folder: name, subtype, sort order, parent, cover and publish info. | `album_id`. |

### Photos and presets

| Tool | What it does | Parameters |
|---|---|---|
| `list_photos` | Searches photos and videos across the catalog or inside one album, one page at a time. | `album_id`, `captured_after`, `captured_before`, `include_undated`, `subtype` (`image`, `video`, `all`), `keyword` (exact match), `text` (title or caption), `has_gps`, `location`, `orientation` (`landscape`, `portrait`, `square`), `min_rating`, `max_rating`, `unrated`, `flag` (`pick`, `reject`, `unflagged`), `hour_from`, `hour_to`, `min_fnumber`, `max_fnumber`, `camera`, `lens`, `edited`, `sort` (`captureDateAsc`, `captureDateDesc`, `customAsc`; `customAsc` needs `album_id`), `limit` (1–200, default 50), `cursor`. |
| `get_photo` | Full metadata for one photo or video: EXIF, location, keywords, which renditions exist, and develop settings. | `asset_id`, `develop_mode` (`none`, `summary`, `full`; default `summary`). |
| `get_photos` | Metadata summaries for a batch of assets. Reports IDs it could not find in `missing_ids`. | `asset_ids` (1–100). |
| `list_presets` | Develop presets and camera profiles stored in the catalog. | `subtype` (`preset`, `profile`, `all`), `group`, `name`, `favorite`, `limit` (1–500, default 100). |
| `view_photos` | Returns renditions inline so the model can look at them. Fetches four at a time. One failed asset does not fail the rest. | `asset_ids` (1–12), `size` (`thumbnail2x`, `640`, `1280`, `2048`; default `640`). |

`list_photos` filters on the server, so one call scans at most 40 pages of Adobe results. When it stops early it sets `truncated_by_budget` and returns `next_cursor`. Cursors are signed and only work with the same account and the same filters.

`view_photos` stops adding images once the response reaches 3.5 MB of base64 and lists the rest as omitted, so the caller can ask for them again or pick a smaller size.

### App-owned project albums

| Tool | What it does | Parameters |
|---|---|---|
| `create_project_set` | Creates a `project_set` folder for project albums. | `name`, `parent_id`, `remote_id`, `remote_href`. |
| `create_project_album` | Creates a `project` album. | `name`, `parent_id`, `remote_id`, `remote_href`. |
| `update_project_album` | Changes a project album or project set. At least one field is required. | `album_id`, `name`, `parent_id` (`null` detaches), `cover_asset_id` (`null` clears), `remote_id`, `remote_href`. |
| `add_photos_to_project_album` | Adds photos or videos to a project album, 50 per Adobe request. Reports added, already present and failed IDs. | `album_id`, then either `asset_ids` (1–500) or `items` (1–500 entries of `asset_id`, optional `order`, optional `cover`), plus optional `cover_asset_id`, which must be one of the assets being added. |
| `delete_project_album` | Deletes a project album or project set. Photos stay in the catalog. An album that is already gone counts as success. | `album_id`, `child_albums` (default `false`; also deletes the albums inside a project set). |

### High-resolution and C2PA exports

| Tool | What it does | Parameters |
|---|---|---|
| `request_export` | Asks Adobe to generate a `2560` or `fullsize` rendition, or a C2PA-signed JPEG. | `asset_id`, `kind` (`2560`, `fullsize`, `c2pa_export`), `filename`, and for `c2pa_export` only: `long_side` (`2048`, `4096`, `fullsize`; default `2048`), `gain_map`, `include_actions`, `include_author`. |
| `get_export` | Checks an export started by `request_export` and returns a download link once it is ready. | `export_handle`, `filename`. |

Both tools return a `status`: `ready` (with a `download_url` that works for 10 minutes), `pending` (call `get_export` with the `export_handle`, which is valid for one hour), `unentitled` (Adobe answered 403; see the limits below) or `unsupported` (for example a video).

### Develop XMP and import

| Tool | What it does | Parameters |
|---|---|---|
| `get_develop_xmp` | Reads and parses a photo's develop settings. | `asset_id`, `mode` (`summary` or `full`; `full` adds every slider group and the raw XML). |
| `set_develop_xmp` | Overwrites a photo's develop settings. | `asset_id`, then exactly one of `xmp_xml` (a complete XMP/RDF packet; fragments are rejected) or `copy_from_asset_id`. When copying, crop, transform, spot removal and masks from the source are left out and the target keeps its own crop, unless `include_geometry` is `true`. |
| `import_photo` | Adds a new photo or video to the catalog. **Cannot be undone.** | `mode` (`source_url` or `upload_session`), `filename`, `source_url`, `content_type`, `capture_date`, `sha256`, `max_bytes` (up to 500 MiB), `album_id` (a project album to add the import to; `source_url` mode only). |

`import_photo` has two modes:

- `source_url` fetches a public HTTPS URL and imports it. The limit is 32 MiB. The URL and each of at most three redirects must point to a public host; IP addresses, `localhost`, this server and Adobe's API hosts are refused.
- `upload_session` returns a `PUT` URL at `/upload/:token` that works for 10 minutes. Each request may carry up to 95 MiB and must send `Content-Length`. Larger files, up to 500 MiB, are sent in parts with `Content-Range: bytes <start>-<end>/<total>`. The catalog asset is created only when the first bytes arrive, so an unused link leaves nothing behind.

Both modes check the storage quota first. If `sha256` matches an asset already in the catalog, the tool returns `duplicate` with the existing asset ID and imports nothing.

`update_project_album`, `delete_project_album`, `set_develop_xmp` and `import_photo` are marked destructive, so AI apps ask before running them. Read tools are marked read-only.

### What the Adobe Partner API v2 does not allow

These are limits of Adobe's API. This server cannot work around them.

- Photos cannot be deleted.
- Photos cannot be removed from an album.
- Ratings, pick flags, titles, captions and keywords on existing photos cannot be edited.
- Albums a person made in Lightroom cannot be modified. Only `project` and `project_set` albums created through this integration can be created, updated or deleted.
- `import_photo` is irreversible, because there is no endpoint to delete an asset.
- `2560`, `fullsize` and C2PA exports depend on what the Adobe API key is entitled to. Without the entitlement the export tools return `unentitled`.
- Renewing the Adobe session without a new sign-in depends on the API key being granted the `offline_access` scope.

## Authentication and security

**Sign-in.** A client discovers the server through the `.well-known` endpoints, sends the person to `/authorize`, and the person approves a scope-aware consent page before signing in at Adobe. The server then checks that the Adobe account has an active Lightroom subscription or trial and that its email is allowed, stores the Adobe tokens in that account's `LrVault`, and issues the client its own MCP tokens (`lightroom:read` by default, stepping up to `lightroom:write` when invoking catalog-mutating tools, with legacy `lightroom` accepted for full read+write compatibility).

**Client identification.** Discovery advertises `client_id_metadata_document_supported: true`. A client whose ID is an HTTPS URL to a Client ID Metadata Document (CIMD) is shown on the consent page by its verified domain. Clients without CIMD can register themselves through Dynamic Client Registration at `/oauth/register` and are shown as unverified. The Worker runs with the `global_fetch_strictly_public` compatibility flag, so the fetches it makes for metadata documents and for `import_photo` source URLs can only reach public addresses.

**Desktop clients.** Redirect URIs with a private scheme, such as `cursor://anysphere.cursor-mcp/oauth/callback`, are accepted directly. For these and for loopback redirects the consent page shows the full destination and warns that access is being sent to an app on the person's computer.

**What the consent page discloses.** Before the Adobe sign-in, the person is told the app will be able to:

- read the entire Lightroom cloud catalog: photos, videos, albums, metadata, locations, renditions and full-resolution exports;
- create, update and delete project albums and project sets owned by this app, and add photos to them, without modifying regular albums;
- overwrite develop (XMP) settings on photos;
- import new photos into the catalog, which cannot be undone through this connection.

It also states that Adobe's API does not let the app delete photos, remove photos from albums, or edit ratings, flags or keywords.

**Allowlist.** `ALLOWED_EMAILS` is a comma-separated list of Adobe account emails, compared case-insensitively. It fails closed: an empty or missing list allows no one. It is checked at sign-in, on every `/mcp` request, on every token refresh and on every transfer link.

**Session lifetime.** An MCP session ends after 30 days without use, and after 365 days from sign-in regardless of use. If Adobe revokes or expires the Adobe session, `/mcp` answers `401` with a `WWW-Authenticate` header and the next token refresh revokes the grant, so the client asks the person to sign in again.

**Transfer links.** `/download/:token` and `/upload/:token` take no bearer token. The token in the URL is encrypted and authenticated with AES-256-GCM, using a key derived from `ADOBE_CLIENT_SECRET`. Each link expires 10 minutes after it is issued and is good for one purpose only: one direction (download or upload), one account, one asset and one Adobe path. A link is not single-use, so anyone who has it can use it until it expires.

**Other checks.** `/mcp` rejects browser origins that are neither HTTPS nor loopback, and request bodies over 4 MiB. Every HTML page is sent with a strict Content-Security-Policy, `X-Frame-Options: DENY` and `Cache-Control: no-store`.

**Cleanup.** A cron trigger (`0 3 * * *`, daily at 03:00 UTC) deletes expired grants and tokens from `OAUTH_KV` in batches and continues the next day where it stopped.

## Connecting AI apps and local agents

The server URL is:

```
https://<LR_HOSTNAME>/mcp
```

Add it as a remote MCP server (Streamable HTTP) or custom connector. On first use the app opens a browser for the consent page and the Adobe sign-in.

- **Claude.** In claude.ai: **Settings → Connectors → Add custom connector**. In Claude Code:

  ```bash
  claude mcp add --transport http lightroom https://<LR_HOSTNAME>/mcp
  ```

  then run `/mcp` once to sign in.
- **ChatGPT.** Add the URL as a custom connector.
- **Cursor.** Add it to `mcp.json`:

  ```json
  { "mcpServers": { "lightroom": { "url": "https://<LR_HOSTNAME>/mcp" } } }
  ```

- **Antigravity** and other agents. Add the URL as a Streamable HTTP MCP server.
- **MCP Inspector.** Run `npx @modelcontextprotocol/inspector`, choose Streamable HTTP and enter the URL.

A client without OAuth support cannot connect, because every request needs a signed-in Adobe account.

### Cloudflare Zero Trust MCP server portal (optional)

A [portal](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/) puts this server and any others you run behind one endpoint with Access policies and request logs. In the Cloudflare dashboard, under **Zero Trust → Access controls → MCP Portals**:

1. **Add MCP server** with the URL `https://<LR_HOSTNAME>/mcp` and OAuth credentials set to **Automatic**, then sign in with Adobe once so the portal can read the tool list.
2. **Add server portal** on its own hostname, add the Lightroom server to it, and leave **Require user auth** on so each person uses their own Adobe account.
3. Add an Access policy for the same emails as `ALLOWED_EMAILS`.

Clients then connect to the portal's `/mcp` URL. The Worker keeps its own allowlist because its URL can still be reached without the portal.

## Deploying and operating

Deploys run in GitHub Actions. Nothing about a deployment is stored in the repository.

You need a Cloudflare account with the zone for your hostname, an Adobe account with Lightroom, and the [GitHub CLI](https://cli.github.com/).

### 1. Adobe credential

In the [Adobe Developer Console](https://developer.adobe.com/console), create a project, add the **Lightroom Services** API and choose an **OAuth Web App** credential.

- **Default redirect URI:** `https://<LR_HOSTNAME>/callback`
- **Redirect URI pattern:** the same URL with dots escaped, for example `https://lr\.example\.com/callback`
- **Beta users:** the Adobe account email of everyone who will use the server. Adobe accepts 25 beta users per credential until it reviews the integration.

The server requests the scopes `AdobeID`, `openid`, `lr_partner_apis`, `lr_partner_rendition_apis` and `offline_access`.

### 2. KV namespace

```bash
npm ci
npx cf auth login
npx cf kv namespaces create --title lr-mcp-oauth
```

### 3. Repository variables and secrets

Three variables:

```bash
gh variable set CLOUDFLARE_ACCOUNT_ID -b <account id>
gh variable set LR_HOSTNAME -b lr.example.com
gh variable set LR_OAUTH_KV_ID -b <id of lr-mcp-oauth>
```

Four secrets (each command prompts for the value, which keeps it out of shell history):

```bash
gh secret set CLOUDFLARE_API_TOKEN   # template "Edit Cloudflare Workers"
gh secret set ADOBE_CLIENT_ID
gh secret set ADOBE_CLIENT_SECRET
gh secret set ALLOWED_EMAILS         # you@example.com,friend@example.com
```

The custom domain gets its DNS record and certificate on the first deploy.

### 4. Workflows

- **`ci.yml`** runs on every pull request: `npm ci`, `npm run check` and `npm test`.
- **`deploy.yml`** runs on every push to `main` and can be started by hand with `gh workflow run deploy.yml`. It deploys only if the typecheck and tests pass. After the deploy it runs `scripts/smoke-live.mjs` against `https://<LR_HOSTNAME>`, which checks the OAuth discovery documents, the `401` and `WWW-Authenticate` header on an unauthenticated `/mcp` request, the CORS preflight, the icon CORS headers and the security headers on `/`. If any check fails, the workflow rolls the Worker back to the version that was live before the deploy.

Every deploy applies the three Worker secrets. To add or remove a person, update `ALLOWED_EMAILS` and run the deploy workflow again. Removal takes effect on that person's next request.

### Upgrading from an earlier deployment

Upgrading is a clean-slate cutover. No state is carried over, so everyone signs in once more and approves the updated consent page. Per-user state now lives in `LrVault`, and the deployment reads only the three variables listed above. Any other repository variables left from an earlier deployment can be deleted.

## Local development and testing

```bash
npm ci
npm run check   # tsc --noEmit
npm test        # vitest run
```

`npm test` runs the whole suite offline inside a local `workerd` with Adobe mocked. It needs no deploy variables, no secrets and no Adobe credential.

To check that the Worker bundles, set the two values the config reads. Placeholders are enough:

```bash
LR_HOSTNAME=lr.example.com LR_OAUTH_KV_ID=00000000000000000000000000000000 npx cf build
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| Adobe shows an error before its sign-in page | The redirect URI pattern on the Adobe credential does not match `https://<LR_HOSTNAME>/callback`. Changes can take a few minutes to apply. |
| "Lightroom access not enabled" | That Adobe account is not a beta user on the credential. |
| "Lightroom subscription required" | That Adobe account has no active Lightroom subscription or trial. |
| "Not on the list" | Add the email shown to the `ALLOWED_EMAILS` secret and run the deploy workflow. |
| A tool call fails and the app asks to sign in again | The Adobe session expired or was revoked. Sign in again. |
| An export returns `unentitled` | The Adobe API key lacks the entitlement for that export kind. |
| The deploy workflow fails at the deploy step | Check `CLOUDFLARE_API_TOKEN` and its permissions. |
