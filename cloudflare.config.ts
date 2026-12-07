import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Deployment-specific values come from the environment (GitHub repository variables in CI),
// so this file holds nothing about any one deployment. See the README's setup steps.
declare const process: { env: Record<string, string | undefined> };
const setting = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} (see README, "Fork and configure").`);
  return value;
};

const lrMcp = defineContainer({
  name: "lr-mcp",
  image: { dockerfile: "./container/Dockerfile" },
  instanceType: "lite",
  maxInstances: 10, // one instance per signed-in person
});

export default defineConfig({
  // The account comes from CLOUDFLARE_ACCOUNT_ID, or from your `cf` login when it has one account.
  // A function, so `cf` commands that don't deploy (secrets, KV) work without the settings below.
  worker: () => {
    const hostname = setting("LR_HOSTNAME");
    return {
      name: "lr-mcp",
      entrypoint,
      compatibilityDate: "2026-12-01",
      // Required for CIMD: the OAuth library fetches apps' metadata documents, and this keeps those fetches public-only.
      compatibilityFlags: ["global_fetch_strictly_public"],
      domains: [hostname],
      workersDev: false,
      previewUrls: false,
      observability: { enabled: true },
      exports: {
        LrMcp: exports.durableObject({ storage: "sqlite", container: lrMcp }),
      },
      env: {
        LR_MCP: bindings.durableObject({ worker: "lr-mcp", exportName: "LrMcp" }),
        STATE: bindings.kv({ id: setting("LR_STATE_KV_ID") }),
        OAUTH_KV: bindings.kv({ id: setting("LR_OAUTH_KV_ID") }),
        PUBLIC_ORIGIN: bindings.text(`https://${hostname}`),
        // ADOBE_CLIENT_ID, ADOBE_CLIENT_SECRET and ALLOWED_EMAILS are secrets set by scripts/set-secrets.sh
        // after the first deploy; declaring them here would block that deploy until they exist.
      },
    };
  },
  containers: [lrMcp],
});
