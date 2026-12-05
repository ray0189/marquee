# Player UI stream — Phase 6 (unified settings) + Phase 4 frontend (auto source + fallback)

Branch `wt/player` (worktree `~/marquee-wt-player`). Base: `feature/marquee-next` @ `15f787f`.

## Status

| Item | Status | Where |
|---|---|---|
| Adapter modules (contracts, prefs, client, diagnostics) | done | `web/src/lib/playback/` |
| Pure logic: classifier, recovery ladder, quality order, position mapping, exclusions | done + unit tests | same folder, `__tests__/` |
| Unified settings cog (standard + collapsed Advanced + diagnostics) | done | `web/src/components/PlayerSettings.tsx`, `PlayerControls.tsx` |
| Permanent "Sources" button removed from playback UI | done | `web/src/pages/Watch.tsx` |
| Auto source pick (plan endpoint with 404 fallback; respects `auto_source`) | done | `Watch.tsx` |
| Automatic recovery ladder in the player | done | `web/src/components/Player.tsx` |
| Browser verification | **not done** (see Limitations) | |

## Tests (real output)

- `cd web && npm test` (vitest run): **5 files, 42 tests passed**.
- `cd web && npm run build` (tsc -b + vite build): **passes** (same chunk-size / mixed-import warnings as before).

### New dev dependency: vitest ^3.2.7
Justification: there was no frontend test runner; the ladder/classifier/prefs/quality/position logic is the
risky part of this work and is pure, so it needs unit tests. vitest is Vite-native (reuses `vite.config.ts`,
no Babel/Jest config), dev-only, nothing ships to users. Installed into the shared `~/marquee-next/web/node_modules`
(it was not there before) via the worktree symlink; `package.json`/`package-lock.json` changed only on this branch.
Script: `npm test`.

## Behaviour

### Settings menu (cog in the bottom bar)
Root rows: Source (auto/manual toggle, auto-switch toggle, existing `StreamList`), Quality (Automatic / Maximum /
Balanced / Data saver / up to 4K..480p, plus "switch to a matching source now" when the current one is above the
cap), Audio (track list, the existing "check the file for other tracks", preferred language), Subtitles (tracks +
off, sync −0.5/−0.1/+0.1/+0.5 using the existing `subShift`, style: size/colour/background/position via Vidstack
caption CSS variables), Speed, Media engine (Auto / MME / Legacy → `setMme`; "Restart playback here"), Playback
info. Advanced (collapsed by default): buffering strategy, buffer ahead, hardware acceleration, software decoding,
HDR on this screen, audio downmix, provider transcoding, automatic retries, show diagnostics, reset.
Diagnostics (read-only, refreshed every second): playback path + engine, provider, codecs, picture, average
bitrate, network throughput (engine lanes, else `navigator.connection.downlink`, else "not available"), buffered
ahead, dropped frames (`getVideoPlaybackQuality`), decoder, start-up, rebuffers (MME `diagnostics.snapshot()`),
engine recoveries, automatic fixes, memory (`performance.memory`, else `measureUserAgentSpecificMemory` when
cross-origin isolated, else "not available"). "Copy diagnostics" passes everything through `sanitise()`
(URLs, `token=`-style params, e-mails, long opaque strings removed).
The existing Audio / Subtitles / Speed / Info buttons stay and open the same menu at their page. Fullscreen,
PiP, cast, AirPlay, volume boost, gestures, next-episode, history saving and resume are untouched.
Wide screens: right side panel (same look as before). Below `sm`: bottom sheet. Keyboard: focus moves into the
menu, Tab is trapped, Esc closes (or goes up a level), ↑/↓/Home/End move, ← goes back; keys inside the menu
don't reach the player's shortcuts. `role=dialog` + `menu`/`menuitemradio`/`menuitemcheckbox`, `aria-checked`.

### Preferences (`lib/playback/prefs.ts`)
localStorage `mq_player_prefs` = `{v: 1, prefs: {…overrides only}}`. Effective prefs = server `PlaybackDefaults`
(GET `/api/playback/defaults`, same defaults client-side on 404) + device overrides, so owner changes reach
devices that never touched a setting. Every field validated (bad values dropped), all storage access in
try/catch, a document from a newer build is read but never overwritten. Migration from pre-v1 keys:
`mq_audio_lang_v2` → audioLanguage (kept in sync for rollback), `mq_mme` → engine. Last menu section:
`mq_player_menu` (convenience only).

### Automatic source choice (Watch)
`auto_source` on: same timing as before (0 s when final, 1.2 s when the best is cached and transcode-free, else
4 s); candidates ordered by `rank.ts` then `quality.ts` (quality cap, bitrate cap via size/runtime, prefer SDR,
excluded last). If POST `/api/playback/plan` exists, it is called with the capability profile and candidates
(3 s timeout) and its first non-excluded hash that the SSE list offered wins; otherwise the local order.
`auto_source` off: the source list opens as soon as there are results.

### Recovery ladder (`lib/playback/recovery.ts`, wired in `Player.tsx`)
Signals → `classify()`: MediaError codes (+ HTTP status from hls.js), engine errors, `/api/play` failures,
start timeout (existing 15 s no-data rule), missing audio (existing Chromium check), stall watchdog
(≥ 12 s buffering while playing, not seeking/paused, tab visible; offline waits 30 s; a remux still receiving
bytes counts half), dropped-frame watchdog (≥ 25 % of ≥ 240 frames over ~20 s at ≤ 1.25× speed).
Steps by class (first allowed wins): expired → refresh, source · network → reconnect (1 s, 2 s backoff), refresh,
source · stall → recover, reconnect, engine, transcode, source, quality · decode/start_timeout → engine,
transcode, source, quality · unsupported/no_audio → engine, transcode, source · overload → quality, source.
Steps: recover = hls.js `recoverMediaError`+`startLoad`, else nudge the playhead; reconnect = restart the same
stage with the same link; refresh = new link (`/api/playback/refresh`, else `/api/play`); engine = direct → remux
(existing fallback), or MME → legacy remux (new `planFile(..., {engine})`); transcode = existing "hls" mode
(skipped when provider transcoding = never); source/quality = Watch excludes the failing hash (sessionStorage,
30 min) and takes the next / next lower-resolution one.
Bounds: retries ≤ min(max_retries, 2) per step per source; engine/transcode once per source; source switches
≤ max_retries per title/episode; soft failures ignored for 8 s after an action; > 8 actions in 2 min stops
automatic recovery; cheap retries re-armed after 60 s of clean playback; every async step checks the component
is mounted and the source unchanged. When nothing is left for a dead-playback failure, the error and the source
list are shown (old behaviour). Each action is reported to `/api/playback/failure` (no-op while 404) and shown as
a quiet notice ("Switched to 1080p source…"). Manual pick clears that hash's exclusion.

### Position across switches (`lib/playback/position.ts`)
Rule: keep the absolute time, unless both durations are known (full file lengths, never a partial transcode),
they differ by > 2 %, AND the release titles name different cuts (extended, director's, theatrical,
unrated/uncut, IMAX, final cut, special edition) — then map proportionally. Always clamp to the new length − 5 s.
Audio language and subtitle language are preferences, so they follow the switch (subtitles re-picked by language).

## Rewire after the merges (exact functions)

Providers/smart-playback merge:
- `playbackClient.fetchDefaults` — confirm GET `/api/playback/defaults` returns the `PlaybackDefaults` shape.
- `playbackClient.planSources` — request = `contracts.PlanRequest`; response parsed as `{ordered: [{hash, path?, reason?}] | string[]}`. Adjust to the real shape.
- `playbackClient.reportFailure` — body = `contracts.FailureReport`.
- `playbackClient.refreshPlay` — expects a `PlayResult`; falls back to `/api/play`.
- `Player.tsx` `providerName` — read the provider from the play/plan response (hard-coded "TorBox" today).
- Missing-route detection: plain FastAPI 404/405/501 (`code === "ERROR"`) only; structured errors are real answers.
MME SDK merge:
- `playbackClient.capabilityProfile` — replace with the SDK's capability-profile export (keep `prefs` block).
- `prefs.applyEngine` — use the SDK's typed per-device preference API instead of `setMme`/`mq_mme`; "auto" currently
  removes `mq_mme` and only takes effect on the next page load if a URL flag set it this load.
- Advanced prefs not yet consumed by any engine: `hardwareAcceleration`, `softwareDecoding`, `downmix`, remux buffer
  size (`bufferSeconds`/`buffering` only reach hls.js today). Pass them into `MmeSession.open` / `planFile` once
  the SDK accepts them (they are already in the capability profile sent to `/plan`).
- `diagnostics.collect` — take codec/decoder/throughput from the SDK's new diagnostics snapshot.
- Subtitle styling uses Vidstack caption CSS variables; if the SDK subtitle API renders its own overlay, apply
  `prefs.subStyle` there too.

## Files touched in shared areas
- `web/src/components/Player.tsx`, `PlayerControls.tsx`, `web/src/pages/Watch.tsx`, `web/src/lib/plan.ts`
  (additive `PlanOpts.engine`), `web/package.json` / `package-lock.json` (vitest + `test` script).
- No backend, no `mme/sdk` changes.

## Limitations / not done
- **Not browser-verified**: no API in this environment and the watch page needs `/api/meta`, history, the SSE
  stream list and a playable media URL; a mock fixture for all of that wasn't cheap. Verified by `tsc -b`,
  `vite build` and unit tests only. Manual check list after merge: cog opens/closes (mouse, touch, keyboard),
  bottom sheet below 640 px, subtitle style/position, engine restart keeps position, a forced 403 on the media
  URL refreshes once then switches source, seeking/pausing never triggers a switch.
- "forced" subtitles default behaves like "auto" (no forced-track metadata available client-side).
- Quality modes choose sources; there is no in-stream ABR ladder to cap (provider HLS is single-level today).
- Pre-existing: `useBack` in Watch is called after a conditional early return (hook order); left as found.
