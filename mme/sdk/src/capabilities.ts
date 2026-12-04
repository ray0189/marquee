/**
 * What this device can really do, measured (not guessed from the user agent):
 *   - MediaCapabilities.decodingInfo: supported / smooth / powerEfficient (power-efficient means hardware decode)
 *   - WebCodecs VideoDecoder.isConfigSupported with hardwareAcceleration "prefer-hardware"
 *   - WebGPU adapter (optional; used by the benchmark's render test)
 *   - MediaSource in workers, ManagedMediaSource (iOS 17.1+)
 */
import { msConstructor } from "./platform";

export interface DecodeCaps {
  supported: boolean;
  smooth: boolean | null;
  powerEfficient: boolean | null;
  /** WebCodecs accepted the config with hardware preferred (null: no WebCodecs here). */
  webcodecs: boolean | null;
  hardware: "yes" | "likely" | "no" | "unknown";
}

const cache = new Map<string, Promise<DecodeCaps>>();

export function probeDecode(codec: string, width: number, height: number, fps: number, bitrate: number): Promise<DecodeCaps> {
  const key = `${codec}|${width}|${height}|${Math.round(fps)}`;
  let p = cache.get(key);
  if (!p) {
    p = probe(codec, width || 1920, height || 1080, fps || 24, bitrate || 8e6);
    cache.set(key, p);
  }
  return p;
}

async function probe(codec: string, width: number, height: number, framerate: number, bitrate: number): Promise<DecodeCaps> {
  let supported = !!msConstructor()?.isTypeSupported(`video/mp4; codecs="${codec}"`);
  let smooth: boolean | null = null;
  let powerEfficient: boolean | null = null;
  const mc = typeof navigator !== "undefined" ? navigator.mediaCapabilities : undefined;
  if (mc?.decodingInfo) {
    try {
      const r = await mc.decodingInfo({ type: "media-source", video: { contentType: `video/mp4; codecs="${codec}"`, width, height, bitrate: Math.round(bitrate), framerate } });
      supported = supported || r.supported;
      smooth = r.smooth;
      powerEfficient = r.powerEfficient;
    } catch {
      /* unknown config shape on this browser */
    }
  }
  let webcodecs: boolean | null = null;
  if (typeof VideoDecoder !== "undefined" && VideoDecoder.isConfigSupported) {
    try {
      const r = await VideoDecoder.isConfigSupported({ codec, codedWidth: width, codedHeight: height, hardwareAcceleration: "prefer-hardware" });
      webcodecs = !!r.supported;
    } catch {
      webcodecs = false;
    }
  }
  const hardware: DecodeCaps["hardware"] = powerEfficient === true ? "yes" : powerEfficient === false ? "no" : webcodecs ? "likely" : "unknown";
  return { supported, smooth, powerEfficient, webcodecs, hardware };
}

export interface EngineCaps {
  webassembly: boolean;
  webcodecs: boolean;
  workers: boolean;
  mse: boolean;
  managedMse: boolean;
  workerMse: boolean;
  webgpu: string | null;
  cores: number;
  memoryGB: number | null;
}

let engineCaps: Promise<EngineCaps> | null = null;
export function getEngineCaps(): Promise<EngineCaps> {
  engineCaps ??= (async () => {
    const g = globalThis as unknown as { ManagedMediaSource?: unknown; MediaSource?: { canConstructInDedicatedWorker?: boolean } };
    let webgpu: string | null = null;
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter(o?: object): Promise<{ info?: { vendor?: string; architecture?: string } } | null> } }).gpu;
    if (gpu) {
      try {
        const a = await gpu.requestAdapter({ powerPreference: "low-power" });
        if (a) webgpu = [a.info?.vendor, a.info?.architecture].filter(Boolean).join(" ") || "available";
      } catch {
        /* blocked */
      }
    }
    return {
      webassembly: typeof WebAssembly !== "undefined",
      webcodecs: typeof VideoDecoder !== "undefined" && typeof AudioDecoder !== "undefined",
      workers: typeof Worker !== "undefined",
      mse: !!g.MediaSource,
      managedMse: !!g.ManagedMediaSource,
      workerMse: !!g.MediaSource?.canConstructInDedicatedWorker,
      webgpu,
      cores: navigator.hardwareConcurrency || 0,
      memoryGB: (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null,
    };
  })();
  return engineCaps;
}

// --- capability profile ------------------------------------------------------------------------------------

export interface VideoCodecSupport {
  /** MediaSource (or ManagedMediaSource) accepts it in fMP4: the browser decodes it, usually in hardware. */
  mse: boolean;
  /** WebCodecs VideoDecoder accepts it (null: no WebCodecs). */
  webcodecs: boolean | null;
  /** MediaCapabilities says power efficient (= hardware) / smooth at the probed size (null: unknown). */
  hardware: boolean | null;
  smooth: boolean | null;
}

export interface AudioCodecSupport {
  /** The browser plays it natively in MediaSource (copied untouched). */
  native: boolean;
  /** MME can decode it on the device (WASM / WebCodecs) and convert it to AAC or FLAC. */
  engine: boolean;
}

/** One cached description of what this device can play; the playback planner and the engine consume it. */
export interface CapabilityProfile {
  /** Tallest resolution (2160, 1440, 1080, 720) some codec decodes smoothly in hardware or MSE; 0 = unknown. */
  maxRes: number;
  /** HDR display and an HDR-capable (PQ) decode path. */
  hdr: boolean;
  /** Dolby Vision decodable natively (profile 5/8 in MSE; Safari on Apple devices). */
  dv: boolean;
  h264: VideoCodecSupport;
  hevc: VideoCodecSupport;
  vp9: VideoCodecSupport;
  av1: VideoCodecSupport;
  ac3: AudioCodecSupport;
  eac3: AudioCodecSupport;
  dts: AudioCodecSupport;
  truehd: AudioCodecSupport;
  flac: AudioCodecSupport;
  aac: AudioCodecSupport;
  opus: AudioCodecSupport;
  mse: boolean;
  /** ManagedMediaSource (iOS 17.1+, Safari 17+). */
  mms: boolean;
  /** WebCodecs VideoDecoder + AudioDecoder + VideoEncoder. */
  wcodecs: boolean;
  cores: number;
  /** navigator.deviceMemory (GB, rounded down and capped at 8 by browsers); null = unknown (Safari, Firefox). */
  memGB: number | null;
  /** navigator.connection.downlink (Mbit/s; Chromium caps it at 10, so it can't tell 100 Mbit from gigabit). */
  downlinkMbps: number | null;
  /** Throughput MME measured on real range requests on this device (last hour), Mbit/s. */
  measuredMbps: number | null;
  /** How long the probe took (ms). */
  probeMs: number;
}

const VIDEO_PROBES: Record<"h264" | "hevc" | "vp9" | "av1", string> = {
  h264: "avc1.640033",
  hevc: "hvc1.2.4.L153.B0", // Main 10, level 5.1 (4K)
  vp9: "vp09.02.51.10",
  av1: "av01.0.13M.10",
};
const AUDIO_PROBES: Record<"ac3" | "eac3" | "dts" | "truehd" | "flac" | "aac" | "opus", string> = {
  ac3: "ac-3",
  eac3: "ec-3",
  dts: "dtsc",
  truehd: "mlpa",
  flac: "flac",
  aac: "mp4a.40.2",
  opus: "opus",
};
/** Decoders MME carries itself (mediabunny WASM decoders on the fast path, FFmpeg on the other). */
const ENGINE_AUDIO = new Set(["ac3", "eac3", "dts", "truehd", "flac", "aac", "opus"]);

const THROUGHPUT_KEY = "mq_mme_tput";
let measured: { mbps: number; at: number } | null = null;

/** Record measured network throughput (bits per second); sessions call this. Kept for an hour on the device. */
export function reportThroughput(bps: number) {
  if (!(bps > 0) || !Number.isFinite(bps)) return;
  const mbps = bps / 1e6;
  measured = { mbps: measured && Date.now() - measured.at < 3600e3 ? measured.mbps * 0.7 + mbps * 0.3 : mbps, at: Date.now() };
  try {
    localStorage.setItem(THROUGHPUT_KEY, JSON.stringify(measured));
  } catch {
    /* no storage */
  }
}

export function measuredMbps(): number | null {
  if (!measured) {
    try {
      measured = JSON.parse(localStorage.getItem(THROUGHPUT_KEY) ?? "null");
    } catch {
      measured = null;
    }
  }
  return measured && Date.now() - measured.at < 3600e3 ? Math.round(measured.mbps * 10) / 10 : null;
}

let profile: Promise<CapabilityProfile> | null = null;

/**
 * Probe once per page (cached): MediaCapabilities, VideoDecoder.isConfigSupported, MSE / ManagedMediaSource
 * isTypeSupported, display HDR, cores, memory and network hints. `refresh` re-probes (after a display change).
 */
export function getCapabilityProfile(opts: { refresh?: boolean } = {}): Promise<CapabilityProfile> {
  if (!profile || opts.refresh) profile = buildProfile();
  return profile;
}

async function buildProfile(): Promise<CapabilityProfile> {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const nav = (typeof navigator !== "undefined" ? navigator : {}) as Navigator & { deviceMemory?: number; connection?: { downlink?: number } };
  const g = globalThis as unknown as { ManagedMediaSource?: unknown; MediaSource?: unknown };
  const mseType = (t: string) => {
    try {
      return !!msConstructor()?.isTypeSupported(t);
    } catch {
      return false;
    }
  };
  const video = async (codec: string, height: number): Promise<VideoCodecSupport> => {
    const width = Math.round((height * 16) / 9);
    const d = await probeDecode(codec, width, height, 30, height >= 2000 ? 40e6 : 10e6).catch(() => null);
    return { mse: mseType(`video/mp4; codecs="${codec}"`), webcodecs: d?.webcodecs ?? null, hardware: d?.powerEfficient ?? null, smooth: d?.smooth ?? null };
  };
  const [h264, hevc, vp9, av1] = await Promise.all((Object.keys(VIDEO_PROBES) as (keyof typeof VIDEO_PROBES)[]).map((k) => video(VIDEO_PROBES[k], 2160)));
  const vc = { h264, hevc, vp9, av1 };
  const audio = (k: keyof typeof AUDIO_PROBES): AudioCodecSupport => ({ native: mseType(`audio/mp4; codecs="${AUDIO_PROBES[k]}"`), engine: ENGINE_AUDIO.has(k) });

  // maxRes: tallest size any codec plays smoothly (4K probed above; step down only when nothing is smooth at 4K)
  const ok = (s: VideoCodecSupport) => (s.mse || !!s.webcodecs) && s.smooth !== false;
  let maxRes = Object.values(vc).some(ok) ? 2160 : 0;
  if (!maxRes) {
    for (const h of [1440, 1080, 720]) {
      const r = await Promise.all([video(VIDEO_PROBES.h264, h), video(VIDEO_PROBES.hevc, h)]);
      if (r.some(ok)) {
        maxRes = h;
        break;
      }
    }
  }

  let hdrDisplay = false;
  try {
    hdrDisplay = typeof matchMedia !== "undefined" && matchMedia("(dynamic-range: high)").matches;
  } catch {
    /* ignore */
  }
  let hdrDecode = false;
  const mc = nav.mediaCapabilities;
  if (hdrDisplay && mc?.decodingInfo) {
    try {
      const r = await mc.decodingInfo({
        type: "media-source",
        video: { contentType: `video/mp4; codecs="${VIDEO_PROBES.hevc}"`, width: 3840, height: 2160, bitrate: 40e6, framerate: 24, transferFunction: "pq", colorGamut: "rec2020", hdrMetadataType: "smpteSt2086" } as VideoConfiguration,
      });
      hdrDecode = r.supported;
    } catch {
      hdrDecode = hevc.mse || vp9.mse || av1.mse; // older MediaCapabilities without HDR fields
    }
  }

  const caps = await getEngineCaps().catch(() => null);
  return {
    maxRes,
    hdr: hdrDisplay && hdrDecode,
    dv: mseType('video/mp4; codecs="dvh1.05.06"') || mseType('video/mp4; codecs="dvh1.08.06"'),
    ...vc,
    ac3: audio("ac3"),
    eac3: audio("eac3"),
    dts: audio("dts"),
    truehd: audio("truehd"),
    flac: audio("flac"),
    aac: audio("aac"),
    opus: audio("opus"),
    mse: !!g.MediaSource || !!g.ManagedMediaSource,
    mms: !!g.ManagedMediaSource,
    wcodecs: typeof VideoDecoder !== "undefined" && typeof AudioDecoder !== "undefined" && typeof VideoEncoder !== "undefined",
    cores: caps?.cores ?? nav.hardwareConcurrency ?? 0,
    memGB: caps?.memoryGB ?? nav.deviceMemory ?? null,
    downlinkMbps: typeof nav.connection?.downlink === "number" ? nav.connection.downlink : null,
    measuredMbps: measuredMbps(),
    probeMs: Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0),
  };
}
