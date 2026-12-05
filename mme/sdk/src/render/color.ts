/**
 * Colour description of a decoded picture and the uniform block both renderers (WebGPU and WebGL2) share.
 *
 * Pipeline per pixel: YUV (8/10/12-bit, full or limited range) -> R'G'B' (BT.601/709/2020 matrix) -> linear light
 * (SDR gamma 2.4, PQ / SMPTE ST 2084, or HLG with its 1000-nit OOTF) -> tone mapping for HDR (ITU-R BT.2390 EETF on
 * max(R,G,B), so hue is kept) -> gamut BT.2020 -> BT.709 -> sRGB. HDR reference white (203 nits, BT.2408) maps to
 * SDR white.
 */

export type Matrix = "bt601" | "bt709" | "bt2020";
export type Transfer = "sdr" | "pq" | "hlg";

export interface PictureColor {
  matrix: Matrix;
  transfer: Transfer;
  /** Colour primaries are BT.2020 (convert to BT.709 for an SDR screen). */
  wideGamut: boolean;
  fullRange: boolean;
  bitDepth: 8 | 10 | 12;
  /** Mastering peak in nits (HDR10 metadata), default 1000. */
  masteringPeak?: number;
}

export interface ToneMapOptions {
  /** Target peak for highlights, in nits. 203 = SDR white; a little above keeps some highlight detail. */
  targetPeak?: number;
  /** Turn tone mapping off (HDR values are clipped, as many browsers do). */
  disabled?: boolean;
}

/** Map a VideoColorSpace (WebCodecs) or FFmpeg colour enums to PictureColor. */
export function colorFromVideoColorSpace(init: VideoColorSpaceInit | null | undefined, bitDepth: 8 | 10 | 12 = 8): PictureColor {
  // DOM typings lag the spec (no "pq", "hlg", "bt2020" values yet): compare as strings.
  const cs = init as { matrix?: string | null; transfer?: string | null; primaries?: string | null; fullRange?: boolean | null } | null | undefined;
  const matrix: Matrix = cs?.matrix === "bt2020-ncl" ? "bt2020" : cs?.matrix === "bt709" ? "bt709" : cs?.matrix ? "bt601" : bitDepth > 8 ? "bt2020" : "bt709";
  const transfer: Transfer = cs?.transfer === "pq" ? "pq" : cs?.transfer === "hlg" ? "hlg" : "sdr";
  return { matrix, transfer, wideGamut: cs?.primaries === "bt2020" || matrix === "bt2020", fullRange: !!cs?.fullRange, bitDepth };
}

/** FFmpeg AVColorSpace / AVColorTransferCharacteristic / AVColorPrimaries / AVColorRange numbers. */
export function colorFromFfmpeg(space: number, trc: number, primaries: number, range: number, bitDepth: 8 | 10 | 12): PictureColor {
  const matrix: Matrix = space === 9 || space === 10 ? "bt2020" : space === 1 ? "bt709" : space === 5 || space === 6 ? "bt601" : bitDepth > 8 ? "bt2020" : "bt709";
  const transfer: Transfer = trc === 16 ? "pq" : trc === 18 ? "hlg" : "sdr";
  return { matrix, transfer, wideGamut: primaries === 9, fullRange: range === 2, bitDepth };
}

// Kr, Kb per matrix
const K: Record<Matrix, [number, number]> = { bt601: [0.299, 0.114], bt709: [0.2126, 0.0722], bt2020: [0.2627, 0.0593] };

/**
 * 16 floats (std140-friendly, 4 vec4): yuvToRgb rows (3 x vec4, .w unused), then
 * [transfer (0 sdr, 1 pq, 2 hlg), source peak nits, target peak nits, gamut (1 = 2020 -> 709)].
 * Plus range: [yOffset, yScale, cScale, maxCode] in a 5th vec4 => 20 floats.
 */
export function colorUniforms(c: PictureColor, t: ToneMapOptions = {}): Float32Array {
  const [kr, kb] = K[c.matrix];
  const kg = 1 - kr - kb;
  const rows = [
    [1, 0, 2 - 2 * kr, 0],
    [1, (-(2 - 2 * kb) * kb) / kg, (-(2 - 2 * kr) * kr) / kg, 0],
    [1, 2 - 2 * kb, 0, 0],
  ];
  const max = (1 << c.bitDepth) - 1;
  // limited range: Y 16..235, C 16..240 (scaled for bit depth)
  const scale = 1 << (c.bitDepth - 8);
  const yOff = c.fullRange ? 0 : (16 * scale) / max;
  const yScale = c.fullRange ? 1 : max / (219 * scale);
  const cScale = c.fullRange ? 1 : max / (224 * scale);
  const transfer = t.disabled ? 0 : c.transfer === "pq" ? 1 : c.transfer === "hlg" ? 2 : 0;
  return new Float32Array([
    ...rows[0],
    ...rows[1],
    ...rows[2],
    transfer,
    c.masteringPeak ?? 1000,
    t.targetPeak ?? 250,
    c.wideGamut ? 1 : 0,
    yOff,
    yScale,
    cScale,
    max,
  ]);
}

/** Shared colour math in WGSL (WebGPU). `u` holds the 5 vec4 from colorUniforms. */
export const WGSL_COLOR = /* wgsl */ `
struct ColorU { r0: vec4f, r1: vec4f, r2: vec4f, p: vec4f, range: vec4f };

fn pq_eotf(e: vec3f) -> vec3f { // -> nits
  let m1 = 0.1593017578125; let m2 = 78.84375; let c1 = 0.8359375; let c2 = 18.8515625; let c3 = 18.6875;
  let ep = pow(max(e, vec3f(0.0)), vec3f(1.0 / m2));
  return 10000.0 * pow(max(ep - c1, vec3f(0.0)) / (c2 - c3 * ep), vec3f(1.0 / m1));
}
fn pq_oetf1(l: f32) -> f32 { // nits -> PQ
  let m1 = 0.1593017578125; let m2 = 78.84375; let c1 = 0.8359375; let c2 = 18.8515625; let c3 = 18.6875;
  let y = pow(max(l, 0.0) / 10000.0, m1);
  return pow((c1 + c2 * y) / (1.0 + c3 * y), m2);
}
fn pq_eotf1(e: f32) -> f32 {
  let m1 = 0.1593017578125; let m2 = 78.84375; let c1 = 0.8359375; let c2 = 18.8515625; let c3 = 18.6875;
  let ep = pow(max(e, 0.0), 1.0 / m2);
  return 10000.0 * pow(max(ep - c1, 0.0) / (c2 - c3 * ep), 1.0 / m1);
}
fn hlg_to_nits(e: vec3f) -> vec3f { // inverse OETF + OOTF for a 1000-nit display (gamma 1.2)
  let a = 0.17883277; let b = 0.28466892; let c = 0.55991073;
  let lo = e * e / 3.0;
  let hi = (exp((e - c) / a) + b) / 12.0;
  let s = select(hi, lo, e <= vec3f(0.5));
  let y = dot(s, vec3f(0.2627, 0.6780, 0.0593));
  return 1000.0 * s * pow(max(y, 1e-6), 0.2);
}
// ITU-R BT.2390 EETF in the PQ domain: source peak -> target peak, knee where the curve starts to bend.
fn bt2390(nits: f32, srcPeak: f32, dstPeak: f32) -> f32 {
  let pqS = pq_oetf1(srcPeak);
  let e1 = min(pq_oetf1(nits) / pqS, 1.0); // above the mastering peak: treat as the peak (BT.2390 is defined on 0..1)
  let maxL = pq_oetf1(dstPeak) / pqS;
  let ks = 1.5 * maxL - 0.5;
  var e2 = e1;
  if (e1 > ks) {
    let t = (e1 - ks) / (1.0 - ks);
    let t2 = t * t; let t3 = t2 * t;
    e2 = (2.0 * t3 - 3.0 * t2 + 1.0) * ks + (t3 - 2.0 * t2 + t) * (1.0 - ks) + (-2.0 * t3 + 3.0 * t2) * maxL;
  }
  return pq_eotf1(min(e2, 1.0) * pqS);
}
// normalised Y'CbCr (0..1) -> linear BT.709 RGB relative to SDR white (1.0 = 203 nits for HDR)
fn yuv_to_linear(yuv: vec3f, u: ColorU) -> vec3f {
  let y = (yuv.x - u.range.x) * u.range.y;
  let cb = (yuv.y - 0.5) * u.range.z;
  let cr = (yuv.z - 0.5) * u.range.z;
  let v = vec3f(y, cb, cr);
  let rgb = clamp(vec3f(dot(u.r0.xyz, v), dot(u.r1.xyz, v), dot(u.r2.xyz, v)), vec3f(0.0), vec3f(1.0));
  var lin: vec3f;
  if (u.p.x > 1.5) {
    lin = hlg_to_nits(rgb);
  } else if (u.p.x > 0.5) {
    lin = pq_eotf(rgb);
  } else {
    lin = pow(rgb, vec3f(2.4)); // SDR: BT.1886 display gamma
  }
  if (u.p.x > 0.5) {
    let m = max(max(lin.r, lin.g), lin.b);
    let mapped = bt2390(m, u.p.y, u.p.z);
    lin = lin * (mapped / max(m, 1e-4)) / 203.0;
  }
  if (u.p.w > 0.5) {
    lin = mat3x3f(vec3f(1.6605, -0.1246, -0.0182), vec3f(-0.5876, 1.1329, -0.1006), vec3f(-0.0728, -0.0083, 1.1187)) * lin;
  }
  return max(lin, vec3f(0.0));
}
fn srgb_oetf(l: vec3f) -> vec3f {
  let c = clamp(l, vec3f(0.0), vec3f(1.0));
  return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, 12.92 * c, c <= vec3f(0.0031308));
}
`;

/** Same maths in GLSL ES 3.00 (WebGL2 fallback). */
export const GLSL_COLOR = /* glsl */ `
uniform vec4 u_r0, u_r1, u_r2, u_p, u_range;
vec3 pq_eotf(vec3 e) {
  const float m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
  vec3 ep = pow(max(e, 0.0), vec3(1.0 / m2));
  return 10000.0 * pow(max(ep - c1, 0.0) / (c2 - c3 * ep), vec3(1.0 / m1));
}
float pq_oetf1(float l) {
  const float m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
  float y = pow(max(l, 0.0) / 10000.0, m1);
  return pow((c1 + c2 * y) / (1.0 + c3 * y), m2);
}
float pq_eotf1(float e) {
  const float m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
  float ep = pow(max(e, 0.0), 1.0 / m2);
  return 10000.0 * pow(max(ep - c1, 0.0) / (c2 - c3 * ep), 1.0 / m1);
}
vec3 hlg_to_nits(vec3 e) {
  const float a = 0.17883277, b = 0.28466892, c = 0.55991073;
  vec3 lo = e * e / 3.0;
  vec3 hi = (exp((e - c) / a) + b) / 12.0;
  vec3 s = mix(hi, lo, vec3(lessThanEqual(e, vec3(0.5))));
  float y = dot(s, vec3(0.2627, 0.6780, 0.0593));
  return 1000.0 * s * pow(max(y, 1e-6), 0.2);
}
float bt2390(float nits, float srcPeak, float dstPeak) {
  float pqS = pq_oetf1(srcPeak);
  float e1 = min(pq_oetf1(nits) / pqS, 1.0);
  float maxL = pq_oetf1(dstPeak) / pqS;
  float ks = 1.5 * maxL - 0.5;
  float e2 = e1;
  if (e1 > ks) {
    float t = (e1 - ks) / (1.0 - ks), t2 = t * t, t3 = t2 * t;
    e2 = (2.0 * t3 - 3.0 * t2 + 1.0) * ks + (t3 - 2.0 * t2 + t) * (1.0 - ks) + (-2.0 * t3 + 3.0 * t2) * maxL;
  }
  return pq_eotf1(min(e2, 1.0) * pqS);
}
vec3 yuv_to_linear(vec3 yuv) {
  vec3 v = vec3((yuv.x - u_range.x) * u_range.y, (yuv.y - 0.5) * u_range.z, (yuv.z - 0.5) * u_range.z);
  vec3 rgb = clamp(vec3(dot(u_r0.xyz, v), dot(u_r1.xyz, v), dot(u_r2.xyz, v)), 0.0, 1.0);
  vec3 lin = u_p.x > 1.5 ? hlg_to_nits(rgb) : u_p.x > 0.5 ? pq_eotf(rgb) : pow(rgb, vec3(2.4));
  if (u_p.x > 0.5) {
    float m = max(max(lin.r, lin.g), lin.b);
    lin = lin * (bt2390(m, u_p.y, u_p.z) / max(m, 1e-4)) / 203.0;
  }
  if (u_p.w > 0.5) lin = mat3(1.6605, -0.1246, -0.0182, -0.5876, 1.1329, -0.1006, -0.0728, -0.0083, 1.1187) * lin;
  return max(lin, 0.0);
}
vec3 srgb_oetf(vec3 l) {
  vec3 c = clamp(l, 0.0, 1.0);
  return mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, 12.92 * c, vec3(lessThanEqual(c, vec3(0.0031308))));
}
`;

// --- CPU reference of the shader maths (tests, and a fallback for single pixels) ------------------------------

const PQ = { m1: 0.1593017578125, m2: 78.84375, c1: 0.8359375, c2: 18.8515625, c3: 18.6875 };
const pqEotf = (e: number) => {
  const ep = Math.pow(Math.max(e, 0), 1 / PQ.m2);
  return 10000 * Math.pow(Math.max(ep - PQ.c1, 0) / (PQ.c2 - PQ.c3 * ep), 1 / PQ.m1);
};
const pqOetf = (l: number) => {
  const y = Math.pow(Math.max(l, 0) / 10000, PQ.m1);
  return Math.pow((PQ.c1 + PQ.c2 * y) / (1 + PQ.c3 * y), PQ.m2);
};
/** ITU-R BT.2390 EETF (same as the shaders). */
export function bt2390(nits: number, srcPeak: number, dstPeak: number): number {
  const pqS = pqOetf(srcPeak);
  const e1 = Math.min(pqOetf(nits) / pqS, 1);
  const maxL = pqOetf(dstPeak) / pqS;
  const ks = 1.5 * maxL - 0.5;
  let e2 = e1;
  if (e1 > ks) {
    const t = (e1 - ks) / (1 - ks);
    const t2 = t * t;
    const t3 = t2 * t;
    e2 = (2 * t3 - 3 * t2 + 1) * ks + (t3 - 2 * t2 + t) * (1 - ks) + (-2 * t3 + 3 * t2) * maxL;
  }
  return pqEotf(Math.min(e2, 1) * pqS);
}

/** One pixel through the renderer's pipeline: normalised Y'CbCr (code / max code) → sRGB-encoded 0..1. */
export function yuvToSrgbReference(yuv: [number, number, number], u: Float32Array): [number, number, number] {
  const [y0, cb0, cr0] = yuv;
  const y = (y0 - u[16]) * u[17];
  const cb = (cb0 - 0.5) * u[18];
  const cr = (cr0 - 0.5) * u[18];
  const row = (o: number) => Math.min(1, Math.max(0, u[o] * y + u[o + 1] * cb + u[o + 2] * cr));
  let rgb = [row(0), row(4), row(8)];
  const transfer = u[12];
  let lin: number[];
  if (transfer > 1.5) {
    const a = 0.17883277;
    const b = 0.28466892;
    const c = 0.55991073;
    const s = rgb.map((e) => (e <= 0.5 ? (e * e) / 3 : (Math.exp((e - c) / a) + b) / 12));
    const yl = 0.2627 * s[0] + 0.678 * s[1] + 0.0593 * s[2];
    lin = s.map((v) => 1000 * v * Math.pow(Math.max(yl, 1e-6), 0.2));
  } else if (transfer > 0.5) lin = rgb.map(pqEotf);
  else lin = rgb.map((v) => Math.pow(v, 2.4));
  if (transfer > 0.5) {
    const m = Math.max(...lin);
    const k = bt2390(m, u[13], u[14]) / Math.max(m, 1e-4) / 203;
    lin = lin.map((v) => v * k);
  }
  if (u[15] > 0.5) {
    const [r, g, bl] = lin;
    lin = [1.6605 * r - 0.5876 * g - 0.0728 * bl, -0.1246 * r + 1.1329 * g - 0.0083 * bl, -0.0182 * r - 0.1006 * g + 1.1187 * bl];
  }
  rgb = lin.map((v) => {
    const cc = Math.min(1, Math.max(0, v));
    return cc <= 0.0031308 ? 12.92 * cc : 1.055 * Math.pow(cc, 1 / 2.4) - 0.055;
  });
  return rgb as [number, number, number];
}
