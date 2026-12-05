/**
 * MmeSession: the Marquee Media Engine's browser-side playback session. A drop-in replacement for the legacy
 * RemuxSession (lib/remux.ts) with the same surface, so the player and its UI are unchanged.
 *
 * What's different:
 *   - Demux, packet copy, audio decode/encode and muxing run in a Web Worker (pipeline.worker.ts). The main
 *     thread only appends to the MediaSource, so 4K60 playback doesn't fight the UI for the main thread.
 *   - Buffer sizes, lane pacing and A/V skew limits come from the Rust/WASM planner (measured bitrate vs a
 *     per-device memory budget).
 *   - Holes in the buffered timeline are jumped automatically (gap controller).
 *   - Failures go through a recovery policy (retry the failing lane with backoff, restart the session at the same
 *     second, and only then hand over to the player's fallback ladder: legacy remux -> TorBox transcode).
 *   - Hardware decode is probed (MediaCapabilities + WebCodecs) and reported in diagnostics.
 */
import { audioScore } from "./audio";
import { MmeUnsupported } from "./errors";
import { isManagedMse, msConstructor, mseEngineSupported } from "./platform";
import { probeDecode, reportThroughput, type DecodeCaps } from "./capabilities";
import { loadCore, type MmeCore } from "./core";
import { diagEnabled, MME_VERSION } from "./flags";
import type { CacheStats } from "./disk-cache";
import { bufferScale, downmixSettings, getPreferences, hardwareHint } from "./preferences";
import type { LaneKind, ProbeSubtitle, ToMain, ToWorker } from "./protocol";
import type { EngineSession, EngineStats, MmeAudio, TrackInfo } from "./types";
import { returnWorker, takeWorker } from "./workers";

const COPY_OK = new Set(["aac", "mp3", "opus", "flac"]);
const OUT_CPS = { aac: "mp4a.40.2", flac: "flac" } as const;
// Kept behind the playhead: about 15 MB, 5-30 s by bitrate (a flat 30 s of 4K pushed the total over Chrome's ~150 MB
// video cap, and Chrome's own eviction then punched holes just ahead of the playhead).
const BEHIND_BYTES = 15 * 1024 * 1024;
const TICK_MS = 250;
/** Most film held back before resuming after a seek or stall (armGate). */
const GATE_MAX_S = 2;
const STALL_MS = 12000;
/** Seconds of buffer kept before a seek target (see resetBuffer). */
const KEEP_BEHIND_S = 60;
/** A hole this close ahead of the playhead, with data after it, is re-fetched (the browser evicted mid-buffer). */
const HOLE_HORIZON = 30;
const msTypeOk = (t: string) => !!msConstructor()?.isTypeSupported(t);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const deviceClass = (): number => {
  const ua = navigator.userAgent;
  if (/SMART-TV|SmartTV|Tizen|Web0S|webOS|AFT|BRAVIA|CrKey/i.test(ua)) return 3;
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) || (/Android/.test(ua) && !/Mobile/.test(ua))) return 1;
  if (/iPhone|iPod|Android/.test(ua)) return 0;
  return 2;
};

let genCounter = 0;
/**
 * Video reserve kept in memory past the SourceBuffer cap: desktops with memory to spare (unknown memory on a desktop
 * counts as 8 GB, as in the planner). ~320 MB is 45–50 s more of a 4K remux; scaled by the buffering preference.
 */
export const videoReserve = (cls: number, memGb: number, scale: number): number => {
  const mem = memGb > 0 ? memGb : cls === 2 ? 8 : 4;
  if (cls !== 2 || mem < 8) return 0;
  return Math.round(320 * Math.min(Math.max(scale || 1, 0.5), 1.6)) * 1048576;
};
/**
 * Disk read-ahead (OPFS) per device: desktops 2 GB (several minutes of a 4K remux), TVs 1 GB, tablets 512 MB, phones
 * none (battery, and storage the OS reclaims under pressure). Never more than 30% of the space this site may use, and
 * scaled by the buffering preference ("data saver" halves it).
 */
export async function diskBudget(cls: number, scale: number): Promise<number> {
  const base = cls === 2 ? 2048 : cls === 3 ? 1024 : cls === 1 ? 512 : 0;
  if (!base || typeof navigator === "undefined" || !navigator.storage?.estimate) return 0;
  try {
    const e = await navigator.storage.estimate();
    const room = (e.quota ?? 0) - (e.usage ?? 0);
    return Math.max(0, Math.floor(Math.min(base * 1048576 * Math.min(Math.max(scale || 1, 0.5), 1.5), room * 0.3)));
  } catch {
    return 0;
  }
}
const deviceMemory = (): number => (typeof navigator !== "undefined" ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 0 : 0);

class Lane {
  sb: SourceBuffer | null = null;
  chain: Promise<void> = Promise.resolve();
  gen = 0;
  appended = 0;
  queued = 0; // bytes received from the worker, not yet appended (reserve included)
  /** Video fragments held in memory past the SourceBuffer's cap (the reserve), appended as playback makes room. */
  held: { data: Uint8Array; until: number; gen: number }[] = [];
  /** Bytes handed to the append chain and not yet appended. */
  appending = 0;
  /** Runs once the reserve is empty (the end of a run that still had fragments in memory). */
  drained: (() => void) | null = null;
  /** Film seconds that must be ready past the playhead before fragments go to the SourceBuffer (0 = none). */
  gate = 0;
  until = 0; // absolute film time produced through
  done = false;
  /** Times this lane stopped before the end of the file and was resumed (see "done"). */
  earlyEnds = 0;
  running = true; // last pace state sent to the worker
  lastChunkAt = 0;
  obsBytes = 0;
  obsUntil = 0;
  /** Appended chunks (film time they end at, bytes): exact bytes held ahead of the playhead. */
  chunks: { until: number; bytes: number }[] = [];
  /** Largest fragment seen (a fragment ends only at a key frame: ~14 MB for 4K with 10 s GOPs). */
  maxChunk = 0;
  /** Throughput sampling: film time produced while the lane was allowed to run (speed = film s / wall s). */
  speedFrom = 0;
  speedUntil = 0;
  speedWall = 0;
  /** Last time a hole in this lane's buffer was re-fetched. */
  lastHoleFix = 0;
  /** Film time this run started from (its first key frame), once the worker has said. */
  runFrom = -1;
  constructor(readonly kind: LaneKind) {}
  get index() {
    return this.kind === "video" ? 0 : 1;
  }
}

type Waiter = { resolve: (m: ToMain) => void; reject: (e: Error) => void };

export class MmeSession implements EngineSession {
  readonly engine = "mme" as const;
  readonly url: string;
  readonly src: string;
  duration = 0;
  container = "";
  videoCodecString = "";
  allAudio: TrackInfo[] = [];
  audios: MmeAudio[] = [];
  audioIndex = 0;
  onError: (e: unknown) => void = () => undefined;
  onAudioSwitched: () => void = () => undefined;
  /** Which demuxer feeds the lanes: mediabunny (fast path) or FFmpeg (anything else). */
  backend: "mediabunny" | "libav" = "mediabunny";
  /** Set when the video is decoded and re-encoded on the device (codec the browser can't play). */
  transcode: { from: string; decoder: "webcodecs" | "software" } | null = null;
  /** Embedded subtitle tracks (FFmpeg backend). Packets arrive as playback reads the file. */
  subtitleTracks: ProbeSubtitle[] = [];
  /** Fonts attached to the file, for styled (ASS) subtitles. */
  fonts: Uint8Array[] = [];
  /** Every embedded subtitle packet, as it is read (text for ASS/SRT/WebVTT, bytes for PGS/DVD/DVB). */
  onSubtitle: (e: { track: number; start: number; end: number; text?: string; data: Uint8Array }) => void = () => undefined;
  private forceLibav = false;
  private subtitleLog = new Map<number, { start: number; end: number; text?: string; data: Uint8Array }[]>();

  private mse = new (msConstructor()!)();
  /** ManagedMediaSource's streaming hint; null where the browser has none. */
  private osStreaming: boolean | null = null;
  private worker: Worker;
  private planner: InstanceType<MmeCore["BufferPlanner"]>;
  /** Bytes the video SourceBuffer may hold ahead of the playhead; the rest of the planner's video budget is the reserve. */
  private mseVideoCap = 0;
  private reserveBytes = 0;
  private recovery: InstanceType<MmeCore["Recovery"]>;
  private video: HTMLVideoElement | null = null;
  private lanes: Lane[] = [];
  private dead = false;
  private opening = false;
  private pendingSeek: number | null = null;
  private waiters = new Map<string, Waiter>();
  private cps: string[] = [];
  private tick = 0;
  private lastGapJump = 0;
  private healthySince = 0;
  private lastTime = 0;
  private info = { width: 0, height: 0, fps: 0, hdr: false, workerMs: 0 };
  /** Open timeline (ms since open() began): worker probe steps, audio decoder setup, first media per lane. */
  private openPhases: Record<string, number> = {};
  private readonly born = performance.now();
  private codecInfo: EngineStats["codec"] = null;
  private decode: DecodeCaps | null = null;
  private recoveries = 0;
  private workerBroken = false;
  private probed = false;
  private gapsSkipped = 0;
  private lastRecovery = "";
  private budget: ReturnType<MmeCore["MemoryBudget"]["for_device"]>;
  private pausedSince = 0;
  private holesRefilled = 0;
  private audioLayout: { layout: string; channels: number; impl: "wasm" | "js" } | null = null;
  private decodeRate: { fps: number; contentFps: number; height: number } | null = null;
  private governor: InstanceType<MmeCore["DecodeGovernor"]> | null = null;
  private netBps = 0;
  private readCacheBytes = 0;
  /** Disk read-ahead: last report from the worker, and whether it's currently allowed to run. */
  private diskStats: CacheStats | null = null;
  private diskRun = true;
  private prefs = getPreferences();

  get appended() {
    return this.lanes.reduce((n, l) => n + l.appended, 0);
  }

  private constructor(private source: string | Blob, private startAt: number, private core: MmeCore) {
    this.url = URL.createObjectURL(this.mse);
    // ManagedMediaSource (iPhone/iPad): the OS says when it wants data ("startstreaming") and when it has enough
    // ("endstreaming", e.g. on battery or a cellular link). Fetching past that wastes power and gets evicted.
    const mms = this.mse as MediaSource & { streaming?: boolean };
    if (isManagedMse() || "streaming" in mms) {
      this.osStreaming = mms.streaming ?? true;
      this.mse.addEventListener("startstreaming", () => (this.osStreaming = true));
      this.mse.addEventListener("endstreaming", () => (this.osStreaming = false));
    }
    this.src = typeof source === "string" ? source : this.url;
    // Memory budget from the device class, navigator.deviceMemory and the viewer's buffering preference: separate
    // hard byte caps for the video and audio SourceBuffers, the reader cache, and the time window.
    this.budget = core.MemoryBudget.for_device(deviceClass(), deviceMemory(), bufferScale(this.prefs));
    if (this.prefs.bufferSeconds) this.budget.max_ahead = Math.max(this.budget.min_ahead, this.prefs.bufferSeconds);
    // The SourceBuffer cap is ~150 MB in Chrome: 15–20 s of a 4K remux, too little to ride out a slow patch on the
    // network. Desktops keep a reserve in memory on top (video only), so the planner aims for the cap plus the
    // reserve while the browser is only ever given what it accepts.
    this.mseVideoCap = this.budget.video_bytes;
    this.reserveBytes = videoReserve(deviceClass(), deviceMemory(), bufferScale(this.prefs));
    this.budget.video_bytes += this.reserveBytes;
    // Both lanes read the same file and Matroska is read a whole cluster at a time, video and audio together: once
    // the lanes are further apart than the reader's cache holds, every byte is downloaded twice (a 4K remux at
    // ~50 Mbit/s became ~100). A larger cache where memory allows, and the lanes kept within it (onTick).
    if (this.reserveBytes) this.budget.cache_bytes = Math.max(this.budget.cache_bytes, 128 * 1048576);
    this.planner = core.BufferPlanner.from_budget(this.budget);
    this.recovery = new core.Recovery();
    this.worker = takeWorker();
    this.worker.onmessage = (e: MessageEvent<ToMain>) => this.onMessage(e.data);
    // Phones get a smaller in-flight window (memory); desktops a larger one (fewer stalls on fast links).
    this.post({ t: "config", maxInflight: this.budget.inflight_bytes, trace: diagEnabled(), downmix: downmixSettings(this.prefs) });
    this.worker.onerror = (e) => {
      e.preventDefault();
      this.workerBroken = true;
      const err = new Error(`MME worker failed: ${e.message || "script error"}`);
      for (const w of this.waiters.values()) w.reject(err);
      this.waiters.clear();
      if (this.lanes.length) this.fail(err);
    };
  }

  /** Probe the file. Throws MmeUnsupported when this browser can't play the video track without re-encoding. */
  static async open(src: string | Blob, startAt: number, preferredLang: string, opts: { backend?: "auto" | "libav" } = {}): Promise<MmeSession> {
    if (!mseEngineSupported()) throw new MmeUnsupported("No Media Source support");
    const core = await loadCore();
    if (!core) throw new Error("MME core unavailable");
    const abs = typeof src === "string" ? new URL(src, location.href).href : src; // workers resolve relative URLs against the script
    const s = new MmeSession(abs, startAt, core);
    s.forceLibav = opts.backend === "libav" || s.prefs.softwareDecode === "always";
    try {
      await s.probe(preferredLang);
    } catch (e) {
      s.destroy();
      throw e;
    }
    return s;
  }

  private post(m: ToWorker) {
    if (!this.dead || m.t === "dispose") this.worker.postMessage(m);
  }

  private ask(m: ToWorker, reply: string): Promise<ToMain> {
    return new Promise((resolve, reject) => {
      this.waiters.set(reply, { resolve, reject });
      this.post(m);
    });
  }

  /** Embedded subtitle packets received so far for a track (the app can render them when the viewer picks it). */
  subtitlesSoFar(track: number) {
    return this.subtitleLog.get(track) ?? [];
  }

  private async probe(preferredLang: string) {
    // Fast path first (mediabunny: MP4/MOV, Matroska/WebM, Ogg, ...). If it can't read the file, or the browser can't
    // decode its video, FFmpeg takes over: other containers, and video decoded + re-encoded on the device.
    let p: ToMain = this.forceLibav
      ? { t: "probe", ok: false, reason: "FFmpeg backend requested" }
      : ((await this.ask({ t: "open", src: this.source, cacheBytes: this.budget.cache_bytes, diskCacheBytes: await diskBudget(deviceClass(), bufferScale(this.prefs)) }, "probe").catch((e) => ({ t: "probe", ok: false, reason: String((e as Error)?.message ?? e) }))) as ToMain);
    // HDR on an SDR display with hdrToSdr = "always": tone map on the device instead of trusting the browser.
    const hdrDisplay = typeof matchMedia !== "undefined" && matchMedia("(dynamic-range: high)").matches;
    const toneHere = p.t === "probe" && p.ok && p.hdr && !hdrDisplay && this.prefs.hdrToSdr === "always";
    const videoOk = p.t === "probe" && p.ok && !!p.codec && msTypeOk(`video/mp4; codecs="${p.codec}"`) && !toneHere;
    if (!videoOk) {
      const first = p.t === "probe" && !p.ok ? p.reason : p.t === "probe" && p.ok ? `video ${p.codec || "?"} not playable here` : "";
      p = await this.ask(
        {
          t: "open",
          src: this.source,
          backend: "libav",
          aacMse: msTypeOk('audio/mp4; codecs="mp4a.40.2"'),
          flacMse: msTypeOk('audio/mp4; codecs="flac"'),
          copyVideo: msTypeOk('video/mp4; codecs="avc1.640033"') && this.prefs.softwareDecode !== "always" ? ["*"] : [],
          cacheBytes: this.budget.cache_bytes,
          hw: hardwareHint(this.prefs),
          softwareOnly: this.prefs.softwareDecode === "always",
          toneMap: this.prefs.hdrToSdr !== "never",
        },
        "probe",
      );
      if (p.t !== "probe" || !p.ok) throw new MmeUnsupported(`${first}; FFmpeg: ${p.t === "probe" && !p.ok ? p.reason : "?"}`);
      this.backend = "libav";
      this.transcode = p.transcode ?? null;
      if (this.transcode?.decoder === "software" && this.prefs.softwareDecode === "never") throw new MmeUnsupported("software decoding is turned off on this device");
      this.subtitleTracks = p.subtitles ?? [];
      this.fonts = (p.fonts ?? []).map((b) => new Uint8Array(b));
    }
    if (p.t !== "probe" || !p.ok) throw new MmeUnsupported("unreadable");
    this.videoCodecString = p.codec;
    if (p.dovi && this.backend !== "libav") this.chooseDolbyVision(p.dovi);
    this.container = p.container;
    this.duration = p.duration;
    this.info = { width: p.width, height: p.height, fps: p.fps, hdr: p.hdr, workerMs: p.ms };
    for (const [k, v] of Object.entries(p.phases ?? {})) this.openPhases[`probe.${k}`] = v;
    this.openPhases.probed = Math.round(performance.now() - this.born);
    if (!p.codec || !msTypeOk(`video/mp4; codecs="${p.codec}"`)) throw new MmeUnsupported(`Video codec ${p.codec || "?"} not playable here`);

    const ci = this.core.parse_codec(p.codec);
    this.codecInfo = ci.valid ? { family: ci.family, profile: ci.profile, level: ci.level, bitDepth: ci.bit_depth, uhd60: ci.uhd60_class(), dolbyVision: ci.dolby_vision } : null;
    ci.free();
    // Hardware decode check runs alongside; it only feeds diagnostics, never blocks the start.
    const bitrate = p.height >= 2000 ? 40e6 : p.height >= 1000 ? 10e6 : 4e6;
    void probeDecode(p.codec, p.width, p.height, p.fps || 24, bitrate).then((d) => (this.decode = d));
    if (this.transcode) this.governor = new this.core.DecodeGovernor(p.fps || 24, p.height || 1080);

    if (this.backend === "libav") {
      // FFmpeg decodes every audio track; the worker already picked the encoder (AAC, else FLAC).
      const out = p.encoder ?? null;
      for (const [i, a] of p.audio.entries()) {
        const label = a.name || (a.lang && a.lang !== "und" ? a.lang.toUpperCase() : `Track ${i + 1}`);
        this.allAudio.push({ codec: a.codec, lang: a.lang, label, decodable: !!out });
        if (out) this.audios.push({ index: i, label, lang: a.lang, codec: a.codec, copy: false, out, channels: a.channels });
      }
      this.probed = true;
      const best = this.audios.reduce((bi, a, i, all) => (audioScore(a, preferredLang) > audioScore(all[bi], preferredLang) ? i : bi), 0);
      this.audioIndex = this.audios.length ? best : 0;
      return;
    }
    this.cps = p.audio.map((a) => a.cps);
    const copyable = p.audio.map((a) => COPY_OK.has(a.codec) && !!a.cps && msTypeOk(`audio/mp4; codecs="${a.cps}"`));
    let decodable = copyable.slice();
    let encoder: "aac" | "flac" | null = null;
    if (copyable.some((c) => !c)) {
      const r = await this.ask({ t: "prepare", copyable, aacMse: msTypeOk('audio/mp4; codecs="mp4a.40.2"'), flacMse: msTypeOk('audio/mp4; codecs="flac"') }, "prepared");
      this.openPhases.prepared = Math.round(performance.now() - this.born);
      if (r.t === "prepared") {
        decodable = r.decodable;
        encoder = r.encoder;
      }
    }
    for (const [i, a] of p.audio.entries()) {
      const copy = copyable[i];
      const out: MmeAudio["out"] = copy ? null : decodable[i] ? encoder : null;
      const ok = copy || (decodable[i] && !!out);
      const label = a.name || (a.lang && a.lang !== "und" ? a.lang.toUpperCase() : `Track ${i + 1}`);
      this.allAudio.push({ codec: a.codec, lang: a.lang, label, decodable: ok });
      if (ok) this.audios.push({ index: i, label, lang: a.lang, codec: a.codec, copy, out, channels: a.channels });
    }
    this.probed = true;
    const best = this.audios.reduce((bi, a, i, all) => (audioScore(a, preferredLang) > audioScore(all[bi], preferredLang) ? i : bi), 0);
    this.audioIndex = this.audios.length ? best : 0;
  }

  /**
   * Dolby Vision, decided from the file's own configuration record:
   *  - a browser that decodes it (Safari on Apple hardware) gets real Dolby Vision: the record is added to the
   *    sample entry, and profile 5 (no HEVC-compatible base layer) is labelled dvh1;
   *  - elsewhere, profiles 7 and 8 play their HDR10 / SDR / HLG base layer as plain HEVC;
   *  - profile 5 elsewhere can't be shown with correct colours, so the file goes to the server's conversion.
   */
  private chooseDolbyVision(d: { profile: number; level: number; compat: number; bl: boolean; el: boolean }) {
    const pp = String(d.profile).padStart(2, "0");
    const ll = String(Math.max(1, d.level)).padStart(2, "0");
    const native = (d.profile === 5 || d.profile === 8) && msTypeOk(`video/mp4; codecs="dvh1.${pp}.${ll}"`);
    const base = d.bl && [1, 2, 4, 6].includes(d.compat);
    const layer = ["", "HDR10", "SDR", "", "HLG", "", "HDR10"][d.compat] ?? "";
    if (native) {
      this.doviMode = d.profile === 5 ? "dvh1" : "box";
      if (d.profile === 5) this.videoCodecString = `dvh1.${pp}.${ll}`;
      this.dolbyVision = `Dolby Vision profile ${d.profile}${d.compat ? "." + d.compat : ""}, decoded by the browser`;
    } else if (base) {
      this.dolbyVision = `Dolby Vision profile ${d.profile}.${d.compat}: playing its ${layer} layer (no Dolby Vision decoder here)`;
    } else {
      throw new MmeUnsupported(`Dolby Vision profile ${d.profile} has no ${d.profile === 5 ? "HDR10" : "compatible"} layer this browser can show`);
    }
  }

  private doviMode: "box" | "dvh1" | undefined;
  private dolbyVision: string | undefined;

  // --- worker messages -----------------------------------------------------------------------

  private laneOf(k: LaneKind | null) {
    return this.lanes.find((l) => l.kind === k) ?? null;
  }

  private onMessage(m: ToMain) {
    if (m.t === "reset-done") return;
    if (m.t === "audio-layout") return void (this.audioLayout = { layout: m.layout, channels: m.channels, impl: m.impl });
    if (m.t === "net") {
      this.netBps = m.bps;
      this.readCacheBytes = m.cachedBytes;
      this.planner.observe_network(m.bps);
      reportThroughput(m.bps);
      return;
    }
    if (m.t === "decode-rate") return void this.onDecodeRate(m);
    if (m.t === "fps") return void (this.info.fps = m.fps);
    if (m.t === "trace") return void console.debug("[mme worker]", m.msg);
    if (m.t === "cache") return void (this.diskStats = m.stats);
    if (m.t === "sub") {
      const e = { track: m.track, start: m.start, end: m.end, text: m.text, data: new Uint8Array(m.data) };
      const log = this.subtitleLog.get(m.track) ?? [];
      if (!log.some((x) => x.start === e.start)) log.push(e); // seeks re-read the same packets
      if (log.length > 5000) log.shift();
      this.subtitleLog.set(m.track, log);
      return void this.onSubtitle(e);
    }
    if (m.t === "probe" || m.t === "prepared" || m.t === "stopped") {
      const w = this.waiters.get(m.t);
      this.waiters.delete(m.t);
      w?.resolve(m);
      return;
    }
    if (m.t === "error" && m.lane === null) {
      const w = this.waiters.get("probe") ?? this.waiters.get("prepared");
      if (w) {
        this.waiters.clear();
        return w.reject(/unsupported/i.test(m.message) ? new MmeUnsupported(m.message) : new Error(m.message));
      }
    }
    if (this.dead) return;
    const l = this.laneOf(m.lane);
    if (!l || m.gen !== l.gen) return; // a stopped lane's leftovers
    switch (m.t) {
      case "started": {
        const gen = l.gen;
        l.chain = l.chain.then(async () => {
          await this.idle(l);
          if (gen === l.gen && l.sb) l.sb.timestampOffset = m.offset; // before any of this run's data
          if (gen === l.gen) l.runFrom = m.offset;
        });
        break;
      }
      case "chunk": {
        this.openPhases[`first.${m.lane}`] ??= Math.round(performance.now() - this.born);
        const data = new Uint8Array(m.data);
        const gen = l.gen;
        l.queued += data.byteLength;
        l.until = m.until;
        l.lastChunkAt = performance.now();
        if (l.kind === "video") {
          // Through the reserve (and the start gate); acknowledged now so the worker's in-flight window isn't held up.
          l.held.push({ data, until: m.until, gen });
          this.post({ t: "ack", lane: l.kind, gen, bytes: data.byteLength });
          this.pump(l);
        } else this.feed(l, gen, data, m.until, true);
        if (l.until - l.obsUntil >= 2 && l.obsUntil > 0) {
          this.planner.observe(l.index, l.appended + l.queued - l.obsBytes, l.until - l.obsUntil);
          l.obsBytes = l.appended + l.queued;
          l.obsUntil = l.until;
        } else if (l.obsUntil === 0) {
          l.obsUntil = l.until;
          l.obsBytes = l.appended + l.queued;
        }
        break;
      }
      case "done": {
        const gen = l.gen;
        // Reserve fragments first: the end of the run is only reached once everything is in the SourceBuffer.
        const finish = () => (l.chain = l.chain.then(() => {
          if (gen !== l.gen) return;
          // A lane that stops well before the end (the reader gave up, a truncated response) must not end the
          // stream: endOfStream() would shrink the duration to what's buffered, the player would save the title as
          // finished and jump to the next episode. Resume the lane where it stopped instead (bounded).
          if (this.duration > 60 && l.until < this.duration - 10 && (l.earlyEnds ?? 0) < 3) {
            l.earlyEnds = (l.earlyEnds ?? 0) + 1;
            this.recoveries++;
            this.lastRecovery = `${l.kind} lane ended early at ${l.until.toFixed(0)} s of ${this.duration.toFixed(0)} s → resume`;
            this.startLane(l, l.until);
            return;
          }
          l.done = true;
          if (!this.dead && this.lanes.every((x) => x.done) && this.mse.readyState === "open" && !this.lanes.some((x) => x.sb?.updating)) {
            try {
              this.mse.endOfStream();
            } catch {
              /* a seek reopened it */
            }
          }
        }));
        l.gate = 0; // nothing more is coming: release what there is
        if (l.held.length) l.drained = finish;
        else finish();
        this.pump(l);
        break;
      }
      case "error":
        this.recover(l, new Error(m.message));
        break;
    }
  }

  // --- binding, seeking, switching -------------------------------------------------------------

  bind(video: HTMLVideoElement) {
    this.video = video;
    if (isManagedMse()) video.disableRemotePlayback = true; // required by ManagedMediaSource (iOS) unless an AirPlay source is given
    const open = () => void this.begin(this.startAt).catch((e) => this.fail(e));
    if (this.mse.readyState === "open") open();
    else this.mse.addEventListener("sourceopen", open, { once: true });
    video.addEventListener("seeking", this.onSeeking);
    video.addEventListener("playing", this.onPlaying);
    video.addEventListener("timeupdate", this.onTime);
    video.addEventListener("waiting", this.onTick);
    this.tick = window.setInterval(this.onTick, TICK_MS);
  }

  /** Playback has run since the last open or seek: a wait from now on is a stall (armGate), not the start. */
  private resumed = false;
  private onPlaying = () => {
    if (this.video && this.video.readyState >= 3) this.resumed = true;
  };

  private onSeeking = () => {
    const v = this.video;
    if (!v || !this.lanes.length) return;
    this.resumed = false;
    if (this.buffered(v.currentTime)) return;
    // Somewhere not buffered: resume only with a few seconds ready, not on the first fragment (see armGate).
    this.armGate();
    if (this.arriving(v.currentTime)) return;
    this.seekTo(v.currentTime);
  };

  /**
   * The running lanes started at or before `t` and are about to reach it: no restart needed. Typical case: the player
   * sets the resume position right after opening at that same position, which threw away the first seconds already
   * fetched and fetched them again.
   */
  private arriving(t: number) {
    if (this.seeking || this.opening) return false;
    return this.lanes.every((l) => !l.done && l.runFrom >= 0 && t >= l.runFrom - 0.05 && t <= Math.max(l.until, l.runFrom) + 3);
  }

  private wantAt: number | null = null;
  private seeking = false;
  private seekTo(t: number) {
    this.wantAt = t;
    if (this.seeking) return;
    this.seeking = true;
    void (async () => {
      try {
        while (this.wantAt !== null && !this.dead) {
          const at = this.wantAt;
          this.wantAt = null;
          if (this.buffered(at)) continue;
          await this.restart(at, true);
        }
      } catch (e) {
        this.fail(e);
      } finally {
        this.seeking = false;
      }
    })();
  }

  private lastTrim = 0;
  private onTime = () => {
    const v = this.video;
    if (!v || !this.lanes.length) return;
    const now = performance.now();
    if (!v.paused && v.currentTime > this.lastTime) {
      this.healthySince ||= now;
      this.recovery.on_healthy(now, now - this.healthySince);
    }
    this.lastTime = v.currentTime;
    if (this.opening || this.seeking || Math.abs(v.currentTime - this.lastTrim) < 5) return;
    this.lastTrim = v.currentTime;
    for (const l of this.lanes) {
      const rate = this.planner.rate(l.index);
      const cut = v.currentTime - (rate > 0 ? Math.max(5, Math.min(30, BEHIND_BYTES / rate)) : 30);
      if (cut > 1) l.chain = l.chain.then(() => this.removeRange(l, 0, cut)).catch(() => undefined);
    }
  };

  /** Pacing, hole refills, gap jumping and the stall watchdog, four times a second. */
  private onTick = () => {
    const v = this.video;
    if (!v || this.dead || !this.lanes.length || this.opening) return;
    const now = performance.now();
    if (v.paused) this.pausedSince ||= now;
    else this.pausedSince = 0;
    const pausedSecs = this.pausedSince ? (now - this.pausedSince) / 1000 : 0;
    const [vl, al] = [this.laneOf("video"), this.laneOf("audio")];
    const t = v.currentTime;
    // Disk read-ahead: not for a film left paused over ten minutes, nor when the OS asked us to stop streaming.
    const diskRun = pausedSecs <= 600 && this.osStreaming !== false;
    if (diskRun !== this.diskRun) {
      this.diskRun = diskRun;
      this.post({ t: "prefetch", run: diskRun });
    }
    // Ran dry while playing: refill a few seconds before resuming instead of stuttering on every fragment.
    const vlane = this.laneOf("video");
    if (vlane && this.resumed && !vlane.gate && !v.paused && !v.seeking && !v.ended && v.readyState < 3 && !this.buffered(t + 0.3)) {
      this.resumed = false;
      this.armGate();
    }
    for (const l of this.lanes) if (l.held.length) this.pump(l);
    // Every lane done but the stream not ended: the last lane finished while the other buffer was busy (a trim behind
    // the playhead). Without endOfStream() playback stops a frame short of the end and "ended" never fires.
    if (this.lanes.every((l) => l.done) && this.mse.readyState === "open" && !this.lanes.some((l) => l.sb?.updating) && !v.seeking) {
      try {
        this.mse.endOfStream();
      } catch {
        /* reopened by a seek */
      }
    }
    // How far the lanes may drift apart (the audio lane twice this): within the reader's cache at the video bitrate.
    const vrate = this.planner.rate(0);
    if (vrate > 0) this.planner.set_max_skew(Math.min(30, (this.budget.cache_bytes * 0.35) / vrate));
    for (const l of this.lanes) {
      if (l.done) continue;
      const other = l === vl ? al : vl;
      const rate = this.planner.rate(l.index);
      const queuedSecs = rate > 0 ? l.queued / rate : 0;
      // Memory, not playability: count everything buffered ahead, holes included (a hole at the playhead made this
      // read 0, so the lane kept fetching past the browser's cap). Exact bytes, from what was appended.
      l.chunks = l.chunks.filter((c) => c.until > t - 60);
      const bytesAhead = l.chunks.reduce((n, c) => (c.until > t ? n + c.bytes : n), 0) + l.queued;
      // Hard byte cap per lane (separate video/audio budgets, room for two fragments) as well as the time target:
      // right after a seek the bitrate estimate can be stale, and the time target alone let 4K overshoot Chrome's
      // ~150 MB video cap (Chrome then evicts data ahead of the playhead, leaving holes).
      const budget = this.planner.byte_budget(l.index, bytesAhead, l.maxChunk);
      // The OS asked us to stop fetching (ManagedMediaSource): only keep a few seconds ahead so playback can't starve.
      const osHold = this.osStreaming === false && this.bufferedAheadTotal(l) > 6;
      const run = !osHold && budget > 0 && this.planner.pace(l.index, this.bufferedAheadTotal(l), queuedSecs, l.until, other?.until ?? 0, !!other && !other.done, pausedSecs);
      // Throughput: film seconds produced per wall second while the lane was allowed to run.
      if (l.running && run) {
        l.speedWall += TICK_MS / 1000;
        if (l.speedWall >= 3) {
          this.planner.observe_speed(l.index, l.until - l.speedFrom, l.speedWall);
          l.speedFrom = l.until;
          l.speedWall = 0;
        }
      } else {
        l.speedFrom = l.until;
        l.speedWall = 0;
      }
      // Every tick: the run flag and how many bytes the worker may still send before it hears from us again.
      l.running = run;
      this.post({ t: "pace", lane: l.kind, gen: l.gen, run, budget });
    }
    // A hole ahead of the playhead with data after it: the browser evicted from the middle of the buffer (or an
    // append was lost). Re-fetch from the hole now, while there is still time, instead of stalling into it.
    if (!v.seeking) {
      for (const l of this.lanes) {
        if (now - l.lastHoleFix < 10000) continue;
        const r = this.ranges(l);
        if (!r || r.starts.length < 2) continue;
        const hole = this.core.hole_ahead(t, r.starts, r.ends, HOLE_HORIZON, 1.0);
        if (Number.isNaN(hole) || l.until <= hole) continue;
        l.lastHoleFix = now;
        this.holesRefilled++;
        console.info("[mme] refilling a hole in the", l.kind, "buffer at", hole.toFixed(2));
        const run = this.backend === "libav" ? this.restart(hole) : this.restartLaneFrom(l, hole);
        void run.catch((e) => this.fail(e));
        return;
      }
    }
    if (v.seeking || v.paused || v.readyState >= 3) return;
    // Waiting with data just past a hole: jump it.
    if (now - this.lastGapJump > 1000) {
      const b = v.buffered;
      const starts = new Float64Array(b.length);
      const ends = new Float64Array(b.length);
      for (let i = 0; i < b.length; i++) {
        starts[i] = b.start(i);
        ends[i] = b.end(i);
      }
      const j = this.core.gap_jump(v.currentTime, starts, ends, 2.0);
      if (!Number.isNaN(j)) {
        this.lastGapJump = now;
        this.gapsSkipped++;
        console.info("[mme] jumping a", (j - v.currentTime).toFixed(2), "s hole at", v.currentTime.toFixed(2));
        v.currentTime = j;
        return;
      }
    }
    // Starved: a lane that should be producing has sent nothing for a while.
    this.healthySince = 0;
    const starving = this.lanes.find((l) => !l.done && l.running && l.lastChunkAt && now - l.lastChunkAt > STALL_MS && this.laneAhead(l) < 1);
    if (starving) {
      starving.lastChunkAt = now; // one recovery per stall window
      this.recover(starving, new Error("stall: no data from the pipeline"));
    }
  };

  private buffered(t: number): boolean {
    const b = this.video?.buffered;
    if (!b) return false;
    for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.05 && t <= b.end(i) - 0.5) return true;
    return false;
  }
  private ranges(l: Lane): { starts: Float64Array; ends: Float64Array } | null {
    let b: TimeRanges | undefined;
    try {
      b = l.sb?.buffered;
    } catch {
      return null;
    }
    if (!b) return null;
    const starts = new Float64Array(b.length);
    const ends = new Float64Array(b.length);
    for (let i = 0; i < b.length; i++) {
      starts[i] = b.start(i);
      ends[i] = b.end(i);
    }
    return { starts, ends };
  }

  /** Restart one lane at `at` without clearing what it has buffered before `at` (hole refill). */
  private async restartLaneFrom(l: Lane, at: number) {
    this.stopLane(l);
    await l.chain.catch(() => undefined);
    await this.idle(l);
    // drop what is buffered from the hole on (it will be fetched again, contiguously), keep what's before it
    await this.removeRange(l, at, Infinity);
    l.done = false;
    l.until = at;
    l.obsUntil = 0;
    l.chunks = l.chunks.filter((c) => c.until <= at);
    this.planner.on_seek();
    this.startLane(l, at);
  }

  /** Hand a fragment to the SourceBuffer (in order, after anything already on its way). */
  private feed(l: Lane, gen: number, data: Uint8Array, until: number, ack: boolean) {
    l.appending += data.byteLength;
    l.chain = l.chain
      .then(async () => {
        if (gen !== l.gen || this.dead) return;
        await this.append(l, gen, data);
        l.chunks.push({ until, bytes: data.byteLength });
        l.maxChunk = Math.max(l.maxChunk, data.byteLength);
      })
      .finally(() => {
        l.queued -= data.byteLength;
        l.appending -= data.byteLength;
        if (ack && gen === l.gen) this.post({ t: "ack", lane: l.kind, gen, bytes: data.byteLength });
        if (l.held.length) this.pump(l);
      })
      .catch((e) => this.recover(l, e));
  }

  /** Move reserve fragments to the SourceBuffer while it has room ahead of the playhead. */
  private pump(l: Lane) {
    const t = this.video?.currentTime ?? 0;
    let ahead = l.chunks.reduce((n, c) => (c.until > t ? n + c.bytes : n), 0) + l.appending;
    const cap = this.mseVideoCap * this.planner.squeeze(l.index);
    if (l.gate > 0) {
      const fresh = l.held.filter((h) => h.gen === l.gen);
      const until = Math.max(fresh.length ? fresh[fresh.length - 1].until : 0, l.chunks.length ? l.chunks[l.chunks.length - 1].until : 0);
      const bytes = fresh.reduce((n, h) => n + h.data.byteLength, 0);
      if (until - t < l.gate && bytes + ahead < cap) return;
      l.gate = 0;
    }
    while (l.held.length) {
      const h = l.held[0];
      if (h.gen !== l.gen) {
        l.held.shift();
        l.queued -= h.data.byteLength;
        continue;
      }
      // Always something on its way when the buffer is nearly empty, whatever the fragment size.
      if (ahead > 0 && ahead + h.data.byteLength > cap) break;
      l.held.shift();
      ahead += h.data.byteLength;
      this.feed(l, h.gen, h.data, h.until, false);
    }
    if (!l.held.length && l.drained) {
      const f = l.drained;
      l.drained = null;
      f();
    }
  }

  /**
   * After a seek to somewhere not buffered, or a stall, the browser resumes on the first fragment: on a link only a
   * little faster than the film (a 4K remux), playback then ran on a few hundred milliseconds and stalled again and
   * again, the sound cutting in and out. Hold the video until enough is ready to ride out the next dip: ½ s on a fast
   * link, up to 2 s when the film only just arrives faster than it plays (from the measured lane speed).
   */
  private armGate() {
    const l = this.laneOf("video");
    if (!l || l.done) return;
    const s = this.planner.speed(l.index);
    l.gate = !(s > 0) ? 2 : s <= 1.05 ? GATE_MAX_S : Math.min(GATE_MAX_S, Math.max(0.5, 0.6 / (s - 1)));
  }

  /** Seconds buffered anywhere after the playhead on this lane (holes don't stop the count). */
  private bufferedAheadTotal(l: Lane): number {
    const v = this.video;
    let b: TimeRanges | undefined;
    try {
      b = l.sb?.buffered;
    } catch {
      return 0;
    }
    if (!v || !b) return 0;
    let total = 0;
    for (let i = 0; i < b.length; i++) if (b.end(i) > v.currentTime) total += b.end(i) - Math.max(b.start(i), v.currentTime);
    return total;
  }

  private laneAhead(l: Lane): number {
    const v = this.video;
    let b: TimeRanges | undefined;
    try {
      b = l.sb?.buffered; // throws once the SourceBuffer is gone (media error, MediaSource closed)
    } catch {
      return 0;
    }
    if (!v || !b) return 0;
    for (let i = 0; i < b.length; i++) if (v.currentTime >= b.start(i) - 0.05 && v.currentTime <= b.end(i)) return b.end(i) - v.currentTime;
    return 0;
  }

  async switchAudio(i: number) {
    if (i === this.audioIndex || !this.audios[i]) return;
    this.audioIndex = i;
    const at = this.video?.currentTime ?? 0;
    const al = this.laneOf("audio");
    // One FFmpeg pass feeds both lanes, so with that backend both restart (still at the same second).
    if (al && this.backend !== "libav") await this.restartLane(al, at); // the picture keeps playing; only the sound restarts
    else await this.restart(at);
    this.onAudioSwitched();
  }

  private mimeFor(kind: LaneKind): string {
    if (kind === "video") return `video/mp4; codecs="${this.videoCodecString}"`;
    const a = this.audios[this.audioIndex];
    return `audio/mp4; codecs="${a.copy ? this.cps[a.index] || "mp4a.40.2" : OUT_CPS[a.out!]}"`;
  }

  /** `keepBehind` (seeks): keep what's buffered in the minute before `at`, so stepping back after a jump is instant. */
  private async restart(at: number, keepBehind = false) {
    this.planner.on_seek();
    for (const l of this.lanes) this.stopLane(l);
    for (const l of this.lanes) await l.chain.catch(() => undefined);
    await this.begin(at, keepBehind && this.backend !== "libav");
  }

  private stopLane(l: Lane) {
    l.gen = ++genCounter; // anything still in flight from the old run is dropped on arrival
    this.post({ t: "stop", lane: l.kind });
  }

  private async resetBuffer(l: Lane, start: number, keepBehind = false) {
    const mime = this.mimeFor(l.kind);
    await this.idle(l);
    if (this.mse.readyState === "open") l.sb!.abort();
    // From `start` on is fetched again; the minute before it can stay (seeking back into it needs no download).
    // Nothing further back, and nothing ahead: data ahead would count against the lane's byte budget.
    const keepFrom = keepBehind ? Math.max(0, start - KEEP_BEHIND_S) : Infinity;
    if (keepFrom < start) {
      await this.removeRange(l, start, Infinity);
      if (keepFrom > 0) await this.removeRange(l, 0, keepFrom);
    } else await this.removeRange(l, 0, Infinity);
    // A buffer trim queued by timeupdate can start in the same turn as our "updateend": wait until it's really idle
    // (checked and acted on without yielding), or changeType throws InvalidStateError.
    while (l.sb!.updating) await this.idle(l);
    if (typeof l.sb!.changeType === "function") l.sb!.changeType(mime);
    else {
      this.mse.removeSourceBuffer(l.sb!);
      l.sb = this.mse.addSourceBuffer(mime);
      l.sb.mode = "segments";
    }
    l.sb!.timestampOffset = start;
    l.done = false;
    l.until = start;
    l.obsUntil = 0;
    l.chunks = keepFrom < start ? l.chunks.filter((c) => c.until > keepFrom && c.until <= start) : [];
    l.speedFrom = start;
    l.speedWall = 0;
  }

  private async begin(at: number, keepBehind = false) {
    if (this.dead || this.opening) return;
    this.opening = true;
    try {
      const start = Math.max(0, Math.min(at, Math.max(0, this.duration - 1)));
      if (!this.lanes.length) {
        // All SourceBuffers must exist before any data is appended, so the layout is fixed for the session.
        this.lanes = this.audios.length ? [new Lane("video"), new Lane("audio")] : [new Lane("video")];
        for (const l of this.lanes) {
          l.sb = this.mse.addSourceBuffer(this.mimeFor(l.kind));
          l.sb.mode = "segments";
        }
        this.mse.duration = this.duration;
      }
      for (const l of this.lanes) await this.resetBuffer(l, start, keepBehind);
      this.pendingSeek = start > 0.5 ? start : null;
      this.lastTrim = 0;
      for (const l of this.lanes) this.startLane(l, start);
    } finally {
      this.opening = false;
    }
  }

  private async restartLane(l: Lane, at: number) {
    this.stopLane(l);
    await l.chain.catch(() => undefined);
    const start = Math.max(0, Math.min(at, Math.max(0, this.duration - 1)));
    await this.resetBuffer(l, start);
    this.startLane(l, start);
  }

  private startLane(l: Lane, start: number) {
    l.gen = ++genCounter;
    for (const h of l.held) l.queued -= h.data.byteLength; // the reserve belongs to the old run
    l.held = [];
    l.drained = null;
    l.runFrom = -1;
    l.running = true;
    l.lastChunkAt = performance.now();
    if (l.kind === "video") this.post({ t: "start", lane: "video", gen: l.gen, at: start, dovi: this.doviMode });
    else {
      const a = this.audios[this.audioIndex];
      this.post({ t: "start", lane: "audio", gen: l.gen, at: start, audioIndex: a.index, copy: a.copy, duration: this.duration });
    }
  }

  /** Software decode can't keep up (FFmpeg path): step the governor down and restart at the same second. */
  private onDecodeRate(m: { fps: number; contentFps: number; height: number }) {
    this.decodeRate = { fps: m.fps, contentFps: m.contentFps, height: m.height };
    const g = this.governor;
    const vl = this.laneOf("video");
    if (!g || !vl || !this.video || this.video.paused) return;
    if (g.observe(performance.now() / 1000, m.fps, this.laneAhead(vl)) !== 1) return;
    const skip = g.skip_loop_filter();
    const h = g.height();
    console.info(`[mme] software decode at ${m.fps.toFixed(1)} fps < ${m.contentFps.toFixed(1)}: level ${g.level()} (deblocking ${skip}, ${h}p)`);
    this.post({ t: "tune", skipLoopFilter: skip, height: h < (this.info.height || h) ? h : 0 });
    void this.restart(this.video.currentTime).catch((e) => this.fail(e));
  }

  // --- recovery --------------------------------------------------------------------------------

  private recover(l: Lane, e: unknown) {
    if (this.dead) return;
    const msg = String((e as Error)?.message ?? e);
    if (/cancel/i.test(msg)) return;
    if (/^unsupported/i.test(msg)) return this.fail(e); // the file itself: retrying won't help
    const kind = this.core.Recovery.classify(msg);
    const d = this.recovery.on_error(kind, performance.now());
    const action = d.action;
    const delay = d.delay_ms;
    d.free();
    this.recoveries++;
    this.lastRecovery = `${["network", "decode", "quota", "append", "stall", "other"][kind]} → ${["retry lane", "restart", "fallback"][action]} (${msg.slice(0, 60)})`;
    console.warn("[mme] recovery:", this.lastRecovery);
    if (action === 2) return this.fail(e);
    const at = () => this.video?.currentTime ?? this.startAt;
    void sleep(delay).then(() => {
      if (this.dead) return;
      const run = action === 0 ? this.restartLane(l, at()) : this.restart(at());
      return run.catch((e2) => this.fail(e2));
    });
  }

  // --- SourceBuffer plumbing -------------------------------------------------------------------

  private idle(l: Lane): Promise<void> {
    const sb = l.sb;
    if (!sb || !sb.updating) return Promise.resolve();
    return new Promise((r) => sb.addEventListener("updateend", () => r(), { once: true }));
  }

  private async append(l: Lane, gen: number, data: Uint8Array, retry = true): Promise<void> {
    const sb = l.sb!;
    await this.idle(l);
    try {
      await new Promise<void>((res, rej) => {
        const ok = () => (sb.removeEventListener("error", bad), res());
        const bad = () => (sb.removeEventListener("updateend", ok), rej(new Error("SourceBuffer error")));
        sb.addEventListener("updateend", ok, { once: true });
        sb.addEventListener("error", bad, { once: true });
        sb.appendBuffer(data as BufferSource);
      });
      l.appended += data.byteLength;
    } catch (e) {
      if (retry && (e as DOMException)?.name === "QuotaExceededError") {
        // The browser's memory cap: aim lower from now on, free what's behind, wait for playback to make room.
        // Gives up as soon as the lane is restarted or stopped: a recovery must never wait behind this.
        this.planner.on_quota(l.index);
        // Only time spent playing counts: while paused nothing can free space, and pausing must not end playback.
        for (let waited = 0; waited < 60 && !this.dead && gen === l.gen; ) {
          const t = this.video?.currentTime ?? 0;
          if (t > 5) await this.removeRange(l, 0, t - 5);
          try {
            return await this.append(l, gen, data, false);
          } catch (e2) {
            if ((e2 as DOMException)?.name !== "QuotaExceededError") throw e2;
            await sleep(1000);
            if (this.video && !this.video.paused) waited++;
          }
        }
        if (gen !== l.gen || this.dead) return;
      }
      throw e;
    }
    const v = this.video;
    if (v && this.pendingSeek !== null && v.buffered.length && this.pendingSeek >= v.buffered.start(0) - 0.1) {
      const t = this.pendingSeek;
      this.pendingSeek = null;
      if (Math.abs(v.currentTime - t) > 0.3) v.currentTime = t;
    }
  }

  private async removeRange(l: Lane, from: number, to: number) {
    const sb = l.sb;
    if (!sb || this.mse.readyState === "closed") return;
    await this.idle(l);
    await new Promise<void>((res) => {
      sb.addEventListener("updateend", () => res(), { once: true });
      try {
        sb.remove(from, to);
      } catch {
        res();
      }
    });
  }

  private fail(e: unknown) {
    if (this.dead) return;
    console.error("[mme] engine error", e);
    this.onError(e);
  }

  /** Testing: make a lane fail as if `message` had been thrown there (exercises automatic recovery). */
  injectFault(lane: LaneKind, message = "TypeError: Failed to fetch (injected)") {
    this.post({ t: "fault", lane, message });
  }

  stats(): EngineStats {
    const MB = 1048576;
    const t = this.video?.currentTime ?? 0;
    const headroom = this.planner.headroom();
    return {
      engine: "mme",
      version: MME_VERSION,
      backend: this.backend,
      transcode: this.transcode,
      subtitleTracks: this.subtitleTracks.length,
      lanes: this.lanes.map((l) => ({
        kind: l.kind,
        ahead: this.laneAhead(l),
        target: this.planner.ahead_target(l.index),
        rateKBps: this.planner.rate(l.index) / 1024,
        appendedMB: l.appended / MB,
        queuedKB: l.queued / 1024,
        done: l.done,
        running: l.running,
        speed: this.planner.speed(l.index),
        bytesAheadMB: (l.chunks.reduce((n, c) => (c.until > t ? n + c.bytes : n), 0) + l.queued) / MB,
        reserveMB: l.held.reduce((n, h) => n + h.data.byteLength, 0) / MB,
        capMB: this.planner.cap(l.index) / MB,
      })),
      recoveries: this.recoveries,
      gapsSkipped: this.gapsSkipped,
      lastRecovery: this.lastRecovery,
      codec: this.codecInfo,
      video: { width: this.info.width, height: this.info.height, fps: this.info.fps, hdr: this.info.hdr },
      decode: this.decode,
      workerMs: this.info.workerMs,
      budget: { videoMB: this.mseVideoCap / MB, reserveMB: this.reserveBytes / MB, audioMB: this.budget.audio_bytes / MB, readCacheMB: this.budget.cache_bytes / MB, minAhead: this.budget.min_ahead, maxAhead: this.budget.max_ahead },
      disk: this.diskStats
        ? { capacityMB: this.diskStats.capacity / MB, storedMB: this.diskStats.stored / MB, aheadMB: this.diskStats.ahead / MB, downloadedMB: this.diskStats.netBytes / MB, fromDiskMB: this.diskStats.diskBytes / MB, active: this.diskStats.active }
        : null,
      network: { measuredMbps: this.netBps ? this.netBps / 1e6 : null, headroom: headroom || null, readCachedMB: this.readCacheBytes / MB },
      audioMix: this.audioLayout,
      openPhases: this.openPhases,
      dolbyVision: this.dolbyVision,
      decodeRate: this.decodeRate ? { ...this.decodeRate, level: this.governor?.level() ?? 0 } : null,
      holesRefilled: this.holesRefilled,
      paused: !!this.video?.paused,
    };
  }

  destroy() {
    if (this.dead) return;
    this.dead = true;
    window.clearInterval(this.tick);
    this.video?.removeEventListener("seeking", this.onSeeking);
    this.video?.removeEventListener("timeupdate", this.onTime);
    this.video?.removeEventListener("waiting", this.onTick);
    this.video?.removeEventListener("playing", this.onPlaying);
    for (const l of this.lanes) l.gen = ++genCounter;
    for (const w of this.waiters.values()) w.reject(new Error("closed"));
    this.waiters.clear();
    // Reuse the worker unless it broke or is still in the middle of opening this file.
    if (this.probed && !this.workerBroken) returnWorker(this.worker);
    else {
      this.post({ t: "dispose" });
      setTimeout(() => this.worker.terminate(), 2000);
    }
    try {
      this.planner.free();
      this.recovery.free();
      this.budget.free();
      this.governor?.free();
    } catch {
      /* already freed */
    }
    URL.revokeObjectURL(this.url);
  }
}
