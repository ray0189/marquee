# @marquee/mme — Marquee Media Engine SDK

A framework-independent browser media engine. Give it a URL (HTTP range requests) or a `Blob`, get back something a
plain `<video>` plays, with the browser's hardware decoder doing the heavy lifting wherever it can.

> Private alpha (`0.1.0-alpha.2`). Not published to npm. Licence: MIT; third-party components and the licence audit
> are in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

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
| `@marquee/mme/capabilities` | `probeDecode()` (hardware decode, smooth, power-efficient), `getEngineCaps()` |
| `@marquee/mme/subtitle-overlay` | `SubtitleOverlay`: ASS/SSA (libass), SRT/WebVTT, PGS over any `<video>` |
| `@marquee/mme/subtitles` | fetch, convert (SRT/ASS/VTT → VTT) and retime subtitle files |
| `@marquee/mme/render/presenter` | `createPresenter()`: WebGPU → WebGL2 → 2D, YUV + HDR→SDR tone mapping |
| `@marquee/mme/render/color` | colour descriptions and the shared tone-mapping maths |
| `@marquee/mme/diagnostics` | `diagnostics.attach(video)`, `snapshot()`, overlay (Alt+Shift+D) |
| `@marquee/mme/flags` | `mmeEnabled()`, `setMme()` and the diagnostics flag |
| `@marquee/mme/core` | the Rust/WASM core (planner, recovery, codec strings, SPS colour, PGS, subtitles, stats) |

### Embedded subtitles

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

## Building

```bash
npm run build                 # dist/ (one ES module per entry) + types
../core: cargo test           # Rust core tests
../codecs/build.sh            # rebuild the FFmpeg modules (Emscripten 6.0.5, libav.js 6.11.9)
```
