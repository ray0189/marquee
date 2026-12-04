/**
 * Multichannel → stereo downmix for every audio path that converts sound on the device.
 *
 * The maths lives in the Rust core (`mme/core/src/downmix.rs`: ITU-R BS.775 coefficients, per-codec default
 * layouts, peak limiter; unit-tested there with per-channel sine fixtures). This module picks the layout, runs
 * the WASM mixer when the core is loaded and an identical TypeScript mixer otherwise (the legacy engine can run
 * before or without the core), and adapts it to mediabunny's `AudioSample` so it can sit in a Conversion's
 * `process` hook or in front of an `AudioSampleSource`.
 *
 * Why it exists: mediabunny's own mixer only knows 1/2/4/6 channels and keeps just the first two channels of
 * anything else, so 7.1 (TrueHD, DTS-HD MA, E-AC-3), 6.1, 5.0 and 3.0 tracks lost their centre channel (the
 * dialogue) when mixed to stereo. See docs/MME.md, "Audio channel layouts".
 *
 * Channel masks are FFmpeg `AV_CH_*` bit masks (up to bit 37), carried as plain numbers: use the helpers below,
 * not JavaScript's 32-bit bitwise operators.
 */
import { coreNow } from "./core";

export type DownmixProtect = "limiter" | "normalize" | "none";
const PROTECT: Record<DownmixProtect, number> = { limiter: 0, normalize: 1, none: 2 };

export interface DownmixOptions {
  /** Source codec as mediabunny / FFmpeg name it: ac3, eac3, dts, truehd, aac, flac, opus, ... */
  codec: string;
  channels: number;
  /** FFmpeg channel mask, when the decoder reports one (libav.js does; mediabunny's decoders report a count only). */
  mask?: number;
  sampleRate: number;
  /** LFE gain into both sides (0 = omitted, the BS.775 default). */
  lfe?: number;
  protect?: DownmixProtect;
}

export interface StereoMixer {
  readonly impl: "wasm" | "js";
  readonly channels: number;
  /** Layout used, e.g. "5.1(side)", "7.1". */
  readonly layout: string;
  readonly mask: number;
  /** Planar f32 in (`channels` planes of `frames`), planar stereo out (`frames` left, then `frames` right). */
  process(planar: Float32Array, frames: number): Float32Array;
  /** `[l0, r0, l1, r1, ...]` per input channel. */
  coefficients(): Float32Array;
  reset(): void;
  maxReductionDb(): number;
  free(): void;
}

// --- channel masks (FFmpeg AV_CH_*) -------------------------------------------------------------------------
const bit = (b: number) => 2 ** b;
export const CH = {
  FL: bit(0), FR: bit(1), FC: bit(2), LFE: bit(3), BL: bit(4), BR: bit(5), FLC: bit(6), FRC: bit(7), BC: bit(8),
  SL: bit(9), SR: bit(10), TC: bit(11), TFL: bit(12), TFC: bit(13), TFR: bit(14), TBL: bit(15), TBC: bit(16), TBR: bit(17),
  WL: bit(31), WR: bit(32), SDL: bit(33), SDR: bit(34), LFE2: bit(35), TSL: bit(36), TSR: bit(37),
} as const;
const sum = (...b: number[]) => b.reduce((a, x) => a + x, 0);
export const LAYOUT = {
  mono: CH.FC,
  stereo: sum(CH.FL, CH.FR),
  "3.0": sum(CH.FL, CH.FR, CH.FC),
  quad: sum(CH.FL, CH.FR, CH.BL, CH.BR),
  "4.0": sum(CH.FL, CH.FR, CH.FC, CH.BC),
  "5.0": sum(CH.FL, CH.FR, CH.FC, CH.BL, CH.BR),
  "5.0(side)": sum(CH.FL, CH.FR, CH.FC, CH.SL, CH.SR),
  "5.1": sum(CH.FL, CH.FR, CH.FC, CH.LFE, CH.BL, CH.BR),
  "5.1(side)": sum(CH.FL, CH.FR, CH.FC, CH.LFE, CH.SL, CH.SR),
  "6.1": sum(CH.FL, CH.FR, CH.FC, CH.LFE, CH.BC, CH.SL, CH.SR),
  "7.1": sum(CH.FL, CH.FR, CH.FC, CH.LFE, CH.BL, CH.BR, CH.SL, CH.SR),
  "7.1(wide)": sum(CH.FL, CH.FR, CH.FC, CH.LFE, CH.BL, CH.BR, CH.FLC, CH.FRC),
} as const;

/** The set bits of a mask, lowest first (= the channel order of FFmpeg's native layouts). */
export function maskBits(mask: number): number[] {
  const out: number[] = [];
  for (let b = 0; b < 64 && mask > 0; b++) {
    const v = bit(b);
    if (Math.floor(mask / v) % 2 === 1) out.push(v);
  }
  return out;
}

/** Mirror of `default_layout` in downmix.rs: the layout a count means for this codec. */
export function defaultLayoutMask(codec: string, channels: number): number {
  const c = codec.toLowerCase();
  const flacLike = c === "flac" || c.startsWith("pcm") || c === "alac" || c === "wavpack";
  const aacLike = c === "aac" || c.startsWith("mp4a");
  switch (channels) {
    case 0: return 0;
    case 1: return LAYOUT.mono;
    case 2: return LAYOUT.stereo;
    case 3: return LAYOUT["3.0"];
    case 4: return flacLike ? LAYOUT.quad : LAYOUT["4.0"];
    case 5: return flacLike || aacLike ? LAYOUT["5.0"] : LAYOUT["5.0(side)"];
    case 6: return flacLike || aacLike ? LAYOUT["5.1"] : LAYOUT["5.1(side)"];
    case 7: return LAYOUT["6.1"];
    case 8: return aacLike ? LAYOUT["7.1(wide)"] : LAYOUT["7.1"];
    default: {
      const order = [CH.FL, CH.FR, CH.FC, CH.LFE, CH.BL, CH.BR, CH.SL, CH.SR, CH.TFL, CH.TFR, CH.TBL, CH.TBR, CH.FLC, CH.FRC, CH.BC, CH.TC, CH.TFC, CH.TBC];
      return sum(...order.slice(0, channels));
    }
  }
}

export function layoutName(mask: number): string {
  for (const [name, m] of Object.entries(LAYOUT)) if (m === mask) return name;
  return `${maskBits(mask).length}ch(0x${mask.toString(16)})`;
}

const M3 = Math.SQRT1_2;
function gains(ch: number, lfe: number): [number, number] {
  switch (ch) {
    case CH.FL: case CH.WL: return [1, 0];
    case CH.FR: case CH.WR: return [0, 1];
    case CH.FC: return [M3, M3];
    case CH.LFE: case CH.LFE2: return [lfe, lfe];
    case CH.BL: case CH.SL: case CH.SDL: case CH.FLC: case CH.TFL: case CH.TBL: case CH.TSL: return [M3, 0];
    case CH.BR: case CH.SR: case CH.SDR: case CH.FRC: case CH.TFR: case CH.TBR: case CH.TSR: return [0, M3];
    default: return [0.5, 0.5]; // BC, TC, TFC, TBC and anything unknown: both sides at −6 dB
  }
}

/** Mirror of `matrix` in downmix.rs. */
export function downmixMatrix(mask: number, channels: number, lfe = 0, protect: DownmixProtect = "limiter"): Float32Array {
  const m = new Float32Array(channels * 2);
  if (channels === 1) {
    m[0] = m[1] = 1;
    return m;
  }
  const bits = maskBits(mask);
  for (let i = 0; i < channels; i++) {
    const [l, r] = i < bits.length ? gains(bits[i], lfe) : [0.5, 0.5];
    m[i * 2] = l;
    m[i * 2 + 1] = r;
  }
  if (protect === "normalize") {
    let sl = 0;
    let sr = 0;
    for (let i = 0; i < channels; i++) {
      sl += Math.abs(m[i * 2]);
      sr += Math.abs(m[i * 2 + 1]);
    }
    const s = Math.max(sl, sr);
    if (s > 1) for (let i = 0; i < m.length; i++) m[i] /= s;
  }
  return m;
}

function resolveMask(o: DownmixOptions): number {
  const given = o.mask && o.mask > 0 ? o.mask : 0;
  return given && maskBits(given).length >= o.channels ? given : defaultLayoutMask(o.codec, o.channels);
}

/** The TypeScript mixer (same results as the WASM one, checked by mme/sdk/test). */
export class JsDownmixer implements StereoMixer {
  readonly impl = "js" as const;
  readonly channels: number;
  readonly mask: number;
  readonly layout: string;
  private m: Float32Array;
  private limit: boolean;
  private gain = 1;
  private minGain = 1;
  private release: number;
  private threshold = 0.98;
  constructor(o: DownmixOptions) {
    this.channels = o.channels;
    this.mask = resolveMask(o);
    this.layout = layoutName(this.mask);
    const protect = o.protect ?? "limiter";
    this.m = downmixMatrix(this.mask, o.channels, Math.min(1, Math.max(0, o.lfe ?? 0)), protect);
    this.limit = protect === "limiter";
    this.release = 1 - Math.exp(-1 / (0.15 * (o.sampleRate > 0 ? o.sampleRate : 48000)));
  }
  process(input: Float32Array, frames: number): Float32Array {
    const n = this.channels;
    const out = new Float32Array(frames * 2);
    if (!n || input.length < n * frames) return out;
    for (let c = 0; c < n; c++) {
      const gl = this.m[c * 2];
      const gr = this.m[c * 2 + 1];
      if (gl === 0 && gr === 0) continue;
      const o = c * frames;
      for (let i = 0; i < frames; i++) {
        const s = input[o + i];
        out[i] += gl * s;
        out[frames + i] += gr * s;
      }
    }
    if (this.limit) {
      // Math.fround keeps the arithmetic in f32 like the Rust mixer, so both give the same samples.
      const f = Math.fround;
      for (let i = 0; i < frames; i++) {
        const peak = Math.max(Math.abs(out[i]), Math.abs(out[frames + i]));
        if (f(peak * this.gain) > this.threshold) this.gain = f(this.threshold / peak);
        else this.gain = f(this.gain + f(f(1 - this.gain) * this.release));
        if (this.gain < this.minGain) this.minGain = this.gain;
        out[i] *= this.gain;
        out[frames + i] *= this.gain;
      }
    }
    return out;
  }
  coefficients() {
    return this.m.slice();
  }
  reset() {
    this.gain = 1;
  }
  maxReductionDb() {
    return -20 * Math.log10(this.minGain);
  }
  free() {}
}

/** The WASM mixer when the core is loaded, else the TypeScript one. */
export function createDownmixer(o: DownmixOptions, opts: { impl?: "wasm" | "js" } = {}): StereoMixer {
  const core = opts.impl === "js" ? null : coreNow();
  if (!core || !("Downmixer" in core)) return new JsDownmixer(o);
  const d = new core.Downmixer(o.codec, o.channels, o.mask ?? 0, o.sampleRate, o.lfe ?? 0, PROTECT[o.protect ?? "limiter"]);
  const layout = d.layout();
  const mask = d.mask();
  let freed = false;
  return {
    impl: "wasm",
    channels: o.channels,
    layout,
    mask,
    process: (p, frames) => d.process(p, frames),
    coefficients: () => d.coefficients(),
    reset: () => d.reset(),
    maxReductionDb: () => d.max_reduction_db(),
    free: () => {
      if (!freed) d.free();
      freed = true;
    },
  };
}

// --- mediabunny adapter --------------------------------------------------------------------------------------

/** The parts of mediabunny's AudioSample this module uses (kept structural so the SDK has no hard type tie). */
export interface AudioSampleLike {
  readonly numberOfChannels: number;
  readonly numberOfFrames: number;
  readonly sampleRate: number;
  readonly timestamp: number;
  allocationSize(o: { planeIndex: number; format: "f32-planar" }): number;
  copyTo(dest: ArrayBufferView | ArrayBuffer, o: { planeIndex: number; format: "f32-planar" }): void;
  close(): void;
}
type AudioSampleCtor<S> = new (init: { data: ArrayBufferView; format: "f32-planar" | "s16"; numberOfChannels: number; sampleRate: number; timestamp: number }) => S;

export interface StereoProcessOptions {
  codec: string;
  /** Known channel mask of the source (libav.js frames carry one). */
  mask?: number;
  lfe?: number;
  protect?: DownmixProtect;
  /** Output sample format: f32-planar (default), or interleaved s16 when the encoder was configured for s16 (FLAC):
   *  mediabunny converts to the encoder's sample format before `process`, so the mix must hand back the same. */
  outFormat?: "f32-planar" | "s16";
  /** Called once a mixer is set up (and again if the channel count changes): for diagnostics. */
  onLayout?: (info: { layout: string; channels: number; impl: "wasm" | "js" }) => void;
}

/**
 * A mediabunny `process` hook that turns any sample into a stereo one (same sample rate, same timestamp, same
 * frame count: A/V sync is untouched). Stereo input passes through unchanged. Use with
 * `{ process, processedNumberOfChannels: 2 }` and without `numberOfChannels`, so mediabunny's own mixer never runs.
 */
export function stereoProcess<S extends AudioSampleLike>(AudioSample: AudioSampleCtor<S>, o: StereoProcessOptions) {
  let mixer: StereoMixer | null = null;
  let scratch = new Float32Array(0);
  const fn = (s: S): S => {
    const n = s.numberOfChannels;
    if (n === 2) return s;
    const frames = s.numberOfFrames;
    if (!mixer || mixer.channels !== n) {
      mixer?.free();
      mixer = createDownmixer({ codec: o.codec, channels: n, mask: o.mask, sampleRate: s.sampleRate, lfe: o.lfe, protect: o.protect });
      o.onLayout?.({ layout: mixer.layout, channels: n, impl: mixer.impl });
    }
    if (scratch.length < n * frames) scratch = new Float32Array(n * frames);
    for (let c = 0; c < n; c++) s.copyTo(scratch.subarray(c * frames, (c + 1) * frames), { planeIndex: c, format: "f32-planar" });
    const out = mixer.process(scratch.subarray(0, n * frames), frames);
    const data = o.outFormat === "s16" ? toS16Interleaved(out, frames) : out;
    const mixed = new AudioSample({ data, format: o.outFormat ?? "f32-planar", numberOfChannels: 2, sampleRate: s.sampleRate, timestamp: s.timestamp });
    s.close();
    return mixed;
  };
  fn.dispose = () => {
    mixer?.free();
    mixer = null;
  };
  return fn;
}

/** Planar stereo f32 → interleaved s16 (clamped; the limiter already keeps peaks under 0.98). */
export function toS16Interleaved(planar: Float32Array, frames: number): Int16Array {
  const out = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const l = Math.max(-1, Math.min(1, planar[i]));
    const r = Math.max(-1, Math.min(1, planar[frames + i]));
    out[i * 2] = Math.round(l * 32767);
    out[i * 2 + 1] = Math.round(r * 32767);
  }
  return out;
}
