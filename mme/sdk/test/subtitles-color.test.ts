/** Subtitle API (formats, forced/SDH detection, default pick, VTT parsing, styling) and HDR→SDR colour maths. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectForced, embeddedSubtitleTracks, externalSubtitleTrack, parseVttCues, pickSubtitleTrack, sniffFormat, styledHeader } from "../src/subtitle-tracks";
import { bt2390, colorFromFfmpeg, colorFromVideoColorSpace, colorUniforms, yuvToSrgbReference } from "../src/render/color";

test("subtitles: format sniffing", () => {
  assert.equal(sniffFormat("x.srt", "1\n00:00:01,000 --> 00:00:02,000\nHi"), "srt");
  assert.equal(sniffFormat("https://example.com/s?id=1", "﻿WEBVTT\n\n00:01.000 --> 00:02.000\nHi"), "vtt");
  assert.equal(sniffFormat("a.txt", "[Script Info]\nScriptType: v4.00+\n"), "ass");
  assert.equal(sniffFormat("a.ssa", "[Script Info]\nScriptType: v4.00\n"), "ssa");
  assert.equal(sniffFormat("movie.sup"), "pgs");
});

test("subtitles: forced and SDH detection, language normalisation, renderability", () => {
  const t = embeddedSubtitleTracks([
    { track: 0, codec: "subrip", lang: "eng", name: "English", forced: false },
    { track: 1, codec: "subrip", lang: "eng", name: "English (Forced)", forced: false },
    { track: 2, codec: "ass", lang: "jpn", name: "Signs & Songs", forced: false },
    { track: 3, codec: "hdmv_pgs_subtitle", lang: "fre", name: "SDH", forced: false },
    { track: 4, codec: "dvd_subtitle", lang: "ger", name: "", forced: true },
  ]);
  assert.deepEqual(t.map((x) => [x.id, x.format, x.lang, x.forced, x.sdh, x.renderable]), [
    ["emb:0", "srt", "en", false, false, true],
    ["emb:1", "srt", "en", true, false, true],
    ["emb:2", "ass", "ja", true, false, true],
    ["emb:3", "pgs", "fr", false, true, true],
    ["emb:4", "vobsub", "de", true, false, false],
  ]);
  assert.equal(detectForced({ name: "English" }, { cues: 40, filmSeconds: 7200 }), true, "40 cues in 2 h");
  assert.equal(detectForced({ name: "English" }, { cues: 1400, filmSeconds: 7200 }), false);
  const ext = externalSubtitleTrack({ id: "os-1", url: "https://example.com/a.vtt", lang: "es", label: "Español" });
  assert.equal(ext.format, "vtt");
  assert.equal(ext.source, "external");
});

test("subtitles: default pick by language, audio language and mode", () => {
  const tracks = [
    ...embeddedSubtitleTracks([
      { track: 0, codec: "subrip", lang: "eng", name: "English", forced: false },
      { track: 1, codec: "subrip", lang: "eng", name: "Forced", forced: true },
      { track: 2, codec: "subrip", lang: "eng", name: "English SDH", forced: false },
    ]),
    externalSubtitleTrack({ id: "x-fr", url: "https://example.com/f.srt", lang: "fr", label: "French" }),
  ];
  // English audio, English viewer: only the forced parts
  assert.equal(pickSubtitleTrack(tracks, { languages: ["en"], mode: "auto", audioLang: "eng" })?.id, "emb:1");
  // Japanese audio: full English subtitles, non-SDH first
  assert.equal(pickSubtitleTrack(tracks, { languages: ["en"], mode: "auto", audioLang: "jpn" })?.id, "emb:0");
  assert.equal(pickSubtitleTrack(tracks, { languages: ["en"], mode: "always", preferSdh: true })?.id, "emb:2");
  assert.equal(pickSubtitleTrack(tracks, { languages: ["fr", "en"], mode: "always" })?.id, "x-fr");
  assert.equal(pickSubtitleTrack(tracks, { languages: ["en"], mode: "off" }), null);
  assert.equal(pickSubtitleTrack(tracks, { languages: ["de"], mode: "always" }), null);
});

test("subtitles: VTT cue parsing and styled default header", () => {
  const cues = parseVttCues("WEBVTT\n\n00:00:01.500 --> 00:00:03.000 line:90%\nHello\nthere\n\n01:02.000 --> 01:04.250\nBye");
  assert.deepEqual(cues.map((c) => [c.start, c.end, c.text]), [[1.5, 3, "Hello\nthere"], [62, 64.25, "Bye"]]);
  const h = styledHeader("Style: Default,Liberation Sans,64,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3.2,1.2,2,96,96,64,1", { scale: 1.5, color: "#ffff00", marginV: 100, background: true });
  assert.equal(h, "Style: Default,Liberation Sans,96,&H0000FFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,3,3.2,1.2,2,96,96,100,1");
});

test("colour: FFmpeg / WebCodecs colour tags", () => {
  assert.deepEqual(colorFromFfmpeg(9, 16, 9, 1, 10), { matrix: "bt2020", transfer: "pq", wideGamut: true, fullRange: false, bitDepth: 10 });
  assert.equal(colorFromFfmpeg(1, 18, 1, 1, 10).transfer, "hlg");
  assert.equal(colorFromFfmpeg(5, 6, 5, 2, 8).matrix, "bt601");
  assert.equal(colorFromVideoColorSpace({ matrix: "bt709", transfer: "bt709", primaries: "bt709", fullRange: false }).matrix, "bt709");
  assert.equal(colorFromVideoColorSpace({ matrix: "bt2020-ncl", transfer: "pq", primaries: "bt2020" } as VideoColorSpaceInit, 10).transfer, "pq");
});

test("colour: SDR BT.709 limited range — black, white, grey", () => {
  const u = colorUniforms(colorFromFfmpeg(1, 1, 1, 1, 8));
  const n = (c: number) => c / 255;
  const near = (a: number[], b: number[], tol = 0.01) => a.every((x, i) => Math.abs(x - b[i]) <= tol);
  assert.ok(near(yuvToSrgbReference([n(16), n(128), n(128)], u), [0, 0, 0]));
  assert.ok(near(yuvToSrgbReference([n(235), n(128), n(128)], u), [1, 1, 1]));
  // BT.709 red (Y'=63, Cb=102, Cr=240 in 8-bit limited range) → pure red
  const red = yuvToSrgbReference([n(63), n(102), n(240)], u);
  assert.ok(red[0] > 0.97 && red[1] < 0.05 && red[2] < 0.05, JSON.stringify(red));
});

test("colour: HDR10 (PQ, BT.2020) tone mapping to SDR", () => {
  const u = colorUniforms(colorFromFfmpeg(9, 16, 9, 1, 10));
  const max = 1023;
  const pqCode = (nits: number) => {
    const m1 = 0.1593017578125, m2 = 78.84375, c1 = 0.8359375, c2 = 18.8515625, c3 = 18.6875;
    const y = Math.pow(nits / 10000, m1);
    const e = Math.pow((c1 + c2 * y) / (1 + c3 * y), m2);
    return (64 + e * 876) / max; // 10-bit limited range
  };
  const grey = (nits: number) => yuvToSrgbReference([pqCode(nits), 512 / max, 512 / max], u)[0];
  // monotonic, highlights compressed but not clipped below the peak, black stays black
  const levels = [0, 1, 10, 50, 100, 203, 400, 1000].map(grey);
  for (let i = 1; i < levels.length; i++) assert.ok(levels[i] >= levels[i - 1] - 1e-9, `monotonic at ${i}: ${levels}`);
  assert.ok(levels[0] < 0.01);
  assert.ok(levels[5] > 0.9, `reference white near SDR white: ${levels[5]}`);
  assert.ok(levels[7] >= 0.999, "mastering peak reaches white");
  // BT.2390 keeps values below the knee untouched and never exceeds the target
  assert.ok(Math.abs(bt2390(50, 1000, 250) - 50) < 0.5);
  assert.ok(bt2390(4000, 1000, 250) <= 250.01);
  // neutral greys stay neutral through the gamut conversion
  const g = yuvToSrgbReference([pqCode(100), 512 / max, 512 / max], u);
  assert.ok(Math.abs(g[0] - g[1]) < 0.01 && Math.abs(g[1] - g[2]) < 0.01, JSON.stringify(g));
});

test("colour: HLG converts with the 1000-nit OOTF", () => {
  const u = colorUniforms(colorFromFfmpeg(9, 18, 9, 1, 10));
  const white = yuvToSrgbReference([(64 + 0.75 * 876) / 1023, 0.5, 0.5], u); // HLG 75% = reference white
  assert.ok(white[0] > 0.85 && white[0] <= 1, JSON.stringify(white));
});
