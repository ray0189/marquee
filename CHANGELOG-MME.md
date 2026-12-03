# Marquee Media Engine changelog

Private alpha. Not for publication until explicitly approved.

## v0.1.0-alpha.1 · 2026-11-29

First private alpha. The engine is **off by default** (turn it on with `?mme=1` or the diagnostics overlay).

### Added
- Rust/WASM core (`mme/core`): bitrate-aware buffer planner, A/V lane pacing, gap jumping, recovery policy,
  RFC 6381 codec parsing with 4K60 level checks, SRT/ASS/VTT → WebVTT conversion and retiming, frame-pacing stats.
- `MmeSession`: a drop-in replacement for the legacy browser remux. Demux, packet copy, audio decode/encode and
  muxing run in a Web Worker. Credit-based flow control. One warm worker is reused between plays.
- Hardware-decode probing (MediaCapabilities + WebCodecs), shown in diagnostics.
- Automatic recovery: per-lane retry with backoff, then a session restart at the same second, then the player's
  existing fallback ladder.
- Client-side subtitle retiming (no server round trip per sync nudge).
- Diagnostics overlay (Alt+Shift+D / `?mme_diag=1`) holding the experimental MME toggle; `window.__mme`.
- Benchmark page (`bench.html`, dev builds only), a WebCodecs/WebGPU decode test, process CPU/RAM sampler,
  synthetic media generator and report script. M1 results in `docs/MME-BENCHMARKS.md`.

### Fixed during the alpha
- After an audio-lane failure, a full MSE quota could block recovery for up to 60 s.
- On fast links, data could pile up on the main thread between pacing ticks.

### Known gaps
- Not yet run inside the full app against a live server (TorBox/TMDB). Only the engine has been exercised, through
  the bench page.
- Tested only on macOS (M1) in Chromium. Not yet tested on iPhone/iPad, Android, Windows, Linux, Safari or Firefox.
- Start-up on 4K files with AC-3 audio is about 100 ms slower than the legacy remux.
- Seeking in files whose key frames are far apart (2 s and more) takes about 650 ms on both remux engines.

## Unreleased (alpha.2 work, private)

- Framework-independent SDK (`mme/sdk`, `@marquee/mme`); app consumes it via alias.
- FFmpeg backend (libav.js, 4 on-demand LGPL modules): plays AVI, VOB/MPEG-PS, MPEG-TS, WMV/ASF, FLV, RM; MPEG-1/2,
  MPEG-4 ASP, VC-1/WMV, H.263/FLV1, Theora, VP8 and software H.264/HEVC/VP9/AV1, re-encoded to H.264 on the device.
  Decode order: native hardware → WebCodecs → software.
- Subtitle overlay: full ASS/SSA via libass (JASSUB), SRT/WebVTT, PGS (Rust decoder).
- WebGPU/WebGL2 renderer with BT.2390 HDR→SDR tone mapping; used for HDR sources on the FFmpeg path.
- Rust core: PGS decoder, H.264/HEVC SPS colour parser (33 tests).
- Licence audit (`mme/sdk/THIRD_PARTY_LICENSES.md`): GPL-3.0 `rvfc-polyfill` replaced by an empty shim.
- Limitations: `docs/MME-LIMITATIONS.md`. Verified only in Chromium 156 on an M1 Mac.
