/// <reference lib="webworker" />
/**
 * MME pipeline worker: all demuxing, packet copying, audio decoding (WebCodecs + WASM decoders) and fragmented-MP4
 * muxing happens here, off the main thread, so the UI and the <video> never compete with media processing.
 * The main thread only owns the MediaSource (iOS has no MediaSource in workers) and appends what we send.
 *
 * Flow control: each lane runs only while the main thread says so (`pace`), based on the Rust planner's targets.
 */
import type { Conversion, EncodedPacket, EncodedPacketSink, EncodedVideoPacketSource, Input, InputAudioTrack, InputVideoTrack, Output } from "mediabunny";
import { frameRate } from "./fps";
import { SyncFlagFixer } from "./fmp4-flags";
import { addDoviBox, findDovi, type DoviConfig } from "./dovi";
import type { ToMain, ToWorker, LaneKind } from "./protocol";
import type { LibavBackend } from "./libav-backend";
import { loadCore } from "./core";
import { stereoProcess } from "./downmix";
import { countBody, openDiskCache, type ReadAheadCache } from "./disk-cache";

declare const self: DedicatedWorkerGlobalScope;

let mb: typeof import("mediabunny");
let input: Input | null = null;
let video: InputVideoTrack | null = null;
let tracks: InputAudioTrack[] = [];
let audioCodecs: string[] = [];
let encoder: "aac" | "flac" | null = null;

/** Bytes sent to the main thread but not yet appended, per lane. Production stops above this, so a fast network
 *  can't pile up hundreds of MB in the main thread's queue between pacing ticks. */
let maxInflight = 8 * 1024 * 1024;
/** How converted multichannel audio is mixed to stereo (preferences: limiter / normalise, LFE gain). */
let downmix: { protect: "limiter" | "normalize" | "none"; lfe: number } = { protect: "limiter", lfe: 0 };

interface LaneRun {
  gen: number;
  run: boolean;
  inflight: number;
  /** Bytes allowed by the last pace message, and sent since. */
  budget: number;
  sent: number;
  wake: (() => void) | null;
  stop: (() => Promise<void>) | null;
}
const lanes: Record<LaneKind, LaneRun> = {
  video: { gen: 0, run: true, inflight: 0, budget: Infinity, sent: 0, wake: null, stop: null },
  audio: { gen: 0, run: true, inflight: 0, budget: Infinity, sent: 0, wake: null, stop: null },
};

/** Injected failures (diagnostics / tests only): thrown inside the lane's loop like a real error. */
const faults: Partial<Record<LaneKind, string>> = {};
const checkFault = (k: LaneKind) => {
  const f = faults[k];
  if (f) {
    delete faults[k];
    throw new Error(f);
  }
};

const post = (m: ToMain, transfer: Transferable[] = []) => self.postMessage(m, transfer);
const alive = (k: LaneKind, gen: number) => lanes[k].gen === gen;
let tracing = false; // only with the diagnostics overlay on: keeps the console quiet in normal use
const trace = (msg: string) => tracing && post({ t: "trace", msg });

/** Wait until the main thread lets this lane run (or the lane is replaced). */
function gate(k: LaneKind, gen: number): Promise<void> | void {
  const l = lanes[k];
  if ((l.run && l.inflight < maxInflight && l.sent < l.budget) || l.gen !== gen) return;
  return new Promise((r) => {
    l.wake = r;
  });
}

function send(k: LaneKind, gen: number, data: Uint8Array, until: number) {
  if (!alive(k, gen)) return;
  const copy = data.slice(); // the muxer may reuse its buffer
  lanes[k].inflight += copy.byteLength;
  lanes[k].sent += copy.byteLength;
  post({ t: "chunk", lane: k, gen, data: copy.buffer, until }, [copy.buffer]);
}

const errMsg = (e: unknown) => String((e as Error)?.message ?? e);

/** Range requests made by the main demuxer (count, bytes received): open-time diagnostics. */
const net = { requests: 0, bytes: 0, size: -1 };
/** Network fetch that counts requests and the bytes actually received (not the Content-Length of an open range). */
const countingFetch: typeof fetch = async (input, init) => {
  net.requests++;
  const res = await fetch(input, init);
  if (net.size < 0 && res.status === 206) net.size = Number(/\/(\d+)\s*$/.exec(res.headers.get("content-range") ?? "")?.[1] ?? -1);
  return countBody(res, (n) => (net.bytes += n));
};

/** Read-ahead on the local disk under the demuxer (see disk-cache.ts); null where unavailable or turned off. */
let disk: ReadAheadCache | null = null;
let diskTimer = 0;
let diskRun = true;
let openGen = 0; // a disk cache that opens after its file was closed (or replaced) is thrown away

async function open(src: string | Blob, cacheBytes = 64 * 1024 * 1024, diskBytes = 0) {
  const tImport = performance.now();
  mb = await import("mediabunny");
  const t0 = performance.now();
  const phases: Record<string, number> = { import: Math.round(t0 - tImport) };
  const mark = (k: string, from: number) => (phases[k] = Math.round(performance.now() - from));
  net.requests = 0;
  net.bytes = 0;
  net.size = -1;
  dovi = null;
  // The disk cache opens alongside the probe (OPFS takes a few ms): reads go straight to the network until it's ready.
  const gen = ++openGen;
  if (typeof src === "string" && diskBytes > 0)
    void openDiskCache(src, diskBytes, countingFetch).then((c) => {
      if (!c) return;
      if (gen !== openGen) return c.close(); // the file was closed meanwhile
      disk = c;
      if (net.size > 0) c.size = net.size;
      c.setActive(diskRun);
      diskTimer = self.setInterval(() => disk && post({ t: "cache", stats: disk.report() }), 2000);
    });
  // The Dolby Vision record isn't exposed by the demuxer: read it from the file's first 256 KB, alongside the probe.
  const head = (typeof src === "string" ? countingFetch(src, { headers: { Range: "bytes=0-262143" } }).then((r) => (r.status === 206 ? r.arrayBuffer() : (void r.body?.cancel(), null))) : src.slice(0, 262144).arrayBuffer()).catch(() => null);
  input = new mb.Input({
    source:
      typeof src === "string"
        ? new mb.UrlSource(src, { parallelism: 6, maxCacheSize: cacheBytes, fetchFn: (i, init) => (disk ? disk.fetch(i, init) : countingFetch(i, init)), getRetryDelay: (n) => (n < 4 ? 0.6 * (n + 1) : null) })
        : new mb.BlobSource(src),
    formats: mb.ALL_FORMATS,
  });
  video = await input.getPrimaryVideoTrack();
  mark("tracks", t0);
  if (!video) return post({ t: "probe", ok: false, reason: "No video track" });
  const [codec, container, duration, width, height, hdr] = await Promise.all([
    // The muxer always writes an 'hvc1' (parameter sets in the config) / 'avc1' sample entry, so say so: Safari's
    // MediaSource rejects "hev1." (as Matroska HEVC is labelled), which sent every HEVC file to software decoding.
    video.getCodecParameterString().then((c) => (c ?? "").replace(/^hev1\./, "hvc1.").replace(/^avc3\./, "avc1.")),
    input.getMimeType().catch(() => ""),
    input.getDurationFromMetadata().then((d) => d ?? input!.computeDuration()),
    video.getDisplayWidth().catch(() => 0),
    video.getDisplayHeight().catch(() => 0),
    video.hasHighDynamicRange().catch(() => false),
  ]);
  mark("metadata", t0);
  // Frame rate is NOT measured here: that read ~120 packets from the start of the file (16 MB at 1080p Blu-ray
  // bitrates, ~3 s on a 40 Mbit/s link, even when resuming mid-film). The video lane derives it from the packets
  // it downloads anyway and reports it with an "fps" message.
  const fps = 0;
  tracks = await input.getAudioTracks();
  const audio = await Promise.all(
    tracks.map(async (t) => ({
      codec: (await t.getCodec()) ?? "",
      cps: (await t.getCodecParameterString()) ?? "",
      name: t.name ?? "",
      lang: t.languageCode ?? "",
      channels: t.numberOfChannels || 2,
    })),
  );
  audioCodecs = audio.map((a) => a.codec);
  if (/^(hvc1|hev1|dvh1|dvhe)\./.test(codec)) {
    const bytes = await head;
    dovi = bytes ? findDovi(new Uint8Array(bytes)) : null;
  } else void head;
  mark("dovi", t0);
  mark("total", t0);
  phases.requests = net.requests;
  phases.kB = Math.round(net.bytes / 1024);
  const dv = dovi ? { profile: dovi.profile, level: dovi.level, compat: dovi.compat, bl: dovi.bl, el: dovi.el } : undefined;
  post({ t: "probe", ok: true, codec, container: container.split(";")[0].trim(), duration, width, height, fps, hdr: hdr || !!dovi, audio, ms: performance.now() - t0, phases, dovi: dv });
}

async function prepare(copyable: boolean[], aacMse: boolean, flacMse: boolean) {
  const need = (c: string) => audioCodecs.some((codec, i) => !copyable[i] && codec === c);
  await Promise.all([
    need("ac3") || need("eac3") ? import("@mediabunny/ac3").then((m) => m.registerAc3Decoder()) : null,
    need("dts") ? import("@mediabunny/dts").then((m) => m.registerDtsDecoder()) : null,
    need("truehd") ? import("@mediabunny/truehd").then((m) => m.registerTrueHdDecoder()) : null,
  ]);
  const decodable = await Promise.all(tracks.map((t, i) => (copyable[i] ? true : t.canDecode().catch(() => false))));
  if (decodable.some((d, i) => d && !copyable[i])) {
    if (typeof AudioEncoder !== "undefined" && aacMse && (await mb.canEncodeAudio("aac").catch(() => false))) encoder = "aac";
    else if (flacMse) {
      (await import("@mediabunny/flac-encoder")).registerFlacEncoder();
      encoder = "flac";
    }
  }
  post({ t: "prepared", decodable, encoder });
}

function newOutput(k: LaneKind, gen: number, untilRef: { v: number }, minFragment = 1, fix?: SyncFlagFixer) {
  return new mb.Output({
    format: new mb.Mp4OutputFormat({ fastStart: "fragmented", minimumFragmentDuration: minFragment }),
    target: new mb.StreamTarget(
      new WritableStream({
        write: (chunk) => {
          if (!fix) return send(k, gen, chunk.data, untilRef.v);
          for (const b of fix.feed(chunk.data)) send(k, gen, b, untilRef.v);
        },
      }),
      { chunked: false },
    ),
  });
}

/** Fragment length while the picture is starting (the first seconds after a start or seek), then afterwards. */
const CUT_START_S = 0.3;
const CUT_S = 1;
const CUT_START_WINDOW_S = 4;

const FPS_SAMPLE = 48;
/**
 * Video lane: copy the packets untouched (the browser's hardware decoder does the work). The file's own key-frame
 * marks are trusted (Blu-ray encodes are open-GOP), and leading frames of the first group are dropped.
 */
let dovi: DoviConfig | null = null;

async function startVideo(gen: number, at: number, doviMode?: "box" | "dvh1") {
  disk?.newEpoch(); // reads still open from the previous position must not steer the read-ahead
  const sink: EncodedPacketSink = new mb.EncodedPacketSink(video!);
  const first = (await sink.getKeyPacket(at)) ?? (await sink.getFirstKeyPacket());
  if (!first) throw new Error("unsupported: no key frame to start from");
  if (!alive("video", gen)) return;
  const base = first.timestamp;
  post({ t: "started", lane: "video", gen, offset: base });
  const until = { v: 0 };
  const fix = new SyncFlagFixer();
  // A browser that decodes Dolby Vision gets the file's configuration record in the sample entry.
  const dv = dovi;
  if (doviMode && dv) fix.onMoov = (moov) => addDoviBox(moov, dv, doviMode === "dvh1");
  const output: Output = newOutput("video", gen, until, 0.2, fix);
  const source: EncodedVideoPacketSource = new mb.EncodedVideoPacketSource((await video!.getCodec())!);
  output.addVideoTrack(source);
  await output.start();
  lanes.video.stop = () => output.cancel().catch(() => undefined);
  const meta = { decoderConfig: (await video!.getDecoderConfig()) ?? undefined };
  let n = 0;
  let firstGop = true;
  let maxPts = -Infinity;
  let lastCut = base;
  const stamps: number[] = [];
  for await (const p of sink.packets(first) as AsyncIterable<EncodedPacket>) {
    if (!alive("video", gen)) return;
    if (stamps.length < FPS_SAMPLE) {
      stamps.push(p.timestamp);
      if (stamps.length === FPS_SAMPLE) {
        const fps = frameRate(stamps);
        if (fps) post({ t: "fps", fps });
      }
    }
    if (firstGop && p.timestamp < base) continue;
    if (p.type === "key" && p !== first && p.timestamp > base) firstGop = false;
    if (n++ % 12 === 0) {
      checkFault("video");
      await gate("video", gen);
      if (!alive("video", gen)) return;
    }
    until.v = p.timestamp;
    // Cut a fragment at an anchor frame (later than everything before it) every CUT_* seconds; see fmp4-flags.ts.
    const real = p.type === "key";
    const cut = real || (p.timestamp > maxPts && p.timestamp - lastCut >= (p.timestamp - base < CUT_START_WINDOW_S ? CUT_START_S : CUT_S));
    if (cut) lastCut = p.timestamp;
    maxPts = Math.max(maxPts, p.timestamp);
    fix.push(real);
    await source.add(p.clone({ timestamp: p.timestamp - base, type: cut ? "key" : "delta" }), n === 1 ? meta : undefined);
  }
  if (!alive("video", gen)) return;
  await output.finalize();
  post({ t: "done", lane: "video", gen });
}

/** Audio lane: copied when the browser plays it, else decoded here and re-encoded (AAC, or FLAC via WASM), stereo. */
async function startAudio(gen: number, at: number, index: number, copy: boolean, duration: number) {
  trace(`audio start gen=${gen} at=${at.toFixed(1)}`);
  post({ t: "started", lane: "audio", gen, offset: at });
  const until = { v: at };
  const output = newOutput("audio", gen, until, 0.5);
  const wanted = tracks[index];
  // Converted sound is mixed to stereo by MME's own layout-aware mixer (downmix.ts / Rust core), not by
  // mediabunny's, which keeps only the first two channels of 3.0/5.0/6.1/7.1 and so lost the dialogue.
  if (!copy) await loadCore();
  const process = copy
    ? null
    : stereoProcess(mb.AudioSample, {
        codec: audioCodecs[index] ?? "",
        ...downmix,
        outFormat: encoder === "flac" ? "s16" : "f32-planar",
        onLayout: (i) => post({ t: "audio-layout", ...i }),
      });
  const conversion: Conversion = await mb.Conversion.init({
    input: input!,
    output,
    trim: { start: at },
    video: { discard: true },
    audio: (t: InputAudioTrack) =>
      t === wanted
        ? copy
          ? {}
          : { codec: encoder!, ...(encoder === "flac" ? { sampleFormat: "s16" as const } : {}), process, processedNumberOfChannels: 2, forceTranscode: true }
        : { discard: true },
    subtitle: { discard: true },
    showWarnings: false,
  } as never);
  trace(`audio conversion ready gen=${gen}`);
  if (!conversion.isValid) throw new Error("unsupported: audio conversion not possible in this browser");
  if (!alive("audio", gen)) return void conversion.cancel().catch(() => undefined).finally(() => process?.dispose());
  // the mixer holds a small WASM object: free it with the lane
  lanes.audio.stop = () => conversion.cancel().catch(() => undefined).finally(() => process?.dispose());
  let step = 2;
  let rel = 0;
  for (;;) {
    await gate("audio", gen);
    if (!alive("audio", gen)) return;
    checkFault("audio");
    rel += step;
    until.v = at + rel;
    await (conversion as unknown as { execute(o: { until: number }): Promise<void> }).execute({ until: rel });
    step = Math.min(20, step * 2);
    if ((conversion as unknown as { state: string }).state === "done" || rel > duration - at + 30) break;
  }
  process?.dispose();
  if (!alive("audio", gen)) return;
  post({ t: "done", lane: "audio", gen });
}

async function stopLane(k: LaneKind) {
  trace(`stop ${k}`);
  const l = lanes[k];
  l.gen++;
  l.wake?.();
  l.wake = null;
  const s = l.stop;
  l.stop = null;
  await s?.();
  trace(`stopped ${k}`);
}

/** FFmpeg backend for files the main demuxer can't read or the browser can't decode (see libav-backend.ts). */
let libavBackend: LibavBackend | null = null;

async function openLibav(m: Extract<ToWorker, { t: "open" }>) {
  mb ??= await import("mediabunny");
  libavBackend?.stop();
  await libavBackend?.dispose();
  libavBackend = null;
  input = null;
  const { LibavBackend } = await import("./libav-backend");
  try {
    const { backend, probe } = await LibavBackend.open(m.src, { mb, post, gate, alive, send, trace }, { aacMse: !!m.aacMse, flacMse: !!m.flacMse, copyVideo: m.copyVideo ?? [], cacheBytes: m.cacheBytes, hw: m.hw, softwareOnly: m.softwareOnly, toneMap: m.toneMap });
    libavBackend = backend;
    backend.setDownmix(downmix);
    post(probe, (probe.fonts ?? []) as Transferable[]);
  } catch (e) {
    post({ t: "probe", ok: false, reason: errMsg(e) });
  }
}

async function reset() {
  // Stop the lanes first: that wakes any loop waiting on its pacing gate, so the FFmpeg backend can finish its run
  // (disposing first deadlocked a reused worker: the run never woke, so every later message queued behind it).
  await Promise.all([stopLane("video"), stopLane("audio")]);
  libavBackend?.stop();
  await libavBackend?.dispose();
  libavBackend = null;
  openGen++;
  self.clearInterval(diskTimer);
  disk?.close();
  disk = null;
  try {
    input?.dispose();
  } catch {
    /* already disposed */
  }
  input = null;
  video = null;
  tracks = [];
  audioCodecs = [];
  encoder = null;
  for (const k of ["video", "audio"] as const) {
    delete faults[k];
    lanes[k].inflight = 0;
    lanes[k].run = true;
    lanes[k].budget = Infinity;
    lanes[k].sent = 0;
  }
}

// Flow-control messages act at once (lanes run concurrently); everything else runs in order, so a reused worker's
// reset always finishes before the next file is opened.
let queue: Promise<void> = Promise.resolve();
self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const m = ev.data;
  if (m.t === "pace" || m.t === "ack" || m.t === "fault" || m.t === "config" || m.t === "tune" || m.t === "prefetch") return void handle(m);
  queue = queue.then(() => handle(m));
};

async function handle(m: ToWorker) {
  try {
    switch (m.t) {
      case "open":
        if (m.backend === "libav") await openLibav(m);
        else {
          libavBackend?.stop();
          await libavBackend?.dispose();
          libavBackend = null;
          await open(m.src, m.cacheBytes, m.diskCacheBytes);
        }
        break;
      case "prepare":
        await prepare(m.copyable, m.aacMse, m.flacMse);
        break;
      case "start": {
        await stopLane(m.lane);
        const l = lanes[m.lane];
        l.gen = m.gen;
        l.run = true;
        l.inflight = 0;
        l.budget = Infinity;
        l.sent = 0;
        if (libavBackend) {
          libavBackend.start(m.lane, m.gen, m.at, m.lane === "audio" ? m.audioIndex : 0);
          break;
        }
        const run = m.lane === "video" ? startVideo(m.gen, m.at, m.dovi) : startAudio(m.gen, m.at, m.audioIndex, m.copy, m.duration);
        run.catch((e) => {
          if (alive(m.lane, m.gen) && !/cancel/i.test(errMsg(e))) post({ t: "error", lane: m.lane, gen: m.gen, message: errMsg(e) });
        });
        break;
      }
      case "config":
        maxInflight = m.maxInflight;
        tracing = m.trace;
        if (m.downmix) downmix = m.downmix;
        libavBackend?.setDownmix(downmix);
        break;
      case "ack":
      case "pace": {
        const l = lanes[m.lane];
        if (l.gen !== m.gen) break;
        if (m.t === "ack") l.inflight = Math.max(0, l.inflight - m.bytes);
        else {
          l.run = m.run;
          if (m.budget !== undefined) {
            l.budget = m.budget;
            l.sent = 0;
          }
        }
        if (l.run && l.inflight < maxInflight && l.sent < l.budget && l.wake) {
          const w = l.wake;
          l.wake = null;
          w();
        }
        break;
      }
      case "stop":
        await stopLane(m.lane);
        post({ t: "stopped", lane: m.lane });
        break;
      case "fault":
        faults[m.lane] = m.message;
        break;
      case "prefetch":
        diskRun = m.run;
        disk?.setActive(m.run);
        break;
      case "tune":
        libavBackend?.tune(m.skipLoopFilter, m.height);
        break;
      case "warm":
        mb ??= await import("mediabunny");
        break;
      case "reset":
        await reset();
        post({ t: "reset-done" });
        break;
      case "dispose":
        await reset();
        self.close();
        break;
    }
  } catch (e) {
    post({ t: "error", lane: "lane" in m ? (m as { lane: LaneKind }).lane : null, gen: "gen" in m ? (m as { gen: number }).gen : -1, message: errMsg(e) });
  }
}
