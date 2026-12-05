#!/usr/bin/env node
/**
 * Verifies, on a production build (web/dist), that the heavy on-demand codec chunks (mediabunny DTS / AC-3 /
 * TrueHD decoders, FLAC encoder, libav.js modules) are not in the entry HTML and are only preloaded at their own
 * dynamic-import site. Exit code 1 if one is pulled in eagerly.
 *
 *   cd web && npm run build && node ../mme/bench/check-lazy-chunks.mjs
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dist = resolve(process.argv[2] ?? "dist");
const assets = join(dist, "assets");
const html = readFileSync(join(dist, "index.html"), "utf8");
const HEAVY = /mediabunny-(dts|ac3|truehd|flac-encoder)|libav-[\d.]+-mme/;
let bad = 0;
for (const m of html.matchAll(/(?:src|href)="\/assets\/([^"]+)"/g)) {
  if (HEAVY.test(m[1])) (bad++, console.error(`eager in index.html: ${m[1]}`));
}
for (const f of readdirSync(assets).filter((f) => f.endsWith(".js"))) {
  const s = readFileSync(join(assets, f), "utf8");
  // static imports of a heavy chunk
  for (const m of s.matchAll(/(?:^|[;\n])\s*import\s*[^()"']*?from\s*["']\.\/([^"']+)["']/g)) if (HEAVY.test(m[1])) (bad++, console.error(`static import in ${f}: ${m[1]}`));
  const deps = s.match(/f=\[("assets\/[^\]]*)\]/);
  if (!deps) continue;
  const files = JSON.parse(`[${deps[1]}]`);
  const calls = [...s.matchAll(/__vite__mapDeps\(\[([\d,]+)\]\)/g)].map((c) => c[1].split(",").map(Number));
  files.forEach((file, i) => {
    if (!HEAVY.test(file)) return;
    const sites = calls.filter((c) => c.includes(i));
    const shared = sites.filter((c) => c.some((x) => x !== i && HEAVY.test(files[x])));
    console.log(`${f}: ${file.replace("assets/", "")} preloaded at ${sites.length} import site(s)${shared.length ? ", SHARED with another heavy chunk" : ""}`);
    if (shared.length) bad++;
  });
}
console.log(bad ? `FAIL: ${bad} eager heavy chunk(s)` : "OK: codec chunks load only on demand");
process.exitCode = bad ? 1 : 0;
