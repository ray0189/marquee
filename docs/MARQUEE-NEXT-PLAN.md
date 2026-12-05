# Marquee Next — implementation tracker

Branch: `feature/marquee-next` (local clone `~/marquee-next`, based on public `main` @ `a198707`).
Rule of this tracker: nothing is marked done unless it is implemented **and** covered by a test or a stated
manual check. "Partial" means code exists but some stated part is missing.

## 1. Existing architecture (as found)

| Area | Where | Notes |
|---|---|---|
| API | `api/app` (FastAPI, uvicorn `--workers 2`) | ~2.6k lines. Routes: `routes/watch.py` (viewer), `routes/admin.py`, `routes/setup.py`. |
| Auth (viewer) | `security.py`, `deps.py`, `devices.py` | Invite token → stateless itsdangerous-signed session (cookie `mq` or `X-MQ-Session` header). Device = sha256 of session token. Short-lived `mq_t` URL token for EventSource/`<track>`. |
| Auth (admin) | `deps.require_admin` | Cloudflare Access JWT, or `ADMIN_TOKEN`, or scrypt password in settings table. Per-IP lockout. |
| Storage | PostgreSQL (`links`, `devices`, `history`, `settings`), schema by `create_all` + `_add_missing_columns` | Secrets in settings are Fernet-encrypted with a key derived from the session secret. |
| Cache | Redis (`volatile-lru`, 256 MB) | Library index (`lib:*`), stream lists, rate limits, link/device state caches. |
| Search | Meilisearch v1.10 | Local title index (`search.py`). |
| Provider | `torbox.py` only | Cache check, add, list, requestdl, stream (transcode) creation. Hard-wired into `playback.py`, `resolver.py`, `library.py`, admin status. |
| Discovery | `indexers.py` + `resolver.py` | Stremio addons queried by IMDb id, progressive SSE results, ranking in `release.py`. |
| Playback | `playback.py` + `/api/media/{sig}` proxy + `/api/hls/...` proxy | Direct CDN URL when it does not embed the key; otherwise streamed through the API. |
| Web | `web/` React 18 + Vite + Tailwind, Vidstack + hls.js | Player: `components/Player.tsx`, `PlayerControls.tsx`, `lib/plan.ts`, `lib/remux.ts`. |
| MME | `mme/core` (Rust → wasm), `mme/sdk` (TS), `mme/codecs` (libav.js/FFmpeg build) | Planner, recovery, PGS, subtitles, bitstream, stats in Rust; session/pipeline worker/presenter in TS. |
| Deploy | `compose.yaml`, `deploy/Caddyfile`, `deploy.sh` | Caddy serves web + proxies API; admin on `:8081` and `ADMIN_HOST`; nightly `pg_dump` sidecar; optional `cloudflared` profile. |
| CI | `.github/workflows/ci.yml` | Line endings, pytest, web build, compose smoke. No Rust/MME, security or dependency scanning. |

Open PRs found: #1 `fix/admin-password-recovery` (stale setup lock + interactive password CLI) — **cherry-picked**
onto this branch with authorship kept. #2 `feature/portable-backups` (draft, encrypted portable export + offline
restore CLI) — to be reused in Phase 9.

## 2. Baseline (before any change, 2026-12-04, M1 / macOS)

| Suite | Command | Result |
|---|---|---|
| API | `cd api && .venv/bin/pytest -q` (Python 3.12) | 33 passed, 1 skipped |
| Web | `cd web && npm ci && npm run build` | builds; warning: chunks > 900 kB (mediabunny DTS/AC-3/TrueHD) |
| Rust core | `cd mme/core && cargo test` | 33 passed |
| MME SDK | `cd mme/sdk && npm run typecheck` | **cannot run**: no `package-lock.json`, so `npm ci` fails (pre-existing) |
| Compose smoke / e2e | needs Docker / local Redis | not run at baseline (Docker daemon not running) |

Notes: Python 3.15 (system default) has no wheels for some pinned deps; use 3.12 as CI does.

## 3. Audit findings (Phase 1 scope marked P1)

Security
- P1 Viewer session lifetime 400 days, purely stateless, never renewed or shortened. (`security.MAX_AGE`)
- P1 Device-limit registration is check-then-insert: concurrent joins can exceed the limit. (`devices.register`)
- P1 Invite rotation keeps every existing session; there is no "sign out all devices".
- P1 `mq_t` URL token (6 h) is accepted by **every** viewer route, so a leaked URL grants full API access.
- P1 `/api/media/{sig}` handle valid 12 h, needs no cookie, is not tied to a device (revoking a device does not stop it).
- P1 `/api/play` accepts any 40-hex info-hash: a viewer could make the server add/stream arbitrary torrents
  on the owner's TorBox account, unrelated to the title requested.
- P1 Admin port published on all interfaces (`8081:8081`).
- P1 Default `POSTGRES_PASSWORD=marquee` / fixed Meili key when no `.env`; data services share the public network.
- P1 CSP is only `frame-ancestors 'none'`.
- P1 Resolver errors are echoed to clients verbatim (`str(e)`), which may include upstream URLs; no log redaction.
- P1 No audit log of admin actions.
- P1 `mme/sdk/src/flags.ts` turns MME on for a hard-coded personal profile name.
- Later: CSRF (cookie is SameSite=Lax and all mutations are JSON + custom header → low risk; document), SSRF review of
  indexer URLs (admin-only), backup/migration endpoint security (Phases 9–10).

Efficiency / bugs
- `hls_proxy` loads whole segments into memory (`up.content`). (Phase 15 / P1 quick fix)
- `uvicorn --workers 2` fixed; on 1 vCPU make configurable. (later)
- No Docker log rotation. (P1 quick fix)
- TorBox is called from `playback`, `resolver`, `library`, admin status directly → Phase 2 provider abstraction.

## 4. Phase status

| Phase | Status | Commit(s) | Notes |
|---|---|---|---|
| 1 Baseline, bugs, security, config | **done** | see git log "Phase 1" | 49 API tests pass; CSP not yet verified in a real browser (Phase 11) |
| 2 Provider interface + TorBox adapter | **merged** (wt/providers) | 34b80c9 | TorBox behaviour pinned by test |
| 3 Other provider adapters | **merged** | 34b80c9 | mocked APIs only; see docs/PROVIDERS.md |
| 4 Smart playback + recovery | **merged** (backend + player) | | not tested against a real provider |
| 5 MME buffering/audio/video | **merged** (wt/mme) | c304f6c | Rust 60, SDK 23 tests; centre-channel fix verified in Chrome under prod CSP |
| 6 Unified player settings | **merged** (wt/player) | d151940 | 42 vitest tests; not browser-verified yet; see docs/progress/player-ui.md |
| 7 Advanced admin + monitoring | **merged** (wt/admin) | merge commit | API 81 passed; see docs/progress/admin-cloudflare.md |
| 8 Cloudflare | **merged** (wt/admin) | merge commit | mocked HTTP only; 2 API details unverified (see progress file) |
| 9 Backup & restore | **merged** (wt/backup) | 7cece0f | PR #2 cherry-picked; not yet run on PostgreSQL in Docker |
| 10 Migration + handover | **merged** | 7cece0f | two-process e2e test; not yet run between two Docker installs |
| 11 Tests, docs, release prep | **in progress** | | see section 9 |

## 5. Phase 1 checklist

- [x] PR #1 cherry-picked (stale `admin:setup_lock` cleared on reset; `set-admin-password` CLI).
- [x] Sessions: device-bound tokens, sliding renewal (`SESSION_RENEW_DAYS`), idle expiry (`SESSION_IDLE_DAYS`),
      absolute cap; legacy tokens accepted and upgraded (tests: `test_auth.py`).
- [x] Atomic device limit (Redis lock + row lock) — concurrency test.
- [x] Rotate with optional sign-out; sign-out-all endpoint; revoking a link signs devices out.
- [x] `mq_t` URL tokens only on `/api/streams/`, `/api/subs/vtt`; device-bound.
- [x] Media + HLS relay handles device-bound, `MEDIA_LINK_HOURS` (6 h, was 12 h); legacy handles still read.
- [x] `/api/play` source authorisation (`resolver.remember_offered/was_offered`).
- [x] Audit log table + `/api/admin/audit`.
- [x] Log/traceback redaction (`logsafe.py`); viewer-facing resolver errors redacted.
- [x] Compose: admin port on 127.0.0.1 by default (`ADMIN_BIND`), internal `backend` network, log caps,
      `API_WORKERS`; weak-default warnings.
- [x] CSP + COOP in Caddy with `CSP_HEADER` escape hatch. **Browser verification pending (Phase 11).**
- [x] Removed hard-coded personal MME profile default from `mme/sdk/src/flags.ts`.
- [x] HLS proxy streams segments instead of buffering them in memory.
- [x] **Pre-existing bug found:** a fresh `pip install` resolves `opentelemetry-api 1.46.0`, which makes every FastAPI
      0.162 request raise `TypeError` (a fresh Docker build today would be broken). Pinned to 1.45.3.
- [x] `docs/SECURITY.md`.

Behaviour changes to call out at deploy time: admin port no longer on LAN by default; viewers idle > 60 days must
re-open their link; `/api/play` refuses hashes not listed for the title.

## 6. Work streams (parallel, 2026-12-04)

| Stream | Worktree / branch | Phases | Progress file |
|---|---|---|---|
| Providers + smart playback backend | `~/marquee-wt-providers` / `wt/providers` | 2, 3, 4 (backend) | `docs/progress/providers.md` |
| MME | `~/marquee-wt-mme` / `wt/mme` | 5 | `docs/progress/mme.md` |
| Backup + migration | `~/marquee-wt-backup` / `wt/backup` | 9, 10 | `docs/progress/backup-migration.md` |
| Advanced admin, monitoring, Cloudflare, efficiency | `~/marquee-wt-admin` / `wt/admin` | 7, 8, 15 (part) | `docs/progress/admin-cloudflare.md` |
| Player UI (fallback + unified settings) | after providers + MME merge | 4 (frontend), 6 | — |

Shared contract committed before the split: `api/app/advanced.py` (PlaybackDefaults, Runtime).
Each branch is merged into `feature/marquee-next` when its agent finishes; then tests re-run on the merge.

Base-branch extras: CI gained Rust tests, pip-audit, npm/cargo audit (report-only), gitleaks, CSP check.
`pip-audit`: no known vulnerabilities. `npm audit --omit=dev`: react-router-dom 6.30.6 has high-severity advisories
(open redirect via backslash/tab, ReDoS in matchPath; SSR items don't apply). Fix requires v7 (breaking) — scheduled
for the final pass once parallel work has merged (shared node_modules).

## 7. Post-merge wiring still owed (do after wt/providers merges)

- Runtime settings `stream_cache_minutes`, `api_concurrency`, `discovery_timeout_s`, `good_enough_wait_s` into resolver/indexers.
- Replace `monitor.provider_health()` with provider-registry health; call `metrics.incr("playback.failure"/"playback.recovered")`.
- Player adapters in `web/src/lib/playback/` → confirm shapes against providers' contract (see docs/progress/player-ui.md).
- MME exports (capability profile, prefs, diagnostics, subtitles) → player adapters.

## 8. Next action

Wait for stream results; merge each; then player UI stream; then Phase 11.

## 9. Phase 11 status (2026-12-05)

Verified:
- API 150 passed / 1 skipped; web vitest 44; MME SDK 23; Rust core 60; `npm run build` OK; `npm audit --omit=dev` 0 (react-router 7.18.7); `pip-audit` clean.
- Merged stack built and run in Docker (isolated project `mqnext`): health OK, CSP/COOP/HSTS served, admin API 404 on the watch port,
  admin port bound to 127.0.0.1, hashed assets `immutable` + Brotli, `.wasm` served as `application/wasm`.
- Chrome (built-in browser) under the exact production CSP: no CSP violations; WASM core + libav compile; module/blob workers run;
  `eval` blocked. Native, legacy remux and MME played a synthetic H.264 + AC-3 5.1 file; a 1 kHz tone placed only in the
  centre channel comes out equally in left and right on the converted paths (dialogue preserved).
- Correction: `opentelemetry-api` 1.46.0 broke every request; 1.46.1 (released since) works. Pin narrowed to `!=1.46.0`.

- **Upgrade from `main` (a198707) with existing data** (PostgreSQL, same volumes, `docker compose up --build`): an
  old-format session, its device, the invite link, watch history and the admin password all keep working; new
  columns (`devices.prev_session_hash`, `rotated_at`) and `audit_log` created; a new device can still join; no
  errors in the API log.
- **Backup & Restore on PostgreSQL, two isolated stacks** (`mqnext` → `mqnext2`): encrypted backup downloaded from A,
  uploaded to a fresh B; wrong password refused; inspect + stage; applied at boot with a safety backup. On B: A's
  device session, history, invite link and admin password work (signing secret restored); B's own password is gone.
  In-place restore on B also rolls back changes made after the backup.
  - Found and fixed: `docker compose restart api worker` raced the old worker's DB connection, so the restore was
    refused (safely). Boot now waits up to 30 s for other processes to disconnect.
- **Migration A → B over the admin port**: pair (code), freeze (viewers get 503 "moving", writes refused), resumable
  transfer, restart B → verified (per-table counts + sha256 equal, secret identical, invite link decrypts, Redis, disk),
  handover → A `deactivated` (viewers told it moved), B serving the same sessions, link and latest history.
  Not tested: "Check public address" (needs a real domain), Cloudflare Access service token.
- Version strings: the alpha was tagged `v0.2.0-alpha.1` while the code still said `0.1.0-alpha.2`; now `0.2.0-alpha.2`.

- **Player UI against mocks (real media, Chrome)**: invite → watch → auto-pick → MME remux of AC-3 5.1 plays; settings
  cog (Source/Quality/Audio/Subtitles/Speed/Engine/Info) works. Found and fixed: (1) the SDK capability profile was
  sent in its nested shape, so `/api/playback/plan` returned 422 (now mapped by `serverProfile`, and the server
  ignores a malformed profile instead of failing); (2) an auto-pick race could leave the page on "Finding the best
  source" forever; (3) the hidden Sources drawer let the player scroll sideways when a submenu took focus.
- e2e harness (`tests/e2e/run_e2e.py`): 63/63 after updating it for Phase 1 source authorisation and URL-token scope.
- Admin UI: every tab renders without script errors; Advanced validates ranges client-side and saves.
- Deploy and rollback steps: docs/DEPLOYMENT.md.

- **Field report from a real deployment (2026-12-05)** — MME off by default, iPad start 24.3 s, HLS relay p50 5.2 s / p95 55 s
  over 169 requests (most playback going through TorBox's transcode). Fixed:
  - Engine "Automatic" meant legacy for everyone since the hardcoded profile was removed in Phase 5. It now means MME
    wherever it can run (WebAssembly + Worker + MediaSource/ManagedMediaSource); `VITE_MME_DEFAULT=0` is the kill switch.
  - Planner: the provider transcode now costs 900 points (was 120–150), so any source that plays on the device ranks above it.
  - Recovery (client and server): other sources and lower quality before the transcode; the server ladder no longer gives
    up when switches run out but falls through to the transcode as the last resort.
  - Dolby Vision with an HDR10 layer no longer goes straight to TorBox outside Safari (only DV-only files do).
  - The "never started" watchdog treated a ready video waiting for a tap (Safari/iPadOS autoplay block) as stuck and
    switched source / transcoded after 15 s. A decoded first frame now counts as started.
  - Opening a file waits 8 s per URL (was 14 s) before trying the proxy.
  - Throughput was never recorded (nothing called `reportThroughput`): now fed every 5 s from the engine's download rate
    or hls.js's estimate; Playback info reads throughput and per-track buffer from `getPlaybackStats`.

- **Live test on the deployed site (Chrome, Mac, 2026-12-05)**: MME is now the default ("Automatic" → MME fast path).
  Endgame (YTS MP4, AAC 5.1): playing 10.8 s after opening the page, 0 rebuffers, 0.1 % dropped, a 50-minute seek
  resumed in 1.3 s. The Last of Us S1E1 (11 GB Blu-ray MKV, TrueHD Atmos 7.1): plays through MME with TrueHD
  converted, ~11.5 s to first frame (2.6 s discovery, ~7 s opening the MKV). Fixed from what it showed:
  - `/api/playback/plan` started a second discovery on a cold cache (4.4 s, double indexer/provider load) while
    the stream list's discovery was already running; it now reads that discovery's partial list (`:partial`/`:busy`).
  - Throughput was sampled while the buffer was full (download at playback speed), reporting 2.2 Mbps on a fast link
    and feeding that to the planner. Now only sampled while the buffer is filling; diagnostics show the current
    download rate separately.
  - Diagnostics now show the real audio output (stereo, downmixed from the source layout) instead of the source
    channel count; MME version label; "Opening the episode…" for TV.
  Open: Cloudflare Web Analytics' injected beacon is blocked by the CSP (turn off its auto-injection in Cloudflare
  rather than widening script-src); three MKV tracks dropped as "unsupported content encoding" (likely compressed
  embedded subtitles); Vidstack is deprecated upstream (security fixes until Jan 2028); ~7 s to open a large MKV.

- Slow MKV open (measured locally with `web/openprobe.html`, 935 MB 1080p TrueHD MKV over a 40 Mbit/s, 200 ms link):
  the open probe read ~16 MB from the start of the file to work out the frame rate (3.3 s). The frame rate is now
  measured from the first 48 packets the video lane decodes anyway (`mme/sdk/src/fps.ts`). Open 3.9 s → 0.5 s,
  first frame 6.1 s → 2.5 s. Open phases are in the engine stats (`openPhases`).
- Episode jumped to the next one / marked finished mid-episode: an MME lane that stopped early ended the stream,
  which shrank the duration; the history save then marked it finished and "ended" played the next episode. Now a
  lane that ends >10 s short of the file's length resumes (up to 3 times); history uses the file's known length; and
  "ended" more than 60 s short of it is treated as a stall (recovery ladder), not the end.
- History saves throttled to one per 5 s unless the position jumped (the live log showed 34 PUTs in a burst).

- Live after redeploy (ea440d3): TLOU S1E1 (11 GB MKV, TrueHD) playing 5.8 s after page open (was ~11.5 s), MME,
  no recoveries.
- Faster first frame and seeks: the muxer only cut fMP4 fragments at key frames, so the browser got nothing until a
  whole group of pictures had arrived (2–10 s of video; 15–50 MB for a 4K remux). The video lane now cuts ~0.3 s
  fragments at anchor frames for the first 4 s after a start/seek (1 s after), and `fmp4-flags.ts` puts the true
  sync flags back in each moof. Local, 40 Mbit/s + 200 ms: first frame 2.7 → 1.7 s, seek 2.0 → 1.15 s.
  Remaining: mediabunny parses a Matroska cluster only once all of it has arrived (one connection). A parallel
  block-cache under UrlSource was tried and removed: no clear gain on the local HTTP/1.1 test server (6-connection
  limit); worth re-testing over HTTP/2.
- Safari/iPad: MME preferred ManagedMediaSource wherever it existed but only disabled remote playback where it was
  the *only* option (iPhone), so on iPad/Mac Safari the source could never open (15 s start watchdog → TorBox
  transcode: matches the 24 s iPad start). Now classic MediaSource where it exists, ManagedMediaSource only on iPhone,
  and its startstreaming/endstreaming hints pace fetching. HEVC from Matroska is labelled "hvc1" (the muxer's actual
  sample entry); Safari rejects "hev1", which sent HEVC to software decoding.
- Dolby Vision from the file, not the name: the worker reads the DOVI record (Matroska BlockAdditionMapping or MP4
  dvcC/dvvC) from the first 256 KB. Profiles 7/8 play their HDR10/SDR/HLG layer; Safari with a DV decoder gets real
  DV (record added to the sample entry, profile 5 as dvh1); profile 5 elsewhere goes to the conversion. The plan and
  the server ranking no longer send "DV"-only names to TorBox when the engine can decide; the conversion is warmed
  only for DV-only names. Diagnostics show the Dolby Vision mode.
- Seeks keep the minute buffered before the target (nothing ahead, so the byte budget is unaffected): stepping back
  after a jump plays from memory, 1.15 s → 0.1 s locally.
- Fixed: buffer reset raced a timeupdate trim (InvalidStateError on changeType after a seek).
- 4K freezes: Chrome's video SourceBuffer holds ~110 MB, only 15–20 s of a 4K remux (live: 13–21 s ahead), so any
  slow patch on the network froze the picture. Desktops (8 GB+, or unknown) now keep a 320 MB reserve in memory on
  top (scaled by the buffering preference), appended as playback frees room: ~45–50 s more cushion for 4K. The reader
  cache goes to 128 MB there, and the lanes are kept within it at the measured video bitrate (the audio lane read the
  file a second time once it ran further ahead than the cache: Matroska clusters carry video and audio together).
  Local, 1080p TrueHD file: buffer at the 110 MB cap plus a growing reserve, 303 MB served for ~270 MB of video.
- Fixed: the stream could stop a frame short of the end with no "ended" (endOfStream() skipped while the other
  buffer was busy, never retried). Now retried every tick; locally plays to 420.03/420.03 s and fires "ended".

- Volume boost: 100–200% now spans 0 to +12 dB (was at most +6 dB into a limiter at -3 dB that squashed most of it
  back off on film mixes); only a brick-wall limiter just below full scale remains. Offline render: +6 dB at 150%,
  +12 dB at 200%, peaks held at full scale. The boost is carried over when a new source brings a new <video>
  (the slider said 200% while the sound was back at 100%).
- Live 4K check (FraMeSToR DV remux, after deploying ffbe7b9): MME, 3840x2160, profile 7.6 → HDR10 layer, 2.9 s
  start, every frame presented at 1/24 s steps, 0 dropped, 0 rebuffers. The link delivered ~1.1–1.6x the film's
  bitrate, so the reserve builds slowly; not yet observed full on 4K.

- Stutter after a seek to somewhere not buffered (and after a stall): the browser resumed on the first fragment, and
  Matroska arrives a cluster (several seconds) at a time, so on a link only a little faster than the film playback
  ran out at the end of the first cluster and stalled again and again, sound cutting in and out. Video fragments now
  wait until 0.5–2 s past the playhead is ready (from the measured lane speed) before resuming; video always goes
  through the in-memory queue for this (on devices without the reserve it is capped at the SourceBuffer budget).
  Local, 1080p TrueHD, whole link capped at 24 Mbit/s (~1.35x the film), far seek then 40 s: before 3.2 s to resume
  then 2 stalls (2.5 s); after 6.2 s to resume, 0 stalls, first frame unchanged (2.4 s).

- Disk read-ahead (OPFS, `mme/sdk/src/disk-cache.ts`): a 4 MiB block pool in one OPFS file under the demuxer's
  reader. One connection downloads the file ahead of where the demuxer reads (runs of up to 32 MB) and keeps it on
  disk; the demuxer's reads are answered from disk, or from a block still arriving. Reads the demuxer is waiting on go
  first (newest first; a read left open from before a seek comes last and no longer steers the read-ahead), so
  there is never more than one download competing for the link. Budget: desktops 2 GB, TVs 1 GB, tablets 512 MB,
  phones off; at most 30% of the space the browser grants the site; halved by "data saver". Paused after ten minutes
  paused, and when ManagedMediaSource says to stop streaming. Each session's file is deleted when it ends; files left
  by a crashed tab are deleted by the next session (Web Locks show which are in use). Diagnostics: "Extra buffer"
  row. The probe's downloaded-bytes figure now counts bytes received (it summed Content-Length of open ranges).
  Local benchmarks (Chrome in the app's browser pane, M-series Mac, local server with a shared link cap and 150 ms
  per request; before = 257f2e2, after = this change):
  | file / link | measure | before | after |
  | --- | --- | --- | --- |
  | 4K HEVC 10-bit HDR, 44 Mbit/s, 60 Mbit/s link | first frame | 1.48 s | 1.50–1.53 s |
  | | far seek (150 s, then 100 s) | 9.5–9.9 s | 7.3–7.7 s |
  | | back to 20 s after watching 60 s then jumping to 150 s | 10.4 s | 1.0–1.1 s (from disk; 7.5 s when the cache was smaller than the gap) |
  | | stalls over 30 s after the seeks (page visible) | 0 | 0 |
  | | buffered ahead after that | 10 s | 20 s + 180–236 MB on disk |
  | | JS heap at the end (reserve included) | 8 MB | 230–300 MB |
  | 1080p H.264 + TrueHD 7.1, 18 Mbit/s, 24 Mbit/s link | first frame | 2.36 s | 2.53 s |
  | | far seek (250 s) | 6.2 s | 3.0 s |
  | | downloaded for the same run | 159 MB | 150 MB |
  Cache cleanup: 0 files left in every run.

Not yet done / not verified:
- Safari/iPadOS still untested on a device: the iOS 27 simulator's Safari would not open pages in this session.
  Real Dolby Vision output needs Apple hardware with a DV display; only unit-tested (record parsing, sample entry).
- Live re-test of the episode-jump fix (watch to the end).
- 4K reserve not yet measured on the live server (only locally at 1080p).
- Disk read-ahead: measured locally only (not on the live server or behind Cloudflare); not on Safari/iPad (OPFS sync
  access needs Safari 16.4+); CPU use not measured; sustained-playback figures only from runs while the page was
  visible (a hidden page pauses muted video). In the app's browser pane the site's storage quota was small, so the
  cache got 330–440 MB instead of 2 GB. The in-memory reserve is still a fixed 320 MB on desktops, not adapted.
- From the brief, not done in this round: more codecs/subtitles through the FFmpeg path, automatic source switching
  changes, Safari/iPhone device testing.
- Real provider accounts beyond TorBox; Safari/Firefox; mobile devices (the iOS Simulator panel would not attach in this session).
- The changes above are unit-tested and type-checked, not yet measured on the real iPad/server.
- Codec (FFmpeg/libav) rebuild for the changes listed in `mme/codecs/README.md`.
