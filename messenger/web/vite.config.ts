import { existsSync, readFileSync } from "node:fs";
import { defineConfig } from "vite";

// In development and tests, Synapse runs on :8008. In production Caddy does this job.
const proxy = { "/_matrix": "http://127.0.0.1:8008" };
// Previews run under the same policy production uses.
const caddyfile = "../server/Caddyfile";
const csp = (existsSync(caddyfile) ? readFileSync(caddyfile, "utf8") : "").match(/Content-Security-Policy "([^"]+)"/)?.[1] ?? "";

export default defineConfig(({ command, isPreview }) => ({
  server: { proxy },
  preview: { proxy, headers: isPreview || command === "serve" ? { "Content-Security-Policy": csp } : {} },
  optimizeDeps: { exclude: ["@matrix-org/matrix-sdk-crypto-wasm"] },
  build: { target: "es2023", chunkSizeWarningLimit: 2500, assetsInlineLimit: 0 },
}));
