import react from "@vitejs/plugin-react";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

process.env.VITE_APP_NAME ||= "Marquee"; // also fills %VITE_APP_NAME% in index.html

// MME benchmark page (bench.html) is served by the dev server always, but only built when MME_BENCH=1, so it
// never ships in a normal build.
const input: Record<string, string> = { main: resolve(__dirname, "index.html") };
if (process.env.MME_BENCH === "1") input.bench = resolve(__dirname, "bench.html");

/** Dev server only: lets bench.html save its results into mme/bench/results/ (POST /__mme/results?name=...). */
const benchResults = (): Plugin => ({
  name: "mme-bench-results",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use("/__mme/results", (req, res) => {
      const name = (new URL(req.url ?? "", "http://x").searchParams.get("name") ?? "results").replace(/[^\w.-]/g, "_").slice(0, 80);
      if (req.method !== "POST") return void ((res.statusCode = 405), res.end());
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          JSON.parse(body);
          const dir = resolve(__dirname, "../mme/bench/results");
          mkdirSync(dir, { recursive: true });
          writeFileSync(resolve(dir, `${name}.json`), body);
          res.end("saved");
        } catch {
          res.statusCode = 400;
          res.end("bad json");
        }
      });
    });
  },
});

// The MME SDK lives in ../mme/sdk (framework-independent, reusable on its own). The app uses its source directly;
// its dependencies resolve from this app's node_modules (one copy).
const sdk = resolve(__dirname, "../mme/sdk/src");

export default defineConfig({
  plugins: [react(), benchResults()],
  resolve: {
    alias: [
      { find: /^@marquee\/mme(\/.*)?$/, replacement: `${sdk}$1` },
      // JASSUB imports a GPL-3.0 polyfill for a browser API all targets have: replaced by an empty shim (licence audit).
      { find: /^rvfc-polyfill$/, replacement: `${sdk}/shims/rvfc-polyfill.ts` },
    ],
    dedupe: ["mediabunny", "@mediabunny/ac3", "@mediabunny/dts", "@mediabunny/truehd", "@mediabunny/flac-encoder", "jassub"],
  },
  // JASSUB finds its worker, WASM and default font with new URL(..., import.meta.url): pre-bundling would break that.
  // Its CommonJS dependencies still need converting.
  optimizeDeps: { exclude: ["jassub"], include: ["jassub > throughput", "jassub > abslink", "jassub > abslink/w3c", "jassub > lfa-ponyfill"] },
  server: { port: 5173, fs: { allow: [resolve(__dirname), resolve(__dirname, "../mme/sdk")] }, proxy: { "/api": { target: process.env.API_URL ?? "http://localhost:8100", changeOrigin: false } } },
  // The MME pipeline worker loads mediabunny and its decoders on demand, which needs ES-module workers.
  worker: { format: "es" },
  build: { sourcemap: false, chunkSizeWarningLimit: 900, rollupOptions: { input } },
});
