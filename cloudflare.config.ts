import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const lrMcp = defineContainer({
  name: "lr-mcp",
  image: { dockerfile: "./container/Dockerfile" },
  instanceType: "lite",
  maxInstances: 10, // one instance per signed-in person
});

export default defineConfig({
  accountId: "d7457978ac39eb7ee525c62368cfcef6",
  worker: {
    name: "lr-mcp",
    entrypoint,
    compatibilityDate: "2026-12-01",
    // lr.novotny.org is a Cloudflare for SaaS custom hostname on oohbubbles.com (DNS stays in Azure).
    triggers: [triggers.fetch({ pattern: "lr.novotny.org/*", zone: "oohbubbles.com" })],
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true },
    exports: {
      LrMcp: exports.durableObject({ storage: "sqlite", container: lrMcp }),
    },
    env: {
      LR_MCP: bindings.durableObject({ worker: "lr-mcp", exportName: "LrMcp" }),
      STATE: bindings.kv({ id: "efae419e9b1b4536a152b40720f782f8" }),
      OAUTH_KV: bindings.kv({ id: "d457ba1e9bd74a4e997f3115f7f5d5cf" }),
      ADOBE_CLIENT_ID: bindings.secret(),
      ADOBE_CLIENT_SECRET: bindings.secret(),
      ALLOWED_EMAILS: bindings.secret(),
    },
  },
  containers: [lrMcp],
});
