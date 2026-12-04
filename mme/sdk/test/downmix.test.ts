/**
 * Downmix: synthetic multichannel PCM where every channel carries its own sine; Goertzel measures how much of each
 * channel reaches the left and right outputs. Covers the TypeScript mixer, the WASM mixer (parity), the
 * mediabunny adapter (timestamps, frame count, sample rate), and documents the bug in the mixer it replaces.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AudioSample } from "mediabunny";
// @ts-expect-error internal module, aliased by run.mjs
import { AudioResampler } from "mediabunny-internal-resample";
import { initCoreFromBytes } from "../src/core";
import { createDownmixer, defaultLayoutMask, JsDownmixer, LAYOUT, layoutName, stereoProcess, type DownmixProtect } from "../src/downmix";

const SR = 48000;
const N = 4800; // 100 ms: every test frequency completes whole cycles
const F = [500, 700, 1000, 60, 1300, 1700, 2100, 2500];

function goertzel(x: ArrayLike<number>, freq: number, from = 0, len = x.length - from): number {
  const w = (2 * Math.PI * freq) / SR;
  const coeff = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  for (let i = from; i < from + len; i++) {
    const s = x[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return (2 * Math.sqrt(s1 * s1 + s2 * s2 - coeff * s1 * s2)) / len;
}

function tones(freqs: number[], amp: number): Float32Array {
  const v = new Float32Array(freqs.length * N);
  freqs.forEach((f, c) => {
    for (let i = 0; i < N; i++) v[c * N + i] = amp * Math.sin((2 * Math.PI * f * i) / SR);
  });
  return v;
}

const near = (a: number, b: number, tol = 0.005) => Math.abs(a - b) <= tol;
const core = await initCoreFromBytes(readFileSync(process.env.MME_WASM!));

for (const impl of ["js", "wasm"] as const) {
  test(`${impl}: 5.1(side) — centre at −3 dB in both channels, LFE omitted, surrounds on their side`, () => {
    const d = createDownmixer({ codec: "ac3", channels: 6, sampleRate: SR, protect: "none" }, { impl });
    assert.equal(d.impl, impl);
    assert.equal(d.layout, "5.1(side)");
    const out = d.process(tones(F.slice(0, 6), 0.2), N);
    const L = (f: number) => goertzel(out, f, 0, N);
    const R = (f: number) => goertzel(out, f, N, N);
    assert.ok(near(L(500), 0.2) && R(500) < 0.002, "FL");
    assert.ok(near(R(700), 0.2) && L(700) < 0.002, "FR");
    assert.ok(near(L(1000), 0.2 * Math.SQRT1_2) && near(R(1000), 0.2 * Math.SQRT1_2), `FC ${L(1000)} ${R(1000)}`);
    assert.ok(L(60) < 0.002 && R(60) < 0.002, "LFE omitted");
    assert.ok(near(L(1300), 0.1414) && R(1300) < 0.002, "SL");
    assert.ok(near(R(1700), 0.1414) && L(1700) < 0.002, "SR");
    d.free();
  });

  test(`${impl}: dialogue (centre) present in both outputs for 3.0, 5.0, 5.1, 6.1, 7.1 from every decoder`, () => {
    const cases: [string, number][] = [["dts", 3], ["dts", 5], ["aac", 5], ["ac3", 6], ["eac3", 6], ["aac", 6], ["flac", 6], ["dts", 7], ["truehd", 8], ["eac3", 8], ["dtshd", 8], ["aac", 8], ["flac", 8]];
    for (const [codec, n] of cases) {
      const d = createDownmixer({ codec, channels: n, sampleRate: SR, protect: "limiter" }, { impl });
      const freqs = F.slice(0, n);
      freqs[2] = 1000; // channel 2 is the centre in every one of these layouts
      const out = d.process(tones(freqs, 0.15), N);
      for (const [name, from] of [["L", 0], ["R", N]] as const) {
        const e = goertzel(out, 1000, from, N);
        assert.ok(near(e, 0.15 * Math.SQRT1_2, 0.004), `${codec} ${n}ch (${d.layout}) ${name}: centre ${e.toFixed(4)}`);
      }
      d.free();
    }
  });

  test(`${impl}: limiter keeps peaks under 0.98 with every channel at full scale`, () => {
    const v = new Float32Array(8 * N);
    for (let c = 0; c < 8; c++) for (let i = 0; i < N; i++) v[c * N + i] = 0.95 * Math.sin((2 * Math.PI * 1000 * i) / SR);
    const d = createDownmixer({ codec: "truehd", channels: 8, sampleRate: SR }, { impl });
    const out = d.process(v, N);
    const peak = out.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
    assert.ok(peak <= 0.98 + 1e-6, `peak ${peak}`);
    assert.ok(d.maxReductionDb() > 6);
    d.free();
  });
}

test("wasm and js mixers give the same samples (all layouts, all protection modes)", () => {
  for (const protect of ["limiter", "normalize", "none"] as DownmixProtect[]) {
    for (const [codec, n] of [["ac3", 6], ["truehd", 8], ["dts", 7], ["flac", 4], ["aac", 8], ["dts", 3], ["aac", 1], ["dts", 12]] as [string, number][]) {
      const input = tones([...F, ...F].slice(0, n), 0.6);
      const a = createDownmixer({ codec, channels: n, sampleRate: SR, protect }, { impl: "js" });
      const b = createDownmixer({ codec, channels: n, sampleRate: SR, protect }, { impl: "wasm" });
      assert.equal(a.layout, b.layout, `${codec} ${n}`);
      assert.equal(a.mask, b.mask);
      assert.deepEqual([...a.coefficients()].map((x) => x.toFixed(6)), [...b.coefficients()].map((x) => x.toFixed(6)));
      const x = a.process(input, N);
      const y = b.process(input, N);
      let worst = 0;
      for (let i = 0; i < x.length; i++) worst = Math.max(worst, Math.abs(x[i] - y[i]));
      assert.ok(worst < 1e-5, `${codec} ${n}ch ${protect}: max diff ${worst}`);
      b.free();
    }
  }
});

test("layout tables per codec (how each decoder's channel count is read)", () => {
  assert.equal(layoutName(defaultLayoutMask("ac3", 6)), "5.1(side)");
  assert.equal(layoutName(defaultLayoutMask("eac3", 8)), "7.1");
  assert.equal(layoutName(defaultLayoutMask("dts", 6)), "5.1(side)");
  assert.equal(layoutName(defaultLayoutMask("dts", 7)), "6.1");
  assert.equal(layoutName(defaultLayoutMask("dtshd", 8)), "7.1");
  assert.equal(layoutName(defaultLayoutMask("truehd", 8)), "7.1");
  assert.equal(layoutName(defaultLayoutMask("aac", 6)), "5.1");
  assert.equal(layoutName(defaultLayoutMask("aac", 8)), "7.1(wide)");
  assert.equal(layoutName(defaultLayoutMask("flac", 4)), "quad");
  assert.equal(layoutName(defaultLayoutMask("flac", 6)), "5.1");
  for (const [codec, n] of [["ac3", 6], ["truehd", 8], ["flac", 4], ["aac", 8]] as [string, number][]) {
    assert.equal(core.default_channel_layout(codec, n), defaultLayoutMask(codec, n), `${codec} ${n}`);
  }
  // a mask reported by the decoder (libav.js frames) wins over the count default
  const d = new JsDownmixer({ codec: "dts", channels: 6, mask: LAYOUT["5.1"], sampleRate: SR });
  assert.equal(d.layout, "5.1");
});

test("mediabunny adapter: stereo out, same timestamp, frame count and sample rate (A/V sync untouched)", () => {
  const proc = stereoProcess(AudioSample, { codec: "truehd" });
  const planar = tones(F, 0.2);
  const s = new AudioSample({ data: planar, format: "f32-planar", numberOfChannels: 8, sampleRate: SR, timestamp: 1234.5 });
  const out = proc(s);
  assert.equal(out.numberOfChannels, 2);
  assert.equal(out.numberOfFrames, N);
  assert.equal(out.sampleRate, SR);
  assert.equal(out.timestamp, 1234.5);
  const l = new Float32Array(N);
  out.copyTo(l, { planeIndex: 0, format: "f32-planar" });
  assert.ok(near(goertzel(l, 1000), 0.1414), "centre in left");
  // stereo passes through untouched (same object)
  const st = new AudioSample({ data: tones(F.slice(0, 2), 0.2), format: "f32-planar", numberOfChannels: 2, sampleRate: 44100, timestamp: 3 });
  assert.equal(proc(st), st);
  // FLAC path: interleaved s16 out
  const p16 = stereoProcess(AudioSample, { codec: "dts", outFormat: "s16" });
  const o16 = p16(new AudioSample({ data: tones(F.slice(0, 6), 0.2), format: "f32-planar", numberOfChannels: 6, sampleRate: SR, timestamp: 7 }));
  assert.equal(o16.format, "s16");
  assert.equal(o16.timestamp, 7);
  out.close();
  o16.close();
  proc.dispose();
});

test("regression: mediabunny's own mixer drops the centre of 7.1 (the dialogue bug this module fixes)", async () => {
  let mixed: Float32Array | null = null;
  const r = new AudioResampler({
    targetSampleRate: SR,
    targetNumberOfChannels: 2,
    onSample: (s: AudioSample) => {
      mixed = new Float32Array(s.numberOfFrames * 2);
      s.copyTo(mixed, { planeIndex: 0, format: "f32" });
      s.close();
    },
  });
  const freqs = F.slice();
  const input = new AudioSample({ data: tones(freqs, 0.2), format: "f32-planar", numberOfChannels: 8, sampleRate: SR, timestamp: 0 });
  await r.add(input);
  input.close();
  await r.finalize();
  assert.ok(mixed, "resampler produced output");
  const left = new Float32Array(N);
  for (let i = 0; i < N; i++) left[i] = mixed![i * 2];
  assert.ok(near(goertzel(left, 500), 0.2), "front left kept");
  assert.ok(goertzel(left, 1000) < 0.002, "centre (dialogue) lost by the old mixer");
});
