/// <reference path="./libav/shims.d.ts" />
/**
 * On-demand FFmpeg (libav.js, LGPL-2.1) modules. Each is a separate WebAssembly file, fetched only when a file
 * needs it, and run synchronously inside the calling worker ("direct" mode, no extra threads):
 *
 *   mme-demux         containers MME's main demuxer can't read (AVI, MPEG-PS/VOB, MPEG-TS, ASF/WMV, FLV, RM, ...)
 *                     and every subtitle stream (ASS/SSA, SRT, WebVTT, PGS, DVD/DVB bitmaps, mov_text)
 *   mme-audio         audio decoders: MP1/2/3, AAC, AC-3/E-AC-3, DTS core and DTS-HD MA (no DTS:X objects),
 *                     TrueHD/MLP (no Atmos objects), WMA 1/2/Pro/Lossless, Vorbis, Opus, FLAC, ALAC, Cook, PCM
 *   mme-video-legacy  MPEG-1/2, MPEG-4 Part 2 (DivX/Xvid), MS-MPEG4, H.263, FLV1, VC-1/WMV1-3, Theora, VP8, MJPEG,
 *                     RealVideo 3/4, Cinepak, DV
 *   mme-video-modern  software H.264, HEVC, VP9 and AV1 (dav1d), for devices whose hardware can't
 *
 * Build recipe: mme/codecs/ (configs, patch, build.sh). Licences: THIRD_PARTY_LICENSES.md.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

export type LibavVariant = "mme-demux" | "mme-audio" | "mme-video-legacy" | "mme-video-modern";
export type LibAV = any; // libav.js instance (see libav.js docs/API.md)

const FACTORIES: Record<LibavVariant, () => Promise<{ default: unknown }>> = {
  "mme-demux": () => import("./libav/libav-6.11.9.0.2-mme-demux.wasm.mjs"),
  "mme-audio": () => import("./libav/libav-6.11.9.0.2-mme-audio.wasm.mjs"),
  "mme-video-legacy": () => import("./libav/libav-6.11.9.0.2-mme-video-legacy.wasm.mjs"),
  "mme-video-modern": () => import("./libav/libav-6.11.9.0.2-mme-video-modern.wasm.mjs"),
};

/** Video codecs (FFmpeg names) per decoder module. */
export const LEGACY_VIDEO = new Set(["mpeg1video", "mpeg2video", "mpeg4", "msmpeg4v1", "msmpeg4v2", "msmpeg4v3", "h263", "h263p", "flv1", "vc1", "wmv1", "wmv2", "wmv3", "theora", "vp8", "mjpeg", "rv30", "rv40", "cinepak", "msvideo1", "dvvideo"]);
export const MODERN_VIDEO = new Set(["h264", "hevc", "vp9", "av1"]);

let frontend: Promise<any> | null = null;

export async function loadLibav(variant: LibavVariant): Promise<LibAV> {
  frontend ??= import("./libav/libav.mjs").then((m: any) => m.default);
  const LibAV = await frontend;
  const factory = (await FACTORIES[variant]()).default;
  return LibAV.LibAV({ noworker: true, nothreads: true, factory, variant });
}

/** 64-bit libav.js timestamp (lo, hi) in a time base -> seconds (NaN for AV_NOPTS_VALUE). */
export function tsSeconds(lo: number | undefined, hi: number | undefined, num: number, den: number): number {
  if (lo === undefined) return NaN;
  const h = hi ?? 0;
  if (h === -2147483648 && lo === 0) return NaN; // AV_NOPTS_VALUE
  return ((h * 4294967296 + (lo >>> 0)) * num) / den;
}

/** seconds -> [lo, hi] in microseconds (AV_TIME_BASE). */
export function secondsToI64(t: number): [number, number] {
  const us = Math.max(0, Math.round(t * 1e6));
  const hi = Math.floor(us / 4294967296);
  return [us - hi * 4294967296, hi];
}

/** WebCodecs pixel formats, including the high-bit-depth ones newer browsers accept (not yet in every TS DOM lib). */
export type PixelFormat = VideoPixelFormat | "I420P10" | "I422P10" | "I444P10" | "I420P12";

/** FFmpeg AVPixelFormat values (FFmpeg 9.0) -> WebCodecs VideoPixelFormat, and whether it is full range. */
export const PIX_FMT: Record<number, { format: PixelFormat; full?: boolean; depth: 8 | 10 | 12; chroma: [number, number] }> = {
  0: { format: "I420", depth: 8, chroma: [1, 1] }, // yuv420p
  12: { format: "I420", full: true, depth: 8, chroma: [1, 1] }, // yuvj420p
  4: { format: "I422", depth: 8, chroma: [1, 0] }, // yuv422p
  13: { format: "I422", full: true, depth: 8, chroma: [1, 0] }, // yuvj422p
  5: { format: "I444", depth: 8, chroma: [0, 0] }, // yuv444p
  14: { format: "I444", full: true, depth: 8, chroma: [0, 0] }, // yuvj444p
  23: { format: "NV12", depth: 8, chroma: [1, 1] }, // nv12
  62: { format: "I420P10", depth: 10, chroma: [1, 1] }, // yuv420p10le
  64: { format: "I422P10", depth: 10, chroma: [1, 0] }, // yuv422p10le
  68: { format: "I444P10", depth: 10, chroma: [0, 0] }, // yuv444p10le
  123: { format: "I420P12", depth: 12, chroma: [1, 1] }, // yuv420p12le
};
