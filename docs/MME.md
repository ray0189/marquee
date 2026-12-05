# Marquee Media Engine (MME) · v0.1.0-alpha.2

> **Alpha.** Developed in the public Marquee repository; off by default (see below). Not published to npm.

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
| `?mme=1` / `?mme=0` on any page | turn the engine on / off on this device (remembered; preference `engine`) |
| `setServerDefaults({ engine: "mme", … })` | app/server defaults for every preference (`mme/sdk/src/preferences.ts`) |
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
and encoded to AAC, or FLAC where there is no AAC encoder, mixed down to stereo by MME's own layout-aware mixer (see
"Audio channel layouts"). Dolby Atmos and DTS:X object rendering are out of scope (the channel bed plays).

## Architecture

```
main thread (MmeSession)                         pipeline worker (one, kept warm and reused)
────────────────────────                         ─────────────────────────────────────────────
MediaSource / ManagedMediaSource                 fast path: mediabunny demux (MP4/MOV, MKV/WebM, Ogg, TS, …)
 ├─ video SourceBuffer ◀── fMP4 chunks ──────────  video: packets copied → fMP4
 └─ audio SourceBuffer ◀── fMP4 chunks ──────────  audio: copy or decode → AAC/FLAC
pacing tick (Rust planner) ──── pace / ack ──▶    credit-based flow control (budget: 8 MB in flight desktop, 4 MB else)
gap jumping, stall watchdog                      FFmpeg path (libav-backend.ts): one demux pass feeds all lanes
recovery policy (Rust)                            video: copy │ WebCodecs decode │ FFmpeg decode
subtitle packets ◀──────────── sub ───────────      → HDR? GPU tone map (WebGPU/WebGL2 on OffscreenCanvas)
                                                    → H.264 encoder (WebCodecs, hardware) → fMP4
SubtitleOverlay (optional)                        audio: FFmpeg decode → AAC/FLAC → fMP4
 ├─ ASS/SSA, SRT, WebVTT → libass (JASSUB)        subtitles: packets forwarded as read
 └─ PGS → Rust decoder → canvas                  HTTP range reader: 2 MiB chunks, 4 ahead, LRU from budget, abort
```

- **Rust/WASM core** (`mme/core`, 60 tests; downmix, memory budgets and decode governor added in Phase 5): buffer planner (bitrate × per-device memory budget: phone 80 MB, tablet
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

## Audio channel layouts and the stereo downmix

**Bug fixed in Phase 5 ("music and effects play, dialogue is missing").** Converted audio is always mixed to stereo
(commit c230616 made that unconditional, because Safari's encoder put 5.1 out of one speaker). The mixing was left to
mediabunny's resampler, which handles 1, 2, 4 and 6 channels and, for **any other count, keeps the first two channels
and drops the rest** (`mediabunny/src/resample.ts`, "discrete fallback"). For 7.1 (TrueHD, DTS-HD MA, E-AC-3 7.1),
6.1 (DTS-ES), 5.0 and 3.0 that drops the **centre channel, where films put the dialogue**; music and effects stayed
audible in front left/right. Before c230616 7.1 was already mixed this way. `mme/sdk/test/downmix.test.ts` reproduces
the loss with mediabunny's own mixer (regression test) and shows the fix.

The fix is one mixer for every path: `mme/core/src/downmix.rs` (Rust → WASM; TypeScript twin in
`mme/sdk/src/downmix.ts`, tested sample-identical), plugged in as mediabunny's `process` hook (fast path, legacy
remux) and in front of the encoder on the FFmpeg path (with the frame's real channel mask from libav.js).

- Coefficients (ITU-R BS.775 / A/52 Lo/Ro): `L = FL + 0.707·FC + 0.707·(SL|BL) + 0.5·BC`, `R` likewise. LFE omitted
  (preference `downmix: "with-lfe"` adds it at −3 dB). Height channels of a bed fold into their side at −3 dB.
  Mono goes to both sides at full level; stereo passes through untouched.
- Clipping: **peak limiter** (instant attack, 150 ms release, ceiling 0.98) by default, chosen over normalisation
  because a fixed normalisation lowers every 5.1 film by 7.7 dB (dialogue gets quieter than stereo films);
  `downmix: "normalize"` gives FFmpeg-style normalised coefficients instead. FLAC output is converted to s16 after
  the mix.
- Sample rate, frame count and timestamps are unchanged (one output frame per input frame): A/V sync is untouched.

How each decoder reports its layout (channels arrive in FFmpeg "native" order: FL FR FC LFE BL BR FLC FRC BC SL SR …):

| Source | Decoder in MME | Reports | Layout used for a count |
| --- | --- | --- | --- |
| AC-3, E-AC-3 | mediabunny `@mediabunny/ac3` (FFmpeg WASM) / libav.js | count only / count + mask | 6 → 5.1(side), 8 → 7.1, 5 → 5.0(side), 3 → 3.0, 4 → 4.0 |
| DTS, DTS-HD MA/HRA | `@mediabunny/dts` / libav.js | count / count + mask | 6 → 5.1(side), 7 → 6.1, 8 → 7.1 |
| TrueHD / MLP | `@mediabunny/truehd` / libav.js | count / count + mask | 6 → 5.1(side), 8 → 7.1 |
| AAC | WebCodecs (copied when the browser plays it) / libav.js | count (decoders reorder AAC's C-first order to native) | 6 → 5.1, 8 → 7.1(wide) (AAC config 7) |
| FLAC, PCM, ALAC | WebCodecs / libav.js | count (FLAC defines WAVE order) | 4 → quad, 6 → 5.1, 8 → 7.1 |
| Opus, Vorbis | WebCodecs / libav.js | count (decoders output native order) | as FFmpeg defaults |

When libav.js reports a channel mask (FFmpeg path), the mask wins; mediabunny's decoders expose only a count, so
the per-codec defaults above are used there (side vs back surrounds are mixed identically, so that ambiguity is
harmless; quad vs 4.0 is the one case where the default matters, handled per codec). The layout and mixer in use
show in `getPlaybackStats().audio.mix`. The Web Audio volume boost (`web/src/lib/boost.ts`) gets converted audio
already in stereo; for multichannel files the browser decodes itself (direct play, copied AAC/Opus 5.1) its
DynamicsCompressor node (channelCount 2, clamped-max, `channelInterpretation` "speakers" by default) applies the
Web Audio spec's speaker downmix, which keeps the centre channel. Not changed.

## Buffering (Phase 5 audit)

Users on ~gigabit links saw buffering. Causes found in the code, with what changed:

| # | Where | Finding | Change |
| --- | --- | --- | --- |
| 1 | `mme/sdk/src/libav-backend.ts` `RangeReader` (was `READ_CHUNK = 1 << 20`, `chunk()`) | FFmpeg path read 1 MiB per request, strictly one after another, no read-ahead (despite the docs). Throughput = 1 MiB / round trip: ~80 Mbit/s at 100 ms TTFB (tunnel/CDN), below a 4K remux. | 2 MiB requests, 4 fetched ahead in parallel while reading sequentially; random reads don't prefetch; throughput measured |
| 2 | same, `stop()` | in-flight reads of a stopped run kept downloading | speculative fetches cancelled with `AbortController` on stop/seek (demand reads never are) |
| 3 | `web/src/lib/remux.ts` `aheadTarget` (legacy engine, the default) | 60 s floor applied even when 60 s didn't fit the 120 MB budget: a 4K remux at 10 MB/s aimed at 600 MB, far past Chrome's ~150 MB SourceBuffer quota → `QuotaExceededError` retries and browser evictions (holes ahead of the playhead → stalls) | target = budget share / bitrate (20 s … 10 min); hard byte cap per lane counting appended bytes |
| 4 | `remux.ts` `laneAhead` pacing | counted only the contiguous range at the playhead: after a hole it read 0 and kept fetching without limit | byte cap (`overCap`) independent of holes |
| 5 | `mme/core/src/planner.rs` `observe` | bitrate EWMA blended across seeks (quiet opening vs grainy scene differ 3-5×) | estimate restarts after a seek; rises followed faster than falls |
| 6 | `session.ts` pacing | start/stop at the target every 250 ms (tiny refills); single shared budget split 90/10 in TS | planner `pace()`: hysteresis sized by measured network headroom; separate video/audio hard caps (`MemoryBudget`) |
| 7 | `session.ts` / planner | budget per device class only; ignored `navigator.deviceMemory` | `MemoryBudget.for_device(class, deviceMemory, preference)`: ≤1 GB devices get Chromium's low-memory limits, 8 GB desktops up to 20 min of low-bitrate film |
| 8 | `pipeline.worker.ts` `UrlSource` | 160 MB read cache in the worker on every device, on top of the MSE buffer | cache from the memory budget (16/32/64 MB) |
| 9 | `session.ts` | Chrome may evict from the middle of the buffer; the gap jumper only skips holes < 2 s | `hole_ahead()` finds evicted ranges within 30 s and re-fetches from there |
| 10 | diagnostics | nothing told "network too slow" from "decoder too slow" | per-lane pipeline speed (film s per wall s), network headroom, decode fps vs film fps |

Not changed (checked): A/V skew limit (30 s / 60 s) is reasonable; the stall watchdog (12 s) is not a cause; paused
playback keeps preloading up to the target and, after 10 minutes paused, holds at the minimum (no data spent on a
film nobody watches). Remaining likely cause where it applies: **audio conversion speed** on weak devices (TrueHD /
DTS-HD decode in WASM); `stats().lanes[audio].speed < 1` now shows it.

## Software decode governor

On the FFmpeg re-encode path the worker reports decode fps (busy time only). When it stays below 0.95× the film's
frame rate for 6 s with < 15 s buffered, `mme/core/src/governor.rs` steps down: deblocking skipped on non-reference
frames, then on all frames, then the re-encode resolution in 0.75× steps (never below 480 lines); 20 s between steps;
each step restarts the lanes at the current second. The native/hardware path (and native HDR) never goes through it.
Anamorphic sources (DVD, HDV) are re-encoded with square pixels at their display width.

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
cd mme/core && cargo test                       # Rust core (60 tests)
cd web && npm run typecheck:mme                 # SDK type check (uses web/node_modules)
cd web && npm run test:mme                      # SDK tests (node --test; downmix, prefs, reader, subtitles, colour)
cd web && npm run build:wasm                    # Rust → WASM into the SDK
cd web && npm run build                         # app (the WASM and codec modules are committed: Docker needs no toolchain)
mme/codecs/build.sh                             # rebuild the FFmpeg modules (downloads Emscripten etc. into .build/)
mme/bench/make-media.sh                         # synthetic test clips (git-ignored)
cd web && npm run dev                           # then http://localhost:5173/bench.html
```

`bench.html` (keep the window visible; `?bg=1` keeps playback going in a background window for functional tests)
offers `__mmeBench.runAll()`, `recoveryTest()`, `switchTest()`, `subtitleTest()`, `renderTest()` and a WebCodecs
decode test; results save to `mme/bench/results/` through the dev server.
