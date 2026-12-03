/**
 * Engine diagnostics: measures every playback (legacy or MME) and, when asked, shows a small overlay.
 *
 * The overlay is hidden by default and never changes the player's own UI. Open it with Alt+Shift+D or ?mme_diag=1.
 * It also holds the experimental MME toggle. Everything is available from the console as `window.__mme`.
 *
 * Measured: start-up time, frame pacing (requestVideoFrameCallback), dropped / total frames
 * (getVideoPlaybackQuality), rebuffers, buffer ahead, main-thread long tasks and event-loop lag (a CPU proxy:
 * browsers don't expose process CPU), JS heap (Chromium), and the engine's own stats.
 */
import { coreNow, loadCore } from "./core";
import { getEngineCaps, type EngineCaps } from "./capabilities";
import { diagEnabled, mmeEnabled, MME_VERSION, setDiag, setMme } from "./flags";
import type { EngineSession, EngineStats } from "./types";

export interface DiagSnapshot {
  version: string;
  engine: string;
  mode: string;
  mmeFlag: boolean;
  wasm: string | null;
  at: number;
  duration: number;
  resolution: string;
  startupMs: number | null;
  frames: { total: number; dropped: number; droppedPct: number; fps: number; p50: number; p95: number; p99: number; jank: number };
  rebuffers: number;
  rebufferMs: number;
  bufferAhead: number;
  longTaskMs: number;
  loopLagP95: number;
  heapMB: number | null;
  heapPeakMB: number | null;
  engineStats: EngineStats | null;
  caps: EngineCaps | null;
}

type Frames = { push(ms: number): void; percentile(p: number): number; fps(): number; jank(e: number): number; reset(): void; free?(): void };

/** JS fallback for when the WASM core isn't loaded. */
class JsFrames implements Frames {
  private v: number[] = [];
  push(ms: number) {
    this.v.push(ms);
    if (this.v.length > 4096) this.v.shift();
  }
  percentile(p: number) {
    if (!this.v.length) return 0;
    const s = [...this.v].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.round((p / 100) * (s.length - 1)))];
  }
  fps() {
    const m = this.percentile(50);
    return m > 0 ? 1000 / m : 0;
  }
  jank(e: number) {
    return this.v.filter((x) => x > e * 1.5).length;
  }
  reset() {
    this.v = [];
  }
}

const ahead = (v: HTMLVideoElement) => {
  for (let i = 0; i < v.buffered.length; i++) if (v.currentTime >= v.buffered.start(i) - 0.1 && v.currentTime <= v.buffered.end(i)) return v.buffered.end(i) - v.currentTime;
  return 0;
};

export class Diagnostics {
  private video: HTMLVideoElement | null = null;
  private session: EngineSession | null = null;
  private mode = "";
  private t0 = 0;
  private startupMs: number | null = null;
  private frames: Frames = new JsFrames();
  private lastFrame = 0;
  private rvfc = 0;
  private rebuffers = 0;
  private rebufferMs = 0;
  private waitingSince = 0;
  private longTaskMs = 0;
  private lags: number[] = [];
  private heapPeak = 0;
  private caps: EngineCaps | null = null;
  private obs: PerformanceObserver | null = null;
  private lagTimer = 0;
  private cleanup: (() => void)[] = [];

  attach(video: HTMLVideoElement, opts: { mode: string; session?: EngineSession | null; startedAt?: number }) {
    this.detach();
    this.video = video;
    this.mode = opts.mode;
    this.session = opts.session ?? null;
    this.t0 = opts.startedAt ?? performance.now();
    this.startupMs = null;
    this.rebuffers = this.rebufferMs = this.longTaskMs = this.heapPeak = 0;
    this.lags = [];
    this.sampling = false;
    // With MME off and no overlay, only keep references: dropped/total frames are cumulative in the browser and
    // can still be read later. The samplers below cost a little on every frame, so they run only when wanted.
    if (mmeEnabled() || diagEnabled()) this.startSampling();
    overlay.sync();
  }

  private sampling = false;
  /** Start the per-frame and main-thread samplers for the attached video (idempotent). */
  startSampling() {
    const video = this.video;
    if (!video || this.sampling) return;
    this.sampling = true;
    const core = coreNow();
    this.frames = core ? new core.FrameStats() : new JsFrames();
    void getEngineCaps().then((c) => (this.caps = c));

    const onWaiting = () => {
      if (this.startupMs !== null && !video.seeking && !this.waitingSince) {
        this.waitingSince = performance.now();
        this.rebuffers++;
      }
    };
    const onPlaying = () => {
      if (this.waitingSince) this.rebufferMs += performance.now() - this.waitingSince;
      this.waitingSince = 0;
    };
    const onSeeking = () => {
      this.waitingSince = 0; // a seek's wait is not a rebuffer
      this.lastFrame = 0;
    };
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("seeking", onSeeking);
    this.cleanup.push(() => {
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("seeking", onSeeking);
    });

    const rv = video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: (now: number) => void) => number; cancelVideoFrameCallback?: (h: number) => void };
    if (rv.requestVideoFrameCallback) {
      const onFrame = (now: number) => {
        if (this.startupMs === null) this.startupMs = now - this.t0;
        if (this.lastFrame && !video.paused) this.frames.push(now - this.lastFrame);
        this.lastFrame = video.paused ? 0 : now;
        this.rvfc = rv.requestVideoFrameCallback!(onFrame);
      };
      this.rvfc = rv.requestVideoFrameCallback(onFrame);
      this.cleanup.push(() => rv.cancelVideoFrameCallback?.(this.rvfc));
    } else {
      const onPlay = () => this.startupMs ??= performance.now() - this.t0;
      video.addEventListener("playing", onPlay, { once: true });
    }

    if (typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
      this.obs = new PerformanceObserver((l) => {
        for (const e of l.getEntries()) this.longTaskMs += e.duration;
      });
      this.obs.observe({ type: "longtask" });
    }
    let last = performance.now();
    this.lagTimer = window.setInterval(() => {
      const now = performance.now();
      this.lags.push(Math.max(0, now - last - 100));
      if (this.lags.length > 600) this.lags.shift();
      last = now;
      const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
      if (heap) this.heapPeak = Math.max(this.heapPeak, heap);
    }, 100);
  }

  detach() {
    for (const c of this.cleanup.splice(0)) c();
    this.obs?.disconnect();
    this.obs = null;
    window.clearInterval(this.lagTimer);
    this.frames.free?.();
    this.frames = new JsFrames();
    this.video = null;
    this.session = null;
    this.sampling = false;
  }

  get attached() {
    return !!this.video;
  }

  snapshot(): DiagSnapshot {
    const v = this.video;
    const q = v?.getVideoPlaybackQuality?.();
    const total = q?.totalVideoFrames ?? 0;
    const dropped = q?.droppedVideoFrames ?? 0;
    const es = this.session?.stats?.() ?? null;
    const fps = this.frames.fps();
    const expected = es?.video.fps ? 1000 / es.video.fps : fps ? 1000 / fps : 16.7;
    const lag = [...this.lags].sort((a, b) => a - b);
    const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
    const r1 = (x: number) => Math.round(x * 10) / 10;
    return {
      version: MME_VERSION,
      engine: this.session?.engine ?? (!this.video ? "idle" : this.mode === "hls" ? "hls" : "native"),
      mode: this.mode,
      mmeFlag: mmeEnabled(),
      wasm: coreNow()?.version() ?? null,
      at: r1(v?.currentTime ?? 0),
      duration: r1(v?.duration ?? 0),
      resolution: v ? `${v.videoWidth}x${v.videoHeight}` : "",
      startupMs: this.startupMs === null ? null : Math.round(this.startupMs),
      frames: {
        total,
        dropped,
        droppedPct: total ? r1((dropped / total) * 100) : 0,
        fps: r1(fps),
        p50: r1(this.frames.percentile(50)),
        p95: r1(this.frames.percentile(95)),
        p99: r1(this.frames.percentile(99)),
        jank: this.frames.jank(expected),
      },
      rebuffers: this.rebuffers,
      rebufferMs: Math.round(this.rebufferMs + (this.waitingSince ? performance.now() - this.waitingSince : 0)),
      bufferAhead: r1(v ? ahead(v) : 0),
      longTaskMs: Math.round(this.longTaskMs),
      loopLagP95: r1(lag.length ? lag[Math.floor(lag.length * 0.95)] : 0),
      heapMB: heap ? r1(heap / 1048576) : null,
      heapPeakMB: this.heapPeak ? r1(this.heapPeak / 1048576) : null,
      engineStats: es,
      caps: this.caps,
    };
  }
}

export const diagnostics = new Diagnostics();

// --- overlay ------------------------------------------------------------------------------------

const overlay = {
  el: null as HTMLDivElement | null,
  timer: 0,
  sync() {
    if (diagEnabled()) this.show();
    else this.hide();
  },
  show() {
    if (!this.el) {
      const el = document.createElement("div");
      el.setAttribute("data-mme-diag", "");
      el.style.cssText =
        "position:fixed;left:8px;top:8px;z-index:2147483000;max-width:min(420px,calc(100vw - 16px));max-height:calc(100vh - 16px);overflow:auto;" +
        "padding:8px 10px;border-radius:8px;background:rgba(0,0,0,.78);color:#e8e6e1;font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;" +
        "white-space:pre-wrap;pointer-events:auto;-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)";
      el.addEventListener("click", (e) => {
        const a = (e.target as HTMLElement).closest("[data-act]")?.getAttribute("data-act");
        if (a === "toggle") {
          setMme(!mmeEnabled());
          if (mmeEnabled()) void loadCore();
          this.render();
        } else if (a === "copy") void navigator.clipboard?.writeText(JSON.stringify(diagnostics.snapshot(), null, 2));
        else if (a === "close") {
          setDiag(false);
          this.hide();
        }
      });
      document.body.appendChild(el);
      this.el = el;
    }
    diagnostics.startSampling();
    window.clearInterval(this.timer);
    this.timer = window.setInterval(() => this.render(), 500);
    this.render();
  },
  hide() {
    window.clearInterval(this.timer);
    this.el?.remove();
    this.el = null;
  },
  render() {
    if (!this.el) return;
    const s = diagnostics.snapshot();
    const es = s.engineStats;
    const btn = (act: string, label: string) => `<span data-act="${act}" style="cursor:pointer;padding:1px 6px;border-radius:4px;background:rgba(255,255,255,.14);margin-left:4px">${label}</span>`;
    const lines = [
      `<b>MME ${s.version}</b> ${btn("toggle", `engine: ${s.mmeFlag ? "ON" : "off"}`)}${btn("copy", "copy")}${btn("close", "×")}`,
      s.mmeFlag !== (s.engine === "mme") && diagnostics.attached && s.engine !== "hls" && s.engine !== "native" ? `<i style="color:#f5c26b">applies from the next play</i>` : "",
      `${s.engine === "idle" ? "idle" : `playing: ${s.engine}${s.mode ? ` (${s.mode})` : ""}`} · wasm ${s.wasm ?? "not loaded"}`,
      diagnostics.attached ? `${s.resolution} · ${s.at}/${s.duration}s · ahead ${s.bufferAhead}s · start ${s.startupMs ?? "…"}ms` : "no video",
      diagnostics.attached ? `frames ${s.frames.total} · dropped ${s.frames.dropped} (${s.frames.droppedPct}%) · ${s.frames.fps}fps` : "",
      diagnostics.attached ? `pacing p50/95/99 ${s.frames.p50}/${s.frames.p95}/${s.frames.p99}ms · jank ${s.frames.jank}` : "",
      diagnostics.attached ? `rebuffers ${s.rebuffers} (${s.rebufferMs}ms) · long tasks ${s.longTaskMs}ms · lag p95 ${s.loopLagP95}ms` : "",
      s.heapMB !== null ? `JS heap ${s.heapMB}MB${s.heapPeakMB !== null ? ` (peak ${s.heapPeakMB}MB)` : ""}` : "",
    ];
    if (es) {
      if (es.codec) lines.push(`codec ${es.codec.family} p${es.codec.profile} L${es.codec.level.toFixed(1)} ${es.codec.bitDepth}-bit${es.codec.dolbyVision ? " DV" : ""}${es.codec.uhd60 ? " · 4K60-class" : ""}`);
      lines.push(`demux ${es.backend}${es.transcode ? ` · ${es.transcode.from} → H.264 (${es.transcode.decoder} decode)` : ""}${es.subtitleTracks ? ` · ${es.subtitleTracks} embedded subs` : ""}`);
      lines.push(`source ${es.video.width}x${es.video.height} @ ${es.video.fps.toFixed(2)}fps${es.video.hdr ? " HDR" : ""} · probe ${Math.round(es.workerMs)}ms`);
      if (es.decode) lines.push(`decode: hw ${es.decode.hardware} · smooth ${es.decode.smooth ?? "?"} · webcodecs ${es.decode.webcodecs ?? "n/a"}`);
      for (const l of es.lanes) lines.push(`${l.kind.padEnd(5)} ${l.ahead.toFixed(1)}/${l.target.toFixed(0)}s · ${l.rateKBps.toFixed(0)}KB/s · ${l.appendedMB.toFixed(1)}MB · q ${l.queuedKB.toFixed(0)}KB${l.done ? " · done" : l.running ? "" : " · paused"}`);
      lines.push(`recoveries ${es.recoveries} · gaps jumped ${es.gapsSkipped}${es.lastRecovery ? `\nlast: ${es.lastRecovery}` : ""}`);
    }
    if (s.caps) lines.push(`device: ${s.caps.cores} cores${s.caps.memoryGB ? ` · ${s.caps.memoryGB}GB` : ""} · webcodecs ${s.caps.webcodecs ? "yes" : "no"} · webgpu ${s.caps.webgpu ?? "no"} · ${s.caps.managedMse ? "ManagedMSE" : s.caps.mse ? "MSE" : "no MSE"}`);
    this.el.innerHTML = lines.filter(Boolean).join("\n");
  },
};

let installed = false;
/** Alt+Shift+D toggles the overlay; also exposes `window.__mme` for the console and the benchmark. */
export function installDiagnostics() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("keydown", (e) => {
    if (e.altKey && e.shiftKey && e.code === "KeyD") {
      setDiag(!diagEnabled());
      overlay.sync();
    }
  });
  (window as unknown as { __mme: object }).__mme = {
    version: MME_VERSION,
    diagnostics,
    snapshot: () => diagnostics.snapshot(),
    enable: (on = true) => setMme(on),
    enabled: mmeEnabled,
    showDiagnostics: (on = true) => (setDiag(on), overlay.sync()),
  };
  if (diagEnabled()) document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", () => overlay.sync()) : overlay.sync();
}
