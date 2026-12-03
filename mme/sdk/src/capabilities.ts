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
