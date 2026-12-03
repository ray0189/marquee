#!/usr/bin/env node
// Joins bench.html results (JSON) with sample-proc.mjs per-second samples (JSONL) into a Markdown table.
// Usage: node mme/bench/report.mjs results.json proc.jsonl
import { readFileSync } from "node:fs";

const [resPath, procPath] = process.argv.slice(2);
const res = JSON.parse(readFileSync(resPath, "utf8"));
const proc = procPath ? readFileSync(procPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const f = (x, d = 0) => (x == null || Number.isNaN(x) ? "–" : (+x).toFixed(d));
const idle = res.idleFrom ? proc.filter((p) => p.t >= res.idleFrom - 15000 && p.t < res.idleFrom) : [];
const base = { cpu: mean(idle.map((p) => p.cpu)), rss: mean(idle.map((p) => p.rssMB)) };

const rows = [["file", "engine", "ok", "open ms", "first frame ms", "seek ms", "fps", "dropped", "p95 ms", "p99 ms", "jank", "rebuf", "long tasks ms", "heap growth MB", "CPU % (Δidle)", "RSS MB (Δidle)", "hw"]];
for (const r of res.results) {
  // skip the first 2 s of each run (worker/decoder spin-up) when it's long enough
  const s = proc.filter((p) => r.tStart && p.t >= r.tStart + 2000 && p.t <= r.tEnd);
  const cpu = mean(s.map((p) => p.cpu)) - (base.cpu || 0);
  const rss = s.length ? Math.max(...s.map((p) => p.rssMB)) - (base.rss || 0) : NaN;
  rows.push([r.file, r.engine, r.ok ? "yes" : `no: ${r.error}`, f(r.openMs), f(r.startupMs), f(r.seekMs), f(r.fps, 1), `${r.framesDropped ?? "–"}/${r.framesTotal ?? "–"}`, f(r.p95, 1), f(r.p99, 1), f(r.jank), f(r.rebuffers), f(r.longTaskMs), f(r.heapGrowthMB ?? r.heapPeakMB, 0), s.length ? f(cpu) : "–", s.length ? f(rss) : "–", r.hw ?? ""]);
}
console.log(`Idle baseline: CPU ${f(base.cpu)} %, RSS ${f(base.rss)} MB\n`);
console.log(rows.map((r, i) => `| ${r.join(" | ")} |` + (i === 0 ? `\n|${r.map(() => " --- ").join("|")}|` : "")).join("\n"));
