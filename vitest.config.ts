import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["global_fetch_strictly_public"],
        kvNamespaces: ["OAUTH_KV"],
        durableObjects: {
          LR_VAULT: { className: "LrVault", useSQLite: true },
        },
        bindings: {
          PUBLIC_ORIGIN: "https://lr.example.test",
          ADOBE_CLIENT_ID: "test-client-id",
          ADOBE_CLIENT_SECRET: "test-client-secret",
          ALLOWED_EMAILS: "alice@example.com",
        },
      },
    }),
  ],
});
