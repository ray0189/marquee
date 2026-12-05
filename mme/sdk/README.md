# @marquee/mme — Marquee Media Engine SDK

A framework-independent browser media engine. Give it a URL (HTTP range requests) or a `Blob`, get back something a
plain `<video>` plays, with the browser's hardware decoder doing the heavy lifting wherever it can.

> Alpha (`0.1.0-alpha.2`), developed in the public Marquee repository; not published to npm yet. Licence: MIT;
> third-party components and the licence audit are in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

## Decode order

1. **Native hardware path.** The video track is copied untouched into fragmented MP4 and played through MediaSource
   (ManagedMediaSource on iPhone), so the device's hardware decoder decodes it. Audio is copied, or converted to AAC
   (FLAC where there's no AAC encoder) when the browser can't play it (AC-3, E-AC-3, DTS, TrueHD, …).
2. **WebCodecs.** If the browser can't play the video track through MediaSource but its `VideoDecoder` can decode it,
   frames are decoded with WebCodecs (hardware preferred) and re-encoded to H.264 by the device's encoder.
3. **On-demand software decoding.** FFmpeg compiled to WebAssembly (libav.js), in four modules loaded only when a file
   needs them: containers (AVI, VOB/MPEG-PS, MPEG-TS, ASF/WMV, FLV, RealMedia, …), legacy video (MPEG-1/2, MPEG-4
   ASP, VC-1/WMV, H.263, Theora, VP8, …), modern video in software (H.264, HEVC, VP9, AV1 via dav1d) and extra audio
   (MP2, DTS, WMA, Vorbis, Cook, …). Decoded frames are re-encoded to H.264 by the device's (hardware) encoder.

Every path ends in the same MediaSource lanes, so the `<video>` element, its controls, seeking, A/V sync and buffering
behave the same whatever the file is.

## Quick start

```ts
import { MmeSession } from "@marquee/mme/session";

const session = await MmeSession.open(url, /* start at */ 0, /* preferred audio language */ "en");
session.onError = (e) => fallBackToSomethingElse(e); // after its own recovery attempts
video.src = session.url;
session.bind(video);
// later
await session.switchAudio(1);
session.destroy();
```

`MmeSession.open` throws `MmeUnsupported` when the file can't be played on this device by any path (then use a
server-side transcode). `session.backend` is `"mediabunny"` (fast path) or `"libav"` (FFmpeg);
`session.transcode` says whether video is being re-encoded, and from what.

## Modules

| Import | What |
| --- | --- |
| `@marquee/mme` | everything below, re-exported |
| `@marquee/mme/session` | `MmeSession` |
| `@marquee/mme/capabilities` | `getCapabilityProfile()` (one cached profile, below), `probeDecode()`, `getEngineCaps()` |
| `@marquee/mme/preferences` | typed per-device preferences with server defaults (below) |
| `@marquee/mme/subtitle-tracks` | `SubtitleController`, `pickSubtitleTrack()`: the subtitle API for player UIs (below) |
| `@marquee/mme/playback-stats` | `getPlaybackStats(video, session)`: diagnostics snapshot for an Advanced panel |
| `@marquee/mme/downmix` | multichannel → stereo mixer (BS.775) and its mediabunny `process` adapter |
| `@marquee/mme/subtitle-overlay` | `SubtitleOverlay`: ASS/SSA (libass), SRT/WebVTT, PGS over any `<video>` |
| `@marquee/mme/subtitles` | fetch, convert (SRT/ASS/VTT → VTT) and retime subtitle files |
| `@marquee/mme/render/presenter` | `createPresenter()`: WebGPU → WebGL2 → 2D, YUV + HDR→SDR tone mapping |
| `@marquee/mme/render/color` | colour descriptions and the shared tone-mapping maths |
| `@marquee/mme/diagnostics` | `diagnostics.attach(video)`, `snapshot()`, overlay (Alt+Shift+D) |
| `@marquee/mme/flags` | `mmeEnabled()`, `setMme()` and the diagnostics flag |
| `@marquee/mme/core` | the Rust/WASM core (planner, recovery, codec strings, SPS colour, PGS, subtitles, stats) |

### Preferences (engine, buffering, decoding, HDR, downmix, diagnostics)

```ts
import { getPreferences, setPreference, setServerDefaults, describePreferences, onPreferencesChange, PREFERENCE_CHOICES } from "@marquee/mme/preferences";

setServerDefaults(await fetch("/api/…/playback-defaults").then((r) => r.json())); // optional; unknown keys ignored
getPreferences();            // { engine, buffering, bufferSeconds, hardwareAcceleration, softwareDecode, hdrToSdr, downmix, diagnostics }
describePreferences();       // each value with its source: "default" | "server" | "device" | "url"
setPreference("buffering", "long");   // saved on this device; null/undefined forgets it
onPreferencesChange((p) => render(p));
```

| Key | Values (default first) | Effect |
| --- | --- | --- |
| `engine` | `auto` · `mme` · `legacy` | which engine converts files; `auto` = build/server default. `?mme=1` / `?mme=0` still work |
| `buffering` | `auto` · `data-saver` · `balanced` · `long` | memory/time budget ×1 / ×0.5 / ×1 / ×2 (time; bytes stay under browser quotas) |
| `bufferSeconds` | `null` · 10…3600 | cap on seconds ahead (null: from the device budget) |
| `hardwareAcceleration` | `auto` · `prefer-hardware` · `prefer-software` | WebCodecs hint on the re-encode path |
| `softwareDecode` | `auto` · `always` · `never` | force the FFmpeg path / refuse files that need software decoding |
| `hdrToSdr` | `auto` · `always` · `never` | `always`: tone map HDR on SDR displays on the device; `never`: no tone mapping |
| `downmix` | `auto` · `normalize` · `with-lfe` · `off` | stereo mix of converted audio (limiter / normalised / LFE at −3 dB / no protection) |
| `diagnostics` | `false` · `true` | diagnostics overlay and worker tracing (`?mme_diag=1`) |

Changes apply to the next session opened (a running session keeps its budget).

### Capability profile

```ts
const caps = await getCapabilityProfile();   // cached per page; { refresh: true } re-probes
// { maxRes, hdr, dv, h264, hevc, vp9, av1, ac3, eac3, dts, truehd, flac, aac, opus, mse, mms, wcodecs,
//   cores, memGB, downlinkMbps, measuredMbps, probeMs }
caps.hevc;  // { mse, webcodecs, hardware, smooth }   caps.truehd; // { native, engine }
```

`measuredMbps` is real throughput MME measured on this device in the last hour; `downlinkMbps` is the browser's
hint (Chromium caps it at 10). `memGB` is `navigator.deviceMemory` (null on Safari/Firefox).

### Subtitles (for a settings UI)

```ts
import { SubtitleController, pickSubtitleTrack } from "@marquee/mme/subtitle-tracks";

const subs = new SubtitleController(video, session);       // session: MmeSession or null
subs.addExternal({ id: "os:123", url, lang: "en", label: "English" }); // SRT / WebVTT / ASS / SSA (sniffed)
const tracks = subs.tracks();   // [{ id, source, format, lang, label, forced, sdh, renderable, index?, url? }]
const pick = pickSubtitleTrack(tracks, { languages: ["en"], mode: "auto", audioLang: session.audios[session.audioIndex]?.lang });
await subs.select(pick?.id ?? null);                          // null = off
subs.setOffset(-0.4);                                         // seconds, instant
await subs.setStyle({ scale: 1.2, color: "#ffffff", background: true, marginV: 80 }); // text formats
subs.destroy();
```

`mode`: `off`, `forced` (forced tracks only), `always`, `auto` (full subtitles when the audio isn't in one of the
viewer's languages, else forced parts if there are any). Forced detection: container flag (when the demuxer
exposes it), else the name ("Forced", "Signs & Songs", "Foreign", …), else a sparse cue count (`detectForced`).
Embedded tracks are only read on the FFmpeg path (`session.backend === "libav"`); see MME-LIMITATIONS.md.

### Diagnostics snapshot

```ts
import { getPlaybackStats } from "@marquee/mme/playback-stats";
const s = getPlaybackStats(video, session); // engine path, codecs, decoder, bitrate, throughput, buffered s/MB per
                                            // lane, pipeline speed, dropped frames, recoveries, audio mix, heap
```

### Embedded subtitles (low level)

```ts
const s = await MmeSession.open(url, 0, "en", { backend: "libav" }); // the FFmpeg path reads subtitle streams
const overlay = new SubtitleOverlay(video, { fonts: s.fonts });        // Matroska font attachments
s.onSubtitle = (p) => p.track === picked && overlay.push(p);
await overlay.setTrack(s.subtitleTracks[picked]);
s.subtitlesSoFar(picked).forEach((p) => overlay.push(p));
overlay.setTimeOffset(0.5); // sync nudge
```

### Rendering decoded pictures yourself

```ts
const presenter = await createPresenter(canvas); // "webgpu" | "webgl2" | "2d"
presenter.drawYuv({ width, height, planes: [y, u, v], chroma: [1, 1], color: { matrix: "bt2020", transfer: "pq", wideGamut: true, fullRange: false, bitDepth: 10 } });
presenter.drawFrame(videoFrame); // zero-copy (WebGPU)
```

## Bundling

- ES-module workers (`worker: { format: "es" }` in Vite).
- Alias `rvfc-polyfill` to `src/shims/rvfc-polyfill.ts` (it is GPL-3.0; see the licence audit).
- Don't pre-bundle `jassub` (it locates its worker/WASM with `new URL(…, import.meta.url)`); do pre-bundle its
  CommonJS dependencies.
- `mediabunny`, `@mediabunny/*` and `jassub` are dependencies; WASM files are emitted as assets and fetched on demand.

## Building and testing

Inside the Marquee repository the SDK uses the app's `node_modules` (no second install):

```bash
cd web && npm run typecheck:mme   # tsc against mme/sdk (web/tsconfig.mme.json)
cd web && npm run test:mme        # node --test, bundled with esbuild (mme/sdk/test/*.test.ts)
cd web && npm run build:wasm      # Rust core -> src/wasm (wasm-pack)
node mme/bench/check-lazy-chunks.mjs web/dist   # codec chunks stay on-demand in a build
```

Standalone (own install): `npm install && npm run typecheck && npm run build`; tests with
`MME_NODE_MODULES=$PWD/node_modules node test/run.mjs` (needs `esbuild`, which Vite installs).

```bash
npm run build                 # dist/ (one ES module per entry) + types
../core: cargo test           # Rust core tests
../codecs/build.sh            # rebuild the FFmpeg modules (Emscripten 6.0.5, libav.js 6.11.9)
```
