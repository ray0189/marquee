/**
 * MME benchmark: plays the same file through each engine and records start-up, seek, frame pacing, dropped frames,
 * rebuffers, main-thread load (long tasks, event-loop lag) and JS heap. A second test decodes the video track with
 * WebCodecs (hardware preferred), optionally drawing every frame with WebGPU, to measure 4K60 headroom.
 *
 * Browsers don't expose process CPU or RAM; run `node mme/bench/sample-proc.mjs` alongside for those.
 * Automation: `await window.__mmeBench.runAll({ files, engines, seconds })` returns the results.
 */
import { getEngineCaps } from "@marquee/mme/capabilities";
import { loadCore } from "@marquee/mme/core";
import { diagnostics, installDiagnostics } from "@marquee/mme/diagnostics";
import { MME_VERSION } from "@marquee/mme/flags";
import type { EngineSession } from "@marquee/mme/types";
import { RemuxSession, remuxSupported } from "../lib/remux";
import { MmeSession } from "@marquee/mme/session";
import { prewarmWorker } from "@marquee/mme/workers";

type Engine = "native" | "legacy" | "mme" | "mme-ffmpeg";
interface Media {
  name: string;
  url: string;
  size?: number;
}
export interface Result {
  engine: Engine;
  file: string;
  ok: boolean;
  error?: string;
  openMs?: number;
  startupMs?: number | null;
  seekMs?: number | null;
  playedS?: number;
  framesTotal?: number;
  framesDropped?: number;
  droppedPct?: number;
  fps?: number;
  p50?: number;
  p95?: number;
  p99?: number;
  jank?: number;
  rebuffers?: number;
  rebufferMs?: number;
  longTaskMs?: number;
  loopLagP95?: number;
  heapPeakMB?: number | null;
  /** Heap growth during this run (peak minus heap at its start): earlier runs' garbage doesn't count. */
  heapGrowthMB?: number | null;
  resolution?: string;
  recoveries?: number;
  gapsSkipped?: number;
  hw?: string;
  path?: string;
  tStart?: number; // wall clock (ms), to line up with mme/bench/sample-proc.mjs output
  tEnd?: number;
}

const $ = <T extends HTMLElement>(s: string) => document.querySelector(s) as T;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const results: Result[] = [];
let media: Media[] = [];
let localFile: File | null = null;

/** First presented frame (requestVideoFrameCallback), or real playback progress when the window isn't rendering
 *  (rVFC doesn't fire for a hidden window, which made every run there look like a failure). */
function frame(v: HTMLVideoElement, timeoutMs: number): Promise<boolean> {
  return new Promise((res) => {
    const from = v.currentTime;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      v.removeEventListener("timeupdate", onTime);
      res(true);
    };
    const onTime = () => {
      if (v.readyState >= 2 && Math.abs(v.currentTime - from) > 0.04) done();
    };
    const t = setTimeout(() => {
      settled = true;
      v.removeEventListener("timeupdate", onTime);
      res(false);
    }, timeoutMs);
    const rv = v as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
    rv.requestVideoFrameCallback?.(done);
    v.addEventListener("timeupdate", onTime);
  });
}

async function runOne(engine: Engine, m: Media, seconds: number, seek: boolean, log: (s: string) => void): Promise<Result> {
  const stage = $("#stage");
  stage.innerHTML = "";
  const v = document.createElement("video");
  // ?bg=1: unmuted at 1% so a backgrounded window keeps playing (Chromium pauses silent background video);
  // keep it muted otherwise so autoplay is always allowed.
  if (new URLSearchParams(location.search).get("bg") === "1") v.volume = 0.01;
  else v.muted = true;
  v.playsInline = true;
  v.autoplay = true;
  v.style.cssText = "width:100%;max-height:52vh;background:#000;border-radius:8px";
  stage.appendChild(v);
  const src: string | Blob = m.url === "local" && localFile ? localFile : new URL(m.url, location.href).href;
  let session: EngineSession | null = null;
  let error: string | null = null;
  const t0 = performance.now();
  const tStart = Date.now();
  const heap0 = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null;
  try {
    if (engine === "legacy") {
      if (typeof src !== "string") throw new Error("legacy engine needs a URL (local files: MME or native)");
      session = await RemuxSession.open(src, 0, "en");
    } else if (engine === "mme") session = await MmeSession.open(src, 0, "en");
    else if (engine === "mme-ffmpeg") session = await MmeSession.open(src, 0, "en", { backend: "libav" });
    const openMs = Math.round(performance.now() - t0);
    if (session) session.onError = (e) => (error = String((e as Error)?.message ?? e));
    diagnostics.attach(v, { mode: engine === "native" ? "direct" : "remux", session, startedAt: t0 });
    diagnostics.startSampling();
    v.addEventListener("error", () => (error ??= `media error ${v.error?.code} ${v.error?.message ?? ""}`));
    v.src = session ? session.url : typeof src === "string" ? src : URL.createObjectURL(src);
    session?.bind(v);
    void v.play().catch(() => undefined);
    if (!(await frame(v, 30000))) throw new Error(error ?? "no frame within 30 s");
    log(`  ${engine}: first frame after ${Math.round(performance.now() - t0)} ms`);
    const until = performance.now() + seconds * 1000;
    while (performance.now() < until && !error) await sleep(250);
    let seekMs: number | null = null;
    if (seek && !error && isFinite(v.duration) && v.duration > 10) {
      const target = Math.min(v.duration - 6, v.duration * 0.6);
      const ts = performance.now();
      v.currentTime = target;
      await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
      if (await frame(v, 20000)) seekMs = Math.round(performance.now() - ts);
      log(`  ${engine}: seek to ${target.toFixed(0)} s took ${seekMs ?? "timeout"} ms`);
      await sleep(4000);
    }
    if (error) throw new Error(error);
    const s = diagnostics.snapshot();
    return {
      engine,
      file: m.name,
      ok: true,
      openMs,
      startupMs: s.startupMs,
      seekMs,
      playedS: Math.round((performance.now() - t0) / 100) / 10,
      framesTotal: s.frames.total,
      framesDropped: s.frames.dropped,
      droppedPct: s.frames.droppedPct,
      fps: s.frames.fps,
      p50: s.frames.p50,
      p95: s.frames.p95,
      p99: s.frames.p99,
      jank: s.frames.jank,
      rebuffers: s.rebuffers,
      rebufferMs: s.rebufferMs,
      longTaskMs: s.longTaskMs,
      loopLagP95: s.loopLagP95,
      heapPeakMB: s.heapPeakMB,
      heapGrowthMB: s.heapPeakMB !== null && heap0 !== null ? Math.round(s.heapPeakMB - heap0 / 1048576) : null,
      resolution: s.resolution,
      recoveries: s.engineStats?.recoveries,
      gapsSkipped: s.engineStats?.gapsSkipped,
      hw: s.engineStats?.decode?.hardware,
      path: s.engineStats ? `${s.engineStats.backend}${s.engineStats.transcode ? ` ${s.engineStats.transcode.from}→h264 (${s.engineStats.transcode.decoder})` : ""}` : engine,
      tStart,
      tEnd: Date.now(),
    };
  } catch (e) {
    return { engine, file: m.name, ok: false, error: String((e as Error)?.message ?? e) };
  } finally {
    diagnostics.detach();
    session?.destroy();
    v.removeAttribute("src");
    v.load();
  }
}

const COLS: (keyof Result)[] = ["file", "engine", "path", "ok", "openMs", "startupMs", "seekMs", "fps", "framesTotal", "framesDropped", "droppedPct", "p95", "p99", "jank", "rebuffers", "longTaskMs", "loopLagP95", "heapGrowthMB", "resolution", "hw", "recoveries", "gapsSkipped", "error"];

function render() {
  $("#results").innerHTML =
    `<table><thead><tr>${COLS.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>` +
    results.map((r) => `<tr class="${r.ok ? "" : "bad"}">${COLS.map((c) => `<td>${r[c] ?? ""}</td>`).join("")}</tr>`).join("") +
    "</tbody></table>";
}

async function runAll(opts: { files?: string[]; engines?: Engine[]; seconds?: number; seek?: boolean } = {}): Promise<Result[]> {
  const log = (s: string) => {
    $("#log").textContent += s + "\n";
  };
  const engines = opts.engines ?? (["native", "legacy", "mme"] as Engine[]);
  const files = media.filter((m) => !opts.files || opts.files.includes(m.name));
  for (const [fi, m] of files.entries()) {
    log(`${m.name}`);
    // Rotate the order per file so no engine always runs after the others (and inherits their garbage).
    const order = engines.map((_, i) => engines[(i + fi) % engines.length]);
    for (const e of order) {
      const r = await runOne(e, m, opts.seconds ?? 20, opts.seek ?? true, log);
      if (!r.ok) log(`  ${e}: FAILED ${r.error}`);
      results.push(r);
      render();
      await sleep(1500); // let memory settle between runs
    }
  }
  return results;
}

async function decodeTest(m: Media, gpu: boolean, hardware: "prefer-hardware" | "prefer-software" = "prefer-hardware") {
  const w = new Worker(new URL("./decode.worker.ts", import.meta.url), { type: "module" });
  let canvas: OffscreenCanvas | undefined;
  if (gpu) {
    const c = document.createElement("canvas");
    c.width = 3840;
    c.height = 2160;
    c.style.cssText = "width:240px;aspect-ratio:16/9;background:#000";
    $("#stage").replaceChildren(c);
    canvas = c.transferControlToOffscreen();
  }
  const src = m.url === "local" && localFile ? localFile : new URL(m.url, location.href).href;
  const r = await new Promise<Record<string, unknown>>((res) => {
    w.onmessage = (e) => res(e.data);
    w.postMessage({ src, seconds: 10, canvas, hardware }, canvas ? [canvas] : []);
  });
  w.terminate();
  return { file: m.name, ...r };
}

async function main() {
  installDiagnostics();
  prewarmWorker(); // as the app does at site load when MME is on
  const core = await loadCore();
  const caps = await getEngineCaps();
  $("#caps").textContent = `MME ${MME_VERSION} · wasm core ${core?.version() ?? "FAILED"} · remux ${remuxSupported() ? "yes" : "no"} · webcodecs ${caps.webcodecs} · webgpu ${caps.webgpu ?? "no"} · ${caps.managedMse ? "ManagedMSE" : caps.mse ? "MSE" : "no MSE"} · worker MSE ${caps.workerMse} · ${caps.cores} cores${caps.memoryGB ? ` · ${caps.memoryGB} GB` : ""}\n${navigator.userAgent}`;
  try {
    media = await (await fetch("/bench-media/index.json")).json();
  } catch {
    media = [];
  }
  const sel = $<HTMLSelectElement>("#file");
  const fill = () => (sel.innerHTML = media.map((m) => `<option value="${m.name}">${m.name}${m.size ? ` (${(m.size / 1048576).toFixed(0)} MB)` : ""}</option>`).join(""));
  fill();
  $<HTMLInputElement>("#local").onchange = (e) => {
    localFile = (e.target as HTMLInputElement).files?.[0] ?? null;
    if (localFile) {
      media = media.filter((m) => m.url !== "local");
      media.unshift({ name: localFile.name, url: "local", size: localFile.size });
      fill();
    }
  };
  $<HTMLInputElement>("#url").onchange = (e) => {
    const u = (e.target as HTMLInputElement).value.trim();
    if (u) {
      media.unshift({ name: u.split("/").pop() || u, url: u });
      fill();
    }
  };
  const engines = () => [...document.querySelectorAll<HTMLInputElement>("[name=engine]:checked")].map((i) => i.value as Engine);
  $("#run").onclick = () => void runAll({ files: [sel.value], engines: engines(), seconds: +$<HTMLInputElement>("#secs").value || 20 });
  $("#runall").onclick = () => void runAll({ engines: engines(), seconds: +$<HTMLInputElement>("#secs").value || 20 });
  $("#decode").onclick = async () => {
    const m = media.find((x) => x.name === sel.value)!;
    const log = $("#log");
    for (const [gpu, hw] of [[false, "prefer-hardware"], [true, "prefer-hardware"], [false, "prefer-software"]] as const) {
      const r = await decodeTest(m, gpu, hw);
      log.textContent += `decode ${JSON.stringify(r)}\n`;
      decodes.push(r);
    }
  };
  $("#json").onclick = () => {
    const blob = new Blob([JSON.stringify({ version: MME_VERSION, ua: navigator.userAgent, caps, results, decodes }, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `mme-bench-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
    a.click();
  };
  const save = (name: string, extra: object = {}) =>
    fetch(`/__mme/results?name=${encodeURIComponent(name)}`, { method: "POST", body: JSON.stringify({ version: MME_VERSION, ua: navigator.userAgent, caps, results, decodes, ...extra }, null, 2) }).then((r) => r.text());
  (window as unknown as { __mmeBench: object }).__mmeBench = {
    save,
    recoveryTest,
    switchTest,
    subtitleTest,
    renderTest, runAll, decodeTest: (name: string, gpu = false, hw: "prefer-hardware" | "prefer-software" = "prefer-hardware") => decodeTest(media.find((m) => m.name === name)!, gpu, hw), results, decodes, media: () => media, caps };
}
const decodes: Record<string, unknown>[] = [];

/** Play with MME, inject failures into the lanes, check playback keeps going. */
async function recoveryTest(name: string, faults: { lane: "video" | "audio"; message?: string; atS: number }[]) {
  const m = media.find((x) => x.name === name)!;
  const v = document.createElement("video");
  // ?bg=1: unmuted at 1% so a backgrounded window keeps playing (Chromium pauses silent background video);
  // keep it muted otherwise so autoplay is always allowed.
  if (new URLSearchParams(location.search).get("bg") === "1") v.volume = 0.01;
  else v.muted = true;
  v.playsInline = true;
  $("#stage").replaceChildren(v);
  let error: string | null = null;
  const s = await MmeSession.open(new URL(m.url, location.href).href, 0, "en");
  s.onError = (e) => (error = String((e as Error)?.message ?? e));
  v.src = s.url;
  s.bind(v);
  void v.play().catch(() => undefined);
  for (const f of faults.filter((x) => x.atS < 0)) s.injectFault(f.lane, f.message); // during start-up
  await frame(v, 30000);
  const t0 = performance.now();
  for (const f of faults.filter((x) => x.atS >= 0)) {
    while (performance.now() - t0 < f.atS * 1000) await sleep(100);
    s.injectFault(f.lane, f.message);
  }
  await sleep(6000);
  const st = s.stats();
  const out = { file: name, error, at: +v.currentTime.toFixed(1), paused: v.paused, readyState: v.readyState, recoveries: st.recoveries, lastRecovery: st.lastRecovery };
  s.destroy();
  return out;
}

/** Presenters: draw known YUV pictures (SDR and HDR) and read the pixels back. */
async function renderTest(kind: "webgpu" | "webgl2") {
  const { createPresenter } = await import("@marquee/mme/render/presenter");
  const W = 64;
  const H = 36;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  $("#stage").replaceChildren(canvas);
  const p = await createPresenter(canvas, kind);
  const pq = (nits: number) => {
    const m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
    const y = Math.pow(nits / 10000, m1);
    return Math.pow((c1 + c2 * y) / (1 + c3 * y), m2);
  };
  const flat = (y: number, u: number, v: number, deep: boolean) => {
    const A = deep ? Uint16Array : Uint8Array;
    const plane = (val: number, w: number, h: number) => ({ data: new A(w * h).fill(val), stride: w });
    return [plane(y, W, H), plane(u, W / 2, H / 2), plane(v, W / 2, H / 2)] as [any, any, any];
  };
  const read = () => {
    const c2 = document.createElement("canvas");
    c2.width = W;
    c2.height = H;
    const ctx = c2.getContext("2d")!;
    ctx.drawImage(canvas, 0, 0);
    const d = ctx.getImageData(W / 2, H / 2, 1, 1).data;
    return [d[0], d[1], d[2]];
  };
  const sdr = { matrix: "bt709", transfer: "sdr", wideGamut: false, fullRange: false, bitDepth: 8 } as const;
  const hdr = { matrix: "bt2020", transfer: "pq", wideGamut: true, fullRange: false, bitDepth: 10, masteringPeak: 1000 } as const;
  const hlg = { ...hdr, transfer: "hlg" } as const;
  const cases: [string, any, [number, number, number], boolean, number[]][] = [
    ["SDR white (Y 235)", sdr, [235, 128, 128], false, [255, 255, 255]],
    ["SDR black (Y 16)", sdr, [16, 128, 128], false, [0, 0, 0]],
    ["SDR mid grey (Y 126)", sdr, [126, 128, 128], false, [121, 121, 121]],
    ["SDR red (BT.709)", sdr, [63, 102, 240], false, [255, 0, 0]],
    ["PQ 100 nits", hdr, [Math.round(64 + pq(100) * 876), 512, 512], true, [186, 186, 186]],
    // BT.2390 with a 250-nit target bends from ~130 nits up, so 203-nit reference white lands just under SDR white
    // (sRGB 244 = 90 % linear), keeping room for highlights. PQ 203 and HLG 75 % both mean 203 nits: same output.
    ["PQ 203 nits (ref white)", hdr, [Math.round(64 + pq(203) * 876), 512, 512], true, [244, 243, 244]],
    ["PQ 1000 nits (peak)", hdr, [Math.round(64 + pq(1000) * 876), 512, 512], true, [255, 255, 255]],
    ["HLG 75% (ref white)", hlg, [Math.round(64 + 0.75 * 876), 512, 512], true, [244, 243, 244]],
  ];
  const out: { name: string; got: number[]; want: number[]; ok: boolean }[] = [];
  for (const [name, color, [y, u, v], deep, want] of cases) {
    // read in the same task: WebGPU/WebGL drop the canvas contents once it has been presented
    p.drawYuv({ width: W, height: H, planes: flat(y, u, v, deep), chroma: [1, 1], color });
    const got = read();
    await sleep(10);
    out.push({ name, got, want, ok: got.every((g, i) => Math.abs(g - want[i]) <= 4) });
  }
  // zero-copy path: a VideoFrame (WebGPU only)
  if (p.kind === "webgpu" && typeof VideoFrame !== "undefined") {
    const src = new OffscreenCanvas(W, H);
    const sctx = src.getContext("2d")!;
    sctx.fillStyle = "rgb(30, 160, 220)";
    sctx.fillRect(0, 0, W, H);
    const f = new VideoFrame(src, { timestamp: 0 });
    p.drawFrame(f);
    const got = read();
    f.close();
    out.push({ name: "VideoFrame (external texture)", got, want: [30, 160, 220], ok: got.every((g, i) => Math.abs(g - [30, 160, 220][i]) <= 4) });
  }
  p.destroy();
  return { presenter: p.kind, results: out };
}

/** Embedded subtitles through the FFmpeg backend + overlay: seek to each time, render, sample the overlay. */
async function subtitleTest(name: string, track: number, times: number[]) {
  const { SubtitleOverlay } = await import("@marquee/mme/subtitle-overlay");
  const m = media.find((x) => x.name === name)!;
  const wrap = document.createElement("div");
  wrap.style.cssText = "position:relative;width:640px;height:360px;background:#000";
  const v = document.createElement("video");
  v.style.cssText = "width:100%;height:100%";
  v.volume = 0.01;
  wrap.appendChild(v);
  $("#stage").replaceChildren(wrap);
  const s = await MmeSession.open(new URL(m.url, location.href).href, 0, "en", { backend: "libav" });
  let error: string | null = null;
  s.onError = (e) => (error = String((e as Error)?.message ?? e));
  const ov = new SubtitleOverlay(v, { fonts: s.fonts });
  s.onSubtitle = (e) => e.track === track && ov.push(e);
  await ov.setTrack(s.subtitleTracks[track]);
  for (const e of s.subtitlesSoFar(track)) ov.push(e);
  v.src = s.url;
  s.bind(v);
  await new Promise((r) => v.addEventListener("loadeddata", r, { once: true }));
  await sleep(1500); // let the pipeline read ahead (subtitle packets arrive with it)
  const shots: { t: number; inked: number; sample: number[] }[] = [];
  for (const t of times) {
    v.currentTime = t;
    await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
    await sleep(300);
    await ov.renderNow();
    await sleep(200);
    const c = ov.surface;
    let inked = 0;
    let sample: number[] = [];
    if (c && c.width && c.height) {
      const probe = document.createElement("canvas");
      probe.width = c.width;
      probe.height = c.height;
      const ctx = probe.getContext("2d")!;
      ctx.drawImage(c, 0, 0);
      const d = ctx.getImageData(0, 0, probe.width, probe.height).data;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 0) inked++;
      const mid = ((Math.floor(probe.height * 0.82) * probe.width + Math.floor(probe.width / 2)) * 4) | 0;
      sample = [d[mid], d[mid + 1], d[mid + 2], d[mid + 3]];
    }
    shots.push({ t, inked, sample });
  }
  const out = { file: name, track: s.subtitleTracks[track], tracks: s.subtitleTracks.length, fonts: s.fonts.length, received: s.subtitlesSoFar(track).length, shots, error };
  await ov.clear();
  s.destroy();
  return out;
}

/** Switch audio tracks during MME playback and check the picture keeps playing. */
async function switchTest(name: string) {
  const m = media.find((x) => x.name === name)!;
  const v = document.createElement("video");
  // ?bg=1: unmuted at 1% so a backgrounded window keeps playing (Chromium pauses silent background video);
  // keep it muted otherwise so autoplay is always allowed.
  if (new URLSearchParams(location.search).get("bg") === "1") v.volume = 0.01;
  else v.muted = true;
  v.playsInline = true;
  $("#stage").replaceChildren(v);
  const s = await MmeSession.open(new URL(m.url, location.href).href, 0, "en");
  let error: string | null = null;
  s.onError = (e) => (error = String((e as Error)?.message ?? e));
  v.src = s.url;
  s.bind(v);
  void v.play().catch(() => undefined);
  await frame(v, 30000);
  await sleep(3000);
  const before = v.currentTime;
  const tracks = s.audios.map((a) => `${a.label} (${a.codec}${a.copy ? " copy" : ` → ${a.out}`})`);
  const t = performance.now();
  await s.switchAudio(s.audioIndex === 0 ? 1 : 0);
  const switchMs = Math.round(performance.now() - t);
  await sleep(4000);
  const out = { tracks, picked: s.audioIndex, switchMs, before: +before.toFixed(1), after: +v.currentTime.toFixed(1), paused: v.paused, error };
  s.destroy();
  return out;
}

void main();
