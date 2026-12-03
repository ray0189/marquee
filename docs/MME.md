# Marquee Media Engine (MME) · v0.1.0-alpha.2

> **Private alpha.** Lives only in the private `ray0189/marquee-mme` repository (branch `mme/alpha`). Nothing here is
> merged, published or released to the public `ray0189/marquee` until explicitly approved.

MME is a framework-independent browser media engine ([`mme/sdk`](../mme/sdk/README.md)) with a Rust/WASM core
([`mme/core`](../mme/core)) and on-demand FFmpeg modules ([`mme/codecs`](../mme/codecs/README.md)). In Marquee it
replaces the browser-side remux **when switched on** and keeps every existing path as a fallback:

```
direct play ──▶ MME fast path ──▶ MME FFmpeg path ──▶ legacy remux ──▶ TorBox transcode (HLS)
               (copy, hardware)   (any container/codec,            (MME can't
                                   decode + re-encode on device)    start)
```

The player UI is unchanged. MME is **off by default**. See [MME-LIMITATIONS.md](MME-LIMITATIONS.md) for what doesn't
work yet and [MME-BENCHMARKS.md](MME-BENCHMARKS.md) for measurements.

## Turning it on

| How | Effect |
| --- | --- |
| `?mme=1` / `?mme=0` on any page | turn the engine on / off on this device (remembered) |
| Alt+Shift+D, or `?mme_diag=1` | diagnostics overlay (also holds the engine toggle; worker tracing) |
| `window.__mme` in the console | `enable()`, `snapshot()`, `showDiagnostics()` |
| `VITE_MME_DEFAULT=1` at build time | engine on by default (alpha builds only) |

## Decode priority

1. **Native hardware.** If the browser can play the video codec through MediaSource, packets are copied untouched
   (no decode in MME): the device's hardware decoder does the work. 4K60 HEVC Main10 plays this way.
2. **WebCodecs.** If MediaSource can't take the codec but `VideoDecoder` can (hardware preferred), frames are decoded
   with WebCodecs and re-encoded to H.264 by the device's encoder (`hardwareAcceleration: "prefer-hardware"`).
3. **Software, on demand.** Otherwise FFmpeg in WebAssembly: `mme-video-legacy` (MPEG-1/2, MPEG-4 ASP, VC-1/WMV,
   H.263/FLV1, Theora, VP8, RealVideo, …) or `mme-video-modern` (H.264, HEVC, VP9, AV1/dav1d), then the same H.264
   re-encode. Each module is a separate 1.6–3.6 MB file fetched only when a file needs it.

Audio: copied when the browser plays it (AAC, MP3, Opus, FLAC), else decoded (mediabunny's FFmpeg-based AC-3/E-AC-3,
DTS and TrueHD decoders on the fast path; `mme-audio` on the FFmpeg path: MP2, DTS, WMA, Vorbis, Cook, ALAC, PCM, …)
and encoded to AAC, or FLAC where there is no AAC encoder, mixed down to stereo. Dolby Atmos and DTS:X object
rendering are out of scope (the channel bed plays).

## Architecture

```
main thread (MmeSession)                         pipeline worker (one, kept warm and reused)
────────────────────────                         ─────────────────────────────────────────────
MediaSource / ManagedMediaSource                 fast path: mediabunny demux (MP4/MOV, MKV/WebM, Ogg, TS, …)
 ├─ video SourceBuffer ◀── fMP4 chunks ──────────  video: packets copied → fMP4
 └─ audio SourceBuffer ◀── fMP4 chunks ──────────  audio: copy or decode → AAC/FLAC
pacing tick (Rust planner) ──── pace / ack ──▶    credit-based flow control (8 MB in flight, 4 MB on mobile)
gap jumping, stall watchdog                      FFmpeg path (libav-backend.ts): one demux pass feeds all lanes
recovery policy (Rust)                            video: copy │ WebCodecs decode │ FFmpeg decode
subtitle packets ◀──────────── sub ───────────      → HDR? GPU tone map (WebGPU/WebGL2 on OffscreenCanvas)
                                                    → H.264 encoder (WebCodecs, hardware) → fMP4
SubtitleOverlay (optional)                        audio: FFmpeg decode → AAC/FLAC → fMP4
 ├─ ASS/SSA, SRT, WebVTT → libass (JASSUB)        subtitles: packets forwarded as read
 └─ PGS → Rust decoder → canvas                  HTTP range reader: 1 MiB chunks, 48 MiB LRU, retries
```

- **Rust/WASM core** (`mme/core`, 33 tests): buffer planner (bitrate × per-device memory budget: phone 80 MB, tablet
  100 MB, TV 90 MB, desktop 120 MB, under Chrome's ~150 MB video quota), lane pacing and A/V skew limits, gap jumping,
  recovery policy, RFC 6381 codec strings with level limits, H.264/HEVC SPS colour parsing (for containers without
  colour tags), PGS decoder, SRT/ASS/VTT conversion and retiming, frame-pacing statistics.
- **A/V sync.** Separate audio and video SourceBuffers; the browser keeps them in sync, the planner keeps the lanes
  within 30 s of each other. On the FFmpeg path both lanes come from one demux pass, timestamps rebased to the
  container's start time, with monotonic frame times synthesised where the container has none (AVI).
- **Seeking.** Inside the buffer: instant. Outside: lanes restart at the nearest key frame (FFmpeg path: demuxer seek,
  or reopen for the start of the file; byte-position fallback). Only the latest target of a burst is used.
- **Recovery.** Network errors retry the failing lane with backoff; append, stall and decoder errors restart the
  session at the same second; repeated failures hand over to the player's fallback ladder.
- **HDR.** Native path: the browser handles HDR (on HDR displays it shows real HDR). FFmpeg path: HDR10/HLG sources
  are tone mapped on the GPU (ITU-R BT.2390, BT.2020 → BT.709) before the 8-bit H.264 re-encode.
- **Subtitles.** External: fetched once, converted and retimed on the device. Embedded (FFmpeg path): forwarded as
  packets; `SubtitleOverlay` renders ASS/SSA with libass (styles, positioning, animation, embedded fonts), SRT/WebVTT
  through the same renderer, PGS with the Rust decoder.
- **Resources.** One worker reused across plays; codec modules fetched on demand; diagnostics samplers run only
  when MME or the overlay is on; the main thread only appends (demux, decode, encode and mux are in the worker).

## Files

| Path | What |
| --- | --- |
| `mme/core/` | Rust crate (`cargo test`; `npm run build:wasm` in `web/` builds it into the SDK) |
| `mme/sdk/` | the SDK: `session.ts`, `pipeline.worker.ts`, `libav-backend.ts`, `subtitle-overlay.ts`, `render/`, … |
| `mme/codecs/` | FFmpeg module configs, the libav.js patch and `build.sh` |
| `mme/bench/` | media generators (`make-media.sh`, `make-pgs.py`), process sampler, report script, results |
| `web/src/bench/`, `web/bench.html` | benchmark and test page (dev builds only) |

App changes outside the SDK are small and gated: `lib/plan.ts` opens MME first when it's on; `components/Player.tsx`
attaches diagnostics, uses on-device subtitle retiming when MME is on, and restarts a start-up that was interrupted;
`lib/remux.ts` and `lib/device.ts` re-export shared helpers from the SDK; `main.tsx` installs the diagnostics hotkey;
`vite.config.ts` and `tsconfig.json` wire the SDK in; `deploy/Dockerfile.web` copies `mme/sdk` into the build.

## Building and testing

```bash
cd mme/core && cargo test                       # Rust core
cd web && npm run build:wasm                    # Rust → WASM into the SDK
cd web && npm run build                         # app (the WASM and codec modules are committed: Docker needs no toolchain)
mme/codecs/build.sh                             # rebuild the FFmpeg modules (downloads Emscripten etc. into .build/)
mme/bench/make-media.sh                         # synthetic test clips (git-ignored)
cd web && npm run dev                           # then http://localhost:5173/bench.html
```

`bench.html` (keep the window visible; `?bg=1` keeps playback going in a background window for functional tests)
offers `__mmeBench.runAll()`, `recoveryTest()`, `switchTest()`, `subtitleTest()`, `renderTest()` and a WebCodecs
decode test; results save to `mme/bench/results/` through the dev server.
