import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Deployment-specific values come from the environment (GitHub repository variables in CI),
// so this file holds nothing about any one deployment.
declare const process: { env: Record<string, string | undefined> };
const setting = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} before deploying.`);
  return value;
};

export default defineConfig({
  // The account comes from CLOUDFLARE_ACCOUNT_ID, or from your `cf` login when it has one account.
  // A function, so `cf` commands that don't deploy (secrets, KV) work without the settings below.
  worker: () => {
    const hostname = setting("LR_HOSTNAME");
    return {
      name: "lr-mcp",
      entrypoint,
      compatibilityDate: "2026-12-01",
      // Required for CIMD and import_photo source_url: keeps outbound Worker fetches public-only.
      compatibilityFlags: ["global_fetch_strictly_public"],
      domains: [hostname],
      workersDev: false,
      previewUrls: false,
      observability: { enabled: true },
      triggers: [
        triggers.scheduled({ schedule: "0 3 * * *" }),
      ],
      exports: {
        LrVault: exports.durableObject({ storage: "sqlite" }),
      },
      env: {
        LR_VAULT: bindings.durableObject({ worker: "lr-mcp", exportName: "LrVault" }),
        OAUTH_KV: bindings.kv({ id: setting("LR_OAUTH_KV_ID") }),
        PUBLIC_ORIGIN: bindings.text(`https://${hostname}`),
        // ADOBE_CLIENT_ID, ADOBE_CLIENT_SECRET, and ALLOWED_EMAILS are configured as Cloudflare Worker secrets.
      },
    };
  },
});
