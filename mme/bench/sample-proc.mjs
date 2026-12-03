#!/usr/bin/env node
// Samples real process CPU and RAM for the browser while a benchmark runs (browsers don't expose these to pages).
// Usage: [MME_JSONL=1] node mme/bench/sample-proc.mjs [seconds=60] [name-regex="Chrome|Chromium|Safari|WebKit|firefox|Edge|Electron|Claude"]
// macOS and Linux use `ps`; Windows uses PowerShell Get-Process (CPU from accumulated processor time).
import { execFileSync } from "node:child_process";

const secs = +(process.argv[2] ?? 60);
const re = new RegExp(process.argv[3] ?? "Chrome|Chromium|Safari|WebKit|firefox|Edge|Electron|Claude", "i");
const win = process.platform === "win32";
const samples = [];
let lastCpu = null;

function sample() {
  if (win) {
    const out = execFileSync("powershell", ["-NoProfile", "-Command", "Get-Process | Select-Object ProcessName,CPU,WorkingSet64 | ConvertTo-Csv -NoTypeInformation"], { encoding: "utf8" });
    let cpuS = 0, rss = 0;
    for (const line of out.split(/\r?\n/).slice(1)) {
      const [name, cpu, ws] = line.split(",").map((x) => x.replace(/"/g, ""));
      if (name && re.test(name)) { cpuS += +cpu || 0; rss += +ws || 0; }
    }
    const now = Date.now();
    const pct = lastCpu ? ((cpuS - lastCpu.cpuS) / ((now - lastCpu.at) / 1000)) * 100 : 0;
    lastCpu = { cpuS, at: now };
    return { cpu: pct, rssMB: rss / 1048576 };
  }
  const out = execFileSync("ps", ["-A", "-o", "%cpu=,rss=,comm="], { encoding: "utf8" });
  let cpu = 0, rss = 0;
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^([\d.]+)\s+(\d+)\s+(.*)$/);
    if (m && re.test(m[3])) { cpu += +m[1]; rss += +m[2] * 1024; }
  }
  return { cpu, rssMB: rss / 1048576 };
}

const stat = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0;
  return { mean: +(s.reduce((a, b) => a + b, 0) / (s.length || 1)).toFixed(1), p95: +q(0.95).toFixed(1), max: +(s[s.length - 1] ?? 0).toFixed(1) };
};

const t = setInterval(() => {
  const s = sample();
  samples.push(s);
  if (process.env.MME_JSONL) console.log(JSON.stringify({ t: Date.now(), cpu: +s.cpu.toFixed(1), rssMB: +s.rssMB.toFixed(0) }));
  process.stderr.write(`\r${samples.length}s cpu ${s.cpu.toFixed(0)}% rss ${s.rssMB.toFixed(0)} MB   `);
}, 1000);
setTimeout(() => {
  clearInterval(t);
  const body = win ? samples.slice(1) : samples;
  console.log("\n" + JSON.stringify({ process: re.source, seconds: body.length, cpuPct: stat(body.map((s) => s.cpu)), rssMB: stat(body.map((s) => s.rssMB)) }, null, 2));
}, secs * 1000 + 200);
