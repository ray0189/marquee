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
import { probeDecode, type DecodeCaps } from "./capabilities";
import { loadCore, type MmeCore } from "./core";
import { diagEnabled, MME_VERSION } from "./flags";
import type { LaneKind, ProbeSubtitle, ToMain, ToWorker } from "./protocol";
import type { EngineSession, EngineStats, MmeAudio, TrackInfo } from "./types";
import { returnWorker, takeWorker } from "./workers";

const COPY_OK = new Set(["aac", "mp3", "opus", "flac"]);
const OUT_CPS = { aac: "mp4a.40.2", flac: "flac" } as const;
// Kept behind the playhead: about 15 MB, 5-30 s by bitrate (a flat 30 s of 4K pushed the total over Chrome's ~150 MB
// video cap, and Chrome's own eviction then punched holes just ahead of the playhead).
const BEHIND_BYTES = 15 * 1024 * 1024;
const TICK_MS = 250;
const STALL_MS = 12000;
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
/** Bytes a session may hold ahead per device class (phone, tablet, desktop, TV); same budgets as the Rust planner. */
const LANE_BYTES = [80, 100, 120, 90].map((mb) => mb * 1024 * 1024);

class Lane {
  sb: SourceBuffer | null = null;
  chain: Promise<void> = Promise.resolve();
  gen = 0;
  appended = 0;
  queued = 0; // bytes received from the worker, not yet appended
  until = 0; // absolute film time produced through
  done = false;
  running = true; // last pace state sent to the worker
  lastChunkAt = 0;
  obsBytes = 0;
  obsUntil = 0;
  /** Appended chunks (film time they end at, bytes): exact bytes held ahead of the playhead. */
  chunks: { until: number; bytes: number }[] = [];
  /** Largest fragment seen (a fragment ends only at a key frame: ~14 MB for 4K with 10 s GOPs). */
  maxChunk = 0;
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
  private worker: Worker;
  private planner: InstanceType<MmeCore["BufferPlanner"]>;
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
  private codecInfo: EngineStats["codec"] = null;
  private decode: DecodeCaps | null = null;
  private recoveries = 0;
  private workerBroken = false;
  private probed = false;
  private gapsSkipped = 0;
  private lastRecovery = "";

  get appended() {
    return this.lanes.reduce((n, l) => n + l.appended, 0);
  }

  private constructor(private source: string | Blob, private startAt: number, private core: MmeCore) {
    this.url = URL.createObjectURL(this.mse);
    this.src = typeof source === "string" ? source : this.url;
    this.planner = core.BufferPlanner.for_device(deviceClass());
    this.recovery = new core.Recovery();
    this.worker = takeWorker();
    this.worker.onmessage = (e: MessageEvent<ToMain>) => this.onMessage(e.data);
    // Phones get a smaller in-flight window (memory); desktops a larger one (fewer stalls on fast links).
    this.post({ t: "config", maxInflight: (deviceClass() === 2 ? 8 : 4) * 1024 * 1024, trace: diagEnabled() });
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
    s.forceLibav = opts.backend === "libav";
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
      : ((await this.ask({ t: "open", src: this.source }, "probe").catch((e) => ({ t: "probe", ok: false, reason: String((e as Error)?.message ?? e) }))) as ToMain);
    const videoOk = p.t === "probe" && p.ok && !!p.codec && msTypeOk(`video/mp4; codecs="${p.codec}"`);
    if (!videoOk) {
      const first = p.t === "probe" && !p.ok ? p.reason : p.t === "probe" && p.ok ? `video ${p.codec || "?"} not playable here` : "";
      p = await this.ask(
        {
          t: "open",
          src: this.source,
          backend: "libav",
          aacMse: msTypeOk('audio/mp4; codecs="mp4a.40.2"'),
          flacMse: msTypeOk('audio/mp4; codecs="flac"'),
          copyVideo: msTypeOk('video/mp4; codecs="avc1.640033"') ? ["*"] : [],
        },
        "probe",
      );
      if (p.t !== "probe" || !p.ok) throw new MmeUnsupported(`${first}; FFmpeg: ${p.t === "probe" && !p.ok ? p.reason : "?"}`);
      this.backend = "libav";
      this.transcode = p.transcode ?? null;
      this.subtitleTracks = p.subtitles ?? [];
      this.fonts = (p.fonts ?? []).map((b) => new Uint8Array(b));
    }
    if (p.t !== "probe" || !p.ok) throw new MmeUnsupported("unreadable");
    this.videoCodecString = p.codec;
    this.container = p.container;
    this.duration = p.duration;
    this.info = { width: p.width, height: p.height, fps: p.fps, hdr: p.hdr, workerMs: p.ms };
    if (!p.codec || !msTypeOk(`video/mp4; codecs="${p.codec}"`)) throw new MmeUnsupported(`Video codec ${p.codec || "?"} not playable here`);

    const ci = this.core.parse_codec(p.codec);
    this.codecInfo = ci.valid ? { family: ci.family, profile: ci.profile, level: ci.level, bitDepth: ci.bit_depth, uhd60: ci.uhd60_class(), dolbyVision: ci.dolby_vision } : null;
    ci.free();
    // Hardware decode check runs alongside; it only feeds diagnostics, never blocks the start.
    const bitrate = p.height >= 2000 ? 40e6 : p.height >= 1000 ? 10e6 : 4e6;
    void probeDecode(p.codec, p.width, p.height, p.fps || 24, bitrate).then((d) => (this.decode = d));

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

  // --- worker messages -----------------------------------------------------------------------

  private laneOf(k: LaneKind | null) {
    return this.lanes.find((l) => l.kind === k) ?? null;
  }

  private onMessage(m: ToMain) {
    if (m.t === "reset-done") return;
    if (m.t === "trace") return void console.debug("[mme worker]", m.msg);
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
        });
        break;
      }
      case "chunk": {
        const data = new Uint8Array(m.data);
        const gen = l.gen;
        l.queued += data.byteLength;
        l.until = m.until;
        l.lastChunkAt = performance.now();
        l.chain = l.chain
          .then(async () => {
            if (gen !== l.gen || this.dead) return;
            await this.append(l, gen, data);
            l.chunks.push({ until: m.until, bytes: data.byteLength });
            l.maxChunk = Math.max(l.maxChunk, data.byteLength);
          })
          .finally(() => {
            l.queued -= data.byteLength;
            if (gen === l.gen) this.post({ t: "ack", lane: l.kind, gen, bytes: data.byteLength });
          })
          .catch((e) => this.recover(l, e));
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
        l.chain = l.chain.then(() => {
          if (gen !== l.gen) return;
          l.done = true;
          if (!this.dead && this.lanes.every((x) => x.done) && this.mse.readyState === "open" && !this.lanes.some((x) => x.sb?.updating)) {
            try {
              this.mse.endOfStream();
            } catch {
              /* a seek reopened it */
            }
          }
        });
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
    video.addEventListener("timeupdate", this.onTime);
    video.addEventListener("waiting", this.onTick);
    this.tick = window.setInterval(this.onTick, TICK_MS);
  }

  private onSeeking = () => {
    const v = this.video;
    if (!v || !this.lanes.length) return;
    if (!this.buffered(v.currentTime)) this.seekTo(v.currentTime);
  };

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
          await this.restart(at);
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
    if (Math.abs(v.currentTime - this.lastTrim) < 5) return;
    this.lastTrim = v.currentTime;
    for (const l of this.lanes) {
      const rate = this.planner.rate(l.index);
      const cut = v.currentTime - (rate > 0 ? Math.max(5, Math.min(30, BEHIND_BYTES / rate)) : 30);
      if (cut > 1) l.chain = l.chain.then(() => this.removeRange(l, 0, cut)).catch(() => undefined);
    }
  };

  /** Pacing, gap jumping and the stall watchdog, four times a second. */
  private onTick = () => {
    const v = this.video;
    if (!v || this.dead || !this.lanes.length || this.opening) return;
    const now = performance.now();
    const [vl, al] = [this.laneOf("video"), this.laneOf("audio")];
    for (const l of this.lanes) {
      if (l.done) continue;
      const other = l === vl ? al : vl;
      const rate = this.planner.rate(l.index);
      const queuedSecs = rate > 0 ? l.queued / rate : 0;
      // Memory, not playability: count everything buffered ahead, holes included (a hole at the playhead made this
      // read 0, so the lane kept fetching past the browser's cap).
      // Hard byte cap as well: right after a seek the bitrate estimate can be stale, and the time target alone let 4K
      // overshoot Chrome's ~150 MB video cap (Chrome then evicts data ahead of the playhead, leaving holes).
      const t = v.currentTime;
      l.chunks = l.chunks.filter((c) => c.until > t - 60);
      const bytesAhead = l.chunks.reduce((n, c) => (c.until > t ? n + c.bytes : n), 0) + l.queued;
      // leave room for two of the largest fragments (one being appended, one in flight from the worker)
      const cap = Math.max(16 * 1024 * 1024, LANE_BYTES[deviceClass()] * (l.kind === "video" ? 0.9 : 0.1) - 2 * l.maxChunk);
      const run = bytesAhead < cap && this.planner.should_run(l.index, this.bufferedAheadTotal(l), queuedSecs, l.until, other?.until ?? 0, !!other && !other.done);
      // Every tick: the run flag and how many bytes the worker may still send before it hears from us again.
      l.running = run;
      this.post({ t: "pace", lane: l.kind, gen: l.gen, run, budget: Math.max(0, cap - bytesAhead) });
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

  private async restart(at: number) {
    for (const l of this.lanes) this.stopLane(l);
    for (const l of this.lanes) await l.chain.catch(() => undefined);
    await this.begin(at);
  }

  private stopLane(l: Lane) {
    l.gen = ++genCounter; // anything still in flight from the old run is dropped on arrival
    this.post({ t: "stop", lane: l.kind });
  }

  private async resetBuffer(l: Lane, start: number) {
    const mime = this.mimeFor(l.kind);
    await this.idle(l);
    if (this.mse.readyState === "open") l.sb!.abort();
    await this.removeRange(l, 0, Infinity);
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
    l.chunks = [];
  }

  private async begin(at: number) {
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
      for (const l of this.lanes) await this.resetBuffer(l, start);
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
    l.running = true;
    l.lastChunkAt = performance.now();
    if (l.kind === "video") this.post({ t: "start", lane: "video", gen: l.gen, at: start });
    else {
      const a = this.audios[this.audioIndex];
      this.post({ t: "start", lane: "audio", gen: l.gen, at: start, audioIndex: a.index, copy: a.copy, duration: this.duration });
    }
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
        appendedMB: l.appended / 1048576,
        queuedKB: l.queued / 1024,
        done: l.done,
        running: l.running,
      })),
      recoveries: this.recoveries,
      gapsSkipped: this.gapsSkipped,
      lastRecovery: this.lastRecovery,
      codec: this.codecInfo,
      video: { width: this.info.width, height: this.info.height, fps: this.info.fps, hdr: this.info.hdr },
      decode: this.decode,
      workerMs: this.info.workerMs,
    };
  }

  destroy() {
    if (this.dead) return;
    this.dead = true;
    window.clearInterval(this.tick);
    this.video?.removeEventListener("seeking", this.onSeeking);
    this.video?.removeEventListener("timeupdate", this.onTime);
    this.video?.removeEventListener("waiting", this.onTick);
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
    } catch {
      /* already freed */
    }
    URL.revokeObjectURL(this.url);
  }
}
