# lr-mcp-cloudflare

Runs [lr-mcp](https://github.com/longfin/lr-mcp), an MCP server for the Adobe Lightroom (cloud) Partner API, on Cloudflare so any AI app that supports remote MCP servers (Claude, ChatGPT, Grok, Gemini, Meta AI, Mistral, Perplexity, Copilot and others) and any local agent can use it, not only apps on your own computer. Each person signs in with their own Adobe account and sees only their own catalog. A daily GitHub Action redeploys whenever lr-mcp publishes a new release.

This repository is only the deployment wrapper. lr-mcp itself is installed unchanged from PyPI. Neither project is affiliated with Adobe.

## How it works

```
AI apps, agents     ─▶ MCP portal (mcp.example.com)  ─▶ Worker (lr.example.com) ─▶ Container per person:
                       Cloudflare Access: who may       ├─ /authorize: consent,        lr-mcp over HTTP
                       connect at all (optional)        │  then Adobe sign-in              │
                                                        ├─ allow-list (ALLOWED_EMAILS)     │
                                                        └─ KV: Adobe tokens ◀─ read/refresh┘
```

- **Sign-in.** The Worker is an OAuth server ([workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider)) whose sign-in page sends you to Adobe. Your Lightroom account is your identity: its email must be in `ALLOWED_EMAILS`, which is checked at sign-in and again on every request.
- **Portal (optional).** A Cloudflare [MCP server portal](https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/) gives one endpoint for this and any other MCP servers you run, with Access policies, request logs and per-tool switches. Each person still signs in to Adobe once, through the portal. Without a portal, clients connect to the Worker directly.
- **One container per person.** [Cloudflare Containers](https://developers.cloudflare.com/containers/) run `lr-mcp` ([`container/serve.py`](container/serve.py)) over streamable HTTP, one instance per Lightroom account. An instance sleeps after 15 idle minutes.
- **Tokens survive restarts.** A container's disk is wiped when it sleeps, so each person's Adobe tokens live in Workers KV. The container reads them at start and writes back every token lr-mcp refreshes, over a host (`state.internal`) that the Worker intercepts. Adobe tokens never reach the MCP client or the portal.
- **Removed tools.** `lr_login` and `lr_download_photos` are hidden: one needs a browser on the server, the other writes files to the container's disk, which no one can reach.
- **Chosen over Adobe's own connector.** Adobe's Creative Cloud connector can't read a Lightroom catalog, but AI apps may still reach for it when you mention Lightroom. The server's instructions say which connector to use for what, and every tool description starts with "Lightroom (cloud) catalog:", which is what apps use to pick tools.
- **Updates.** [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) deploys on every push to `main`. Once a day it also checks PyPI and, when lr-mcp has a new version, updates [`container/requirements.txt`](container/requirements.txt), deploys, and commits the bump. Dependabot covers the base image, npm packages and Actions.

## Costs and limits

- Cloudflare **Workers Paid** plan (US$5/month) for Containers. A `lite` instance runs only while someone uses it, then sleeps. MCP portals are included in Cloudflare Zero Trust's free plan (up to 50 users).
- Adobe accepts **25 beta users** per credential until it reviews the integration. Every person must be added as a beta user (step 1).
- The Worker's hostname and the portal's must be in a zone on your Cloudflare account. Without one, set `workersDev: true` and drop `domains` to use the free `*.workers.dev` hostname, and skip the portal.

## Set up your own

You need: a Cloudflare account on Workers Paid with your domain's zone, a GitHub account, an Adobe account with Lightroom, Node.js 22.18+, [`cf`](https://developers.cloudflare.com/cf/) (`npm i -g cf`, then `cf auth login`), [uv](https://docs.astral.sh/uv/) and `jq`. Below, `lr.example.com` is the Worker and `mcp.example.com` the portal.

### 1. Adobe credential

Follow [lr-mcp's step 1](https://github.com/longfin/lr-mcp#1-create-an-adobe-credential-human): an **OAuth Web App** credential for **Lightroom Services**, with these changes:

- **Default redirect URI:** `https://lr.example.com/callback`.
- **Redirect URI pattern:** `https://lr\.example\.com/callback`.
- **Beta users:** add the Adobe account email of everyone who will use it.

Download the credential JSON and save it where `scripts/set-secrets.sh` can find it:

```bash
uvx lr-mcp setup --from ~/Downloads/<credential>.json --delete
```

### 2. Fork and configure

Fork or copy this repository, then create two KV namespaces:

```bash
cf kv namespaces create --title lr-mcp-state
cf kv namespaces create --title lr-mcp-oauth
```

Edit [`cloudflare.config.ts`](cloudflare.config.ts): your `accountId`, the two KV ids, and `domains`. Edit `ORIGIN` in [`src/index.ts`](src/index.ts) to match (`https://lr.example.com`). The custom domain creates its DNS record and certificate on the first deploy.

### 3. Deploy

Deploys run in GitHub Actions, which has Docker to build the container image. Create a Cloudflare API token (**My Profile → API Tokens → Create Token**, template **Edit Cloudflare Workers**, plus **Account → Containers → Edit**; the template's zone permissions cover the custom domain). Save it as the repository secret `CLOUDFLARE_API_TOKEN`:

```bash
gh secret set CLOUDFLARE_API_TOKEN
```

Push to `main` (or run the workflow by hand) and wait for it to finish. Then set the Worker's secrets, using everyone's Adobe sign-in email:

```bash
scripts/set-secrets.sh 'you@example.com,friend@example.com'
```

Run it again with the full list whenever people are added or removed. Removing someone takes effect on their next request.

### 4. Portal (optional)

In the Cloudflare dashboard, go to **Zero Trust → Access controls → MCP Portals**:

1. **MCP servers → Add MCP server:** HTTP URL `https://lr.example.com/mcp`, OAuth credentials **Automatic**. Save and connect, then sign in with Adobe. That admin sign-in is only used to read the tool list.
2. **Add server portal:** custom domain `mcp.example.com`, add the Lightroom server, and leave **Require user auth** on so each person uses their own Adobe account.
3. Add an Access policy allowing the same emails as `ALLOWED_EMAILS`.
4. Under the portal application's **Advanced settings → Managed OAuth**, allow localhost and loopback clients (local agents) and list each AI app's callback. Cloudflare accepts `https://<host>/*` per site but no wildcard for every site, so add one entry per app you use, for example `https://claude.ai/*`, `https://chatgpt.com/*`, `https://grok.com/*`, `https://gemini.google.com/*`, `https://www.meta.ai/*`, `https://chat.mistral.ai/*`, `https://www.perplexity.ai/*`, `https://copilot.microsoft.com/*`, `https://vscode.dev/*` and `cursor://anysphere.cursor-mcp/oauth/callback`. When an app fails to connect, the Access logs show the callback it tried.

The Worker keeps its own allow-list because its URL can still be reached without the portal.

### 5. Connect

Add `https://mcp.example.com/mcp` (or `https://lr.example.com/mcp` without a portal) as a remote MCP server or custom connector in your AI app. In claude.ai that's **Settings → Connectors → Add custom connector**; other apps have an equivalent "add MCP server" or "connector" setting. Sign in when asked, approve the consent page, sign in with Adobe, and the `lr_*` tools appear.

### Local agents

Any agent that supports remote MCP servers with OAuth can use the same URL. It opens a browser for the sign-in and receives the result on `localhost`. For example, in Claude Code:

```bash
claude mcp add --transport http lightroom https://mcp.example.com/mcp
```

then run `/mcp` once to sign in. In other agents, add the URL as a streamable HTTP MCP server. An agent without OAuth support can't use the hosted server, because every request needs a signed-in person's Adobe account. Run [lr-mcp](https://github.com/longfin/lr-mcp) locally over stdio instead.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Adobe shows an error before the sign-in page | The redirect URI pattern doesn't match `https://lr.example.com/callback` (step 1). Changes can take a few minutes to apply. |
| "Lightroom refused the account" | That Adobe account isn't a beta user on the credential, or has no Lightroom plan. |
| "Not on the list" | Add the email shown to `ALLOWED_EMAILS` with `scripts/set-secrets.sh`. |
| Tools reply "Not signed in" or "Token refresh failed" | Sign in to Adobe again: remove and re-add the connector, or log out of the server from the portal's server selection page. |
| The workflow fails at Deploy | Check `CLOUDFLARE_API_TOKEN` and its permissions (step 3). |

## Development

```bash
npm ci
npx tsc --noEmit
```

`cf dev` and `cf build` need Docker for the container image. To try the container wrapper without Docker, run `container/serve.py` in a virtualenv with `lr-mcp` installed and `LR_STATE_URL` pointing at a local stand-in for the token store.
