import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";

// Library build: every top-level module is its own entry, so apps import only what they use. Workers and WASM are
// emitted as separate assets and loaded on demand.
const entries = Object.fromEntries(
  readdirSync(resolve(__dirname, "src"))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.includes(".worker."))
    .map((f) => [f.replace(/\.ts$/, ""), resolve(__dirname, "src", f)]),
);

export default defineConfig({
  // JASSUB imports `rvfc-polyfill` (GPL-3.0) for an API every target has: replaced by an empty shim.
  resolve: { alias: [{ find: /^rvfc-polyfill$/, replacement: resolve(__dirname, "src/shims/rvfc-polyfill.ts") }] },
  worker: { format: "es" },
  build: {
    target: "es2021",
    outDir: "dist",
    lib: { entry: entries, formats: ["es"] },
    rollupOptions: { external: [/^mediabunny/, /^@mediabunny\//, /^jassub/] },
    sourcemap: true,
  },
});
