# Phase 5 — Marquee Media Engine improvements (branch `wt/mme`)

Status: **done for this phase** (code + unit tests); browser/device validation still open (see "Not verified").

## Test results (real runs, 2026-12-05, M1)

| Command | Before | After |
| --- | --- | --- |
| `cd mme/core && cargo test` | 33 passed | **60 passed** |
| `cd web && npm run typecheck:mme` (new) | could not run | passes (2 pre-existing SDK type errors fixed) |
| `cd web && npm run test:mme` (new, `node --test`) | — | **23 passed** |
| `cd web && npm run build` | builds | builds (same >900 kB codec-chunk warning as before) |
| `node mme/bench/check-lazy-chunks.mjs web/dist` (new) | — | OK: DTS/AC-3/TrueHD/FLAC chunks preloaded only at their own dynamic import |
| `npm run build:wasm` (wasm-pack) | — | rebuilt `mme/sdk/src/wasm/*` (additive API) |

No new dependencies. Tests bundle with the esbuild that Vite already installs (from `web/node_modules`) and run on
Node's built-in test runner; no vitest/jest.

## What changed

1. **Audio (user bug: dialogue missing).** Root cause: converted audio is mixed to stereo by mediabunny's resampler,
   which keeps only channels 0-1 for any count other than 1/2/4/6 → the centre (dialogue) of 7.1 TrueHD / DTS-HD /
   E-AC-3, 6.1 DTS-ES, 5.0 and 3.0 tracks was dropped. Reproduced in a regression test with mediabunny's own mixer.
   Fix: `mme/core/src/downmix.rs` (BS.775, LFE optional, limiter or normalise, per-codec layout tables) + identical
   TS fallback `mme/sdk/src/downmix.ts`, used by the fast path (worker), FFmpeg path (real channel mask) and the
   legacy remux. Goertzel per-channel sine tests in Rust and Node; WASM/TS parity test; timestamps/frames/sample rate
   preserved test. Layout table per decoder in docs/MME.md.
2. **Buffering.** 10 findings with file references in docs/MME.md ("Buffering (Phase 5 audit)"). Main ones: FFmpeg
   path range reader fetched 1 MiB sequentially with no read-ahead (RTT-bound ~80 Mbit/s); legacy remux aimed 4K
   buffers at ~600 MB (past Chrome's ~150 MB quota → QuotaExceeded/evictions/holes). Implemented: `MemoryBudget`
   (class × deviceMemory × preference, separate video/audio hard caps, cache size, inflight), planner hysteresis by
   measured headroom, long-pause hold, seek-aware bitrate estimate, pipeline speed, hole refill (`hole_ahead`),
   2 MiB × 4 parallel read-ahead with AbortController, throughput reporting.
3. **Video.** `getCapabilityProfile()` (cached; fields as requested + per-codec detail). Decode governor
   (`governor.rs`): deblocking skip then resolution steps on the re-encode path only (native HDR untouched).
   Anamorphic output on the software path. `hdrToSdr`/`softwareDecode`/`hardwareAcceleration` preferences wired.
   Colour: CPU reference of the shader maths + tests; **bug fixed**: BT.2390 input above the mastering peak was
   mapped back to the source peak (WGSL, GLSL, JS clamp).
4. **Subtitles.** `mme/sdk/src/subtitle-tracks.ts`: `SubtitleController` (embedded + external SRT/WebVTT/ASS/SSA,
   PGS embedded; offset; style), `pickSubtitleTrack` (languages, audio language, off/forced/always/auto, SDH),
   forced/SDH detection, format sniffing. API documented in mme/sdk/README.md.
5. **Lifecycle.** FFmpeg-path run cleans up WebCodecs decoder, queued frames, mixer, GPU presenter on every exit
   (was: only on normal end/stop); mixer WASM objects freed with the lane; speculative fetches aborted;
   read cache bounded by the budget (worker UrlSource cache 160 MB → 16-64 MB). Lazy codec loading verified.
6. **Config.** `mme/sdk/src/preferences.ts`: typed prefs, `setServerDefaults()`, device persistence, `describePreferences()`
   (value + source), change events; `?mme=1/0`, `?mme_diag=1/0` and legacy localStorage keys still work; `flags.ts`
   delegates.
7. **Stats.** `getPlaybackStats(video, session)` (`playback-stats.ts`); `MmeSession.stats()` extended.
8. **Docs/licences.** mme/sdk/README.md, docs/MME.md, docs/MME-LIMITATIONS.md, CHANGELOG-MME.md, mme/codecs/README.md
   (codec-build changes needed), THIRD_PARTY_LICENSES.md re-check (verified licences; open obligations listed:
   no in-app licences page, written-offer contact, FFmpeg binaries not rebuilt/compared). "Private" wording removed.

## API other agents use (player settings UI, Phase 6)

- `import { getPreferences, setPreference, setServerDefaults, describePreferences, onPreferencesChange, PREFERENCE_CHOICES } from "@marquee/mme/preferences"`
  Keys: engine, buffering, bufferSeconds, hardwareAcceleration, softwareDecode, hdrToSdr, downmix, diagnostics.
- `import { SubtitleController, pickSubtitleTrack } from "@marquee/mme/subtitle-tracks"`
- `import { getPlaybackStats } from "@marquee/mme/playback-stats"`
- `import { getCapabilityProfile } from "@marquee/mme/capabilities"`
Server defaults: pass the backend's JSON to `setServerDefaults()`; unknown keys/invalid values are ignored.

## Shared files touched

- `web/src/lib/remux.ts` (legacy engine: downmix via `process`, budget-bounded target, byte cap) — moderate.
- `web/package.json` (scripts `typecheck:mme`, `test:mme`), new `web/tsconfig.mme.json`.
- **No edits** to `Player.tsx` / `PlayerControls.tsx`.

## Not verified / open

- Nothing was played in a real browser in this phase (no media/server here): downmix by ear on real AC-3/DTS/TrueHD,
  buffering on a real CDN/tunnel, governor thresholds on a slow device, SubtitleController rendering. Next step:
  bench.html runs with 7.1 TrueHD and 4K files, plus an in-app run.
- Codec rebuild not attempted (per brief); needed changes listed in mme/codecs/README.md.
- Forced flag from containers needs `AVStream_disposition` in libav.js.
- MME_VERSION left at 0.1.0-alpha.2 (no version bump without approval).
