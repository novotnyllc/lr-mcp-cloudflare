# lr-mcp-cloudflare

Runs [lr-mcp](https://github.com/longfin/lr-mcp), an MCP server for the Adobe Lightroom (cloud) Partner API, on Cloudflare so web chat apps such as claude.ai and ChatGPT can use it, not only apps on your own computer. Each person signs in with their own Adobe account and sees only their own catalog. A daily GitHub Action redeploys whenever lr-mcp publishes a new release.

This repository is only the deployment wrapper. lr-mcp itself is installed unchanged from PyPI. Neither project is affiliated with Adobe.

## How it works

```
claude.ai / ChatGPT ──OAuth──▶ Worker (lr.example.com) ──▶ Container per person: lr-mcp over HTTP
                                 │  ├─ /authorize: consent page, then Adobe sign-in        │
                                 │  ├─ allow-list check (ALLOWED_EMAILS)                   │
                                 │  └─ KV: that person's Adobe tokens ◀── read/refresh ───┘
```

- **Sign-in.** The Worker is the OAuth server MCP clients talk to ([workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider)). Its sign-in page sends you to Adobe. Your Lightroom account is your identity: its email must be in `ALLOWED_EMAILS`, which is checked at sign-in and again on every request.
- **One container per person.** [Cloudflare Containers](https://developers.cloudflare.com/containers/) run `lr-mcp` ([`container/serve.py`](container/serve.py)) over streamable HTTP, one instance per Lightroom account. An instance sleeps after 15 idle minutes.
- **Tokens survive restarts.** A container's disk is wiped when it sleeps, so each person's Adobe tokens live in Workers KV. The container reads them at start and writes back every token lr-mcp refreshes, over a host (`state.internal`) that the Worker intercepts. Tokens never pass through the MCP client.
- **Removed tools.** `lr_login` and `lr_download_photos` are hidden: one needs a browser on the server, the other writes files to the container's disk, which no one can reach.
- **Updates.** [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) deploys on every push to `main`. Once a day it also checks PyPI and, when lr-mcp has a new version, updates [`container/requirements.txt`](container/requirements.txt), deploys, and commits the bump. Dependabot covers the base image, npm packages and Actions.

## Costs and limits

- Cloudflare **Workers Paid** plan (US$5/month) for Containers. A `lite` instance runs only while someone uses it, then sleeps.
- Adobe accepts **25 beta users** per credential until it reviews the integration. Every person must be added as a beta user (setup step 1.4).
- This instance serves `lr.novotny.org` through **Cloudflare for SaaS** because that domain's DNS is hosted elsewhere (Azure DNS). If your domain's DNS is already on Cloudflare, skip that part and use a normal route or custom domain.

## Set up your own

You need: a Cloudflare account on Workers Paid, a domain, a GitHub account, an Adobe account with Lightroom, Node.js 22.18+, [`cf`](https://developers.cloudflare.com/cf/) (`npm i -g cf`, then `cf auth login`), [uv](https://docs.astral.sh/uv/) and `jq`.

### 1. Adobe credential

Follow [lr-mcp's step 1](https://github.com/longfin/lr-mcp#1-create-an-adobe-credential-human): an **OAuth Web App** credential for **Lightroom Services**, with these changes:

- **Default redirect URI:** `https://lr.example.com/callback` (your hostname).
- **Redirect URI pattern:** `https://lr\.example\.com/callback`. To keep using lr-mcp locally with the same credential, use one pattern that matches both, for example `https://(localhost:[0-9]+|lr\.example\.com)/callback`.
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

Edit [`cloudflare.config.ts`](cloudflare.config.ts): your `accountId`, the two KV ids, and the route (`pattern` and `zone`). Edit `ORIGIN` in [`src/index.ts`](src/index.ts) to your hostname.

### 3. Hostname

- **DNS on Cloudflare:** the route in `cloudflare.config.ts` is enough. Also add a proxied DNS record for the hostname (for example `AAAA lr 100::`).
- **DNS elsewhere (as here):** in a zone you do have on Cloudflare, open **SSL/TLS → Custom Hostnames** and enable Cloudflare for SaaS (the first 100 hostnames are free). Add a proxied fallback origin record (for example `AAAA lr-origin 100::`) and set it as the fallback origin. Add `lr.example.com` as a custom hostname. At your DNS provider, add a `CNAME lr → lr-origin.<your-cloudflare-zone>` plus the TXT records the custom hostname shows. The route's `zone` is your Cloudflare zone.

### 4. Deploy

Deploys run in GitHub Actions, which has Docker to build the container image. Create a Cloudflare API token (**My Profile → API Tokens → Create Token**, template **Edit Cloudflare Workers**, plus **Account → Containers → Edit** and, for the route, **Zone → Workers Routes → Edit** on your zone). Save it as the repository secret `CLOUDFLARE_API_TOKEN`:

```bash
gh secret set CLOUDFLARE_API_TOKEN
```

Push to `main` (or run the workflow by hand) and wait for it to finish. Then set the Worker's secrets, using everyone's Adobe sign-in email:

```bash
scripts/set-secrets.sh 'you@example.com,friend@example.com'
```

Run it again with the full list whenever people are added or removed. Removing someone takes effect on their next request.

### 5. Connect

In claude.ai: **Settings → Connectors → Add custom connector** with URL `https://lr.example.com/mcp`. In ChatGPT: add a connector with the same URL. Approve the consent page, sign in with Adobe, and the `lr_*` tools appear.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Adobe shows an error before the sign-in page | The redirect URI pattern doesn't match `https://<host>/callback` (step 1). Changes can take a few minutes to apply. |
| "Lightroom refused the account" | That Adobe account isn't a beta user on the credential, or has no Lightroom plan. |
| "Not on the list" | Add the email lr shows to `ALLOWED_EMAILS` with `scripts/set-secrets.sh`. |
| Tools reply "Not signed in" or "Token refresh failed" | Remove the connector and add it again to sign in with Adobe again. |
| The workflow fails at Deploy | Check `CLOUDFLARE_API_TOKEN` and its permissions (step 4). |

## Development

```bash
npm ci
npx tsc --noEmit
```

`cf dev` and `cf build` need Docker for the container image. To try the container wrapper without Docker, run `container/serve.py` in a virtualenv with `lr-mcp` installed and `LR_STATE_URL` pointing at a local stand-in for the token store.
