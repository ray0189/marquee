#!/usr/bin/env node
/**
 * MME SDK tests, runnable with plain Node (no test framework): each `*.test.ts` here is bundled with esbuild
 * (taken from the host app's node_modules, so the SDK needs no install of its own) and run with `node --test`.
 *
 *   cd web && npm run test:mme          # or: node mme/sdk/test/run.mjs
 *   MME_NODE_MODULES=/path/to/node_modules node mme/sdk/test/run.mjs   (standalone checkout)
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const nodeModules = resolve(process.env.MME_NODE_MODULES ?? join(here, "../../../web/node_modules"));
const require = createRequire(join(nodeModules, "noop.js"));
const esbuild = require("esbuild");

const filter = process.argv[2] ?? "";
const tests = readdirSync(here).filter((f) => f.endsWith(".test.ts") && f.includes(filter));
const out = mkdtempSync(join(tmpdir(), "mme-test-"));
try {
  await esbuild.build({
    entryPoints: tests.map((f) => join(here, f)),
    outdir: out,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    nodePaths: [nodeModules],
    // mediabunny's internal mixer, imported by the regression test that shows the bug MME's downmix replaces
    alias: { "mediabunny-internal-resample": join(nodeModules, "mediabunny/dist/modules/src/resample.js") },
    define: { "import.meta.env": "{}" },
    logLevel: "warning",
  });
  const files = readdirSync(out).filter((f) => f.endsWith(".mjs")).map((f) => join(out, f));
  const r = spawnSync(process.execPath, ["--test", "--test-reporter=spec", ...files], { stdio: "inherit", env: { ...process.env, MME_WASM: join(here, "../src/wasm/mme_core_bg.wasm") } });
  process.exitCode = r.status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
