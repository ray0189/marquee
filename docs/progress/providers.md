# Providers / smart playback (Phases 2, 3, 4-backend) — progress

Branch `wt/providers`. Status is updated at the end of each phase (see the bottom of this file for the API contract).

## Phase 2 — provider interface + TorBox adapter: done

- `api/app/providers/`: `errors.py` (ProviderError hierarchy), `base.py` (interface + capability tri-state),
  `resilience.py` (circuit breaker, hard timeouts, semaphore, single-flight, backoff), `registry.py` (config +
  strategies), `torbox.py` (adapter over the unchanged `app/torbox.py`), `media.py` (signed relay handles).
- `TorBoxError` now subclasses `ProviderError` (same name, same codes), so every existing `except TorBoxError` and the
  existing exception handler behave as before.
- playback / resolver / library / worker / admin status go through the registry. TorBox-only installs use the same
  endpoints, Redis keys and responses (test `test_torbox_play_flow_unchanged` pins the call sequence).

## Phase 3 — additional adapters + admin: done

Adapters: `realdebrid.py`, `alldebrid.py`, `premiumize.py`, `debridlink.py`, `offcloud.py`. Capability matrix and the
reasoning behind every "no"/"unknown": `docs/PROVIDERS.md`.

Official docs consulted on 2026-12-04 (only endpoints confirmed there are used):
- TorBox: https://api-docs.torbox.app/ (llms.txt index, rate-limits, errors, usenet, create_torrent, createstream,
  getstreamdata, usenet checkcached/requestdl/mylist pages). 300/min default, 60 uncached adds/hour, 429 RATE_LIMIT_EXCEEDED.
- Real-Debrid: https://api.real-debrid.com/ — instantAvailability is **not documented any more** (error 37 "Disabled
  endpoint"), so cache check = add + check `downloaded` + delete if not (cached-only mode). 250 req/min.
- AllDebrid: https://docs.alldebrid.com/ (changelog to 20/01/2025) — no `/magnet/instant`; `agent` no longer required;
  POST by default; `/v4.1/magnet/status`, `/v4/magnet/files`. 600 req/min.
- Premiumize: https://www.premiumize.me/api — `/cache/check` is POST; stream_link/transcode_status deprecated.
  (SwaggerHub + swagger.json URLs return 404.)
- Debrid-Link: https://debrid-link.com/api_doc/v2/* — JavaScript-rendered; read in the built-in browser. No cache
  endpoint; add-by-hash is cached-only by design.
- Offcloud: https://github.com/offcloud/offcloud-api README — /cache response undocumented → capability "unknown",
  fails safe (never starts a cloud download in cached-only mode).

Admin: `/api/admin/providers*` (contract below) + `web/src/pages/admin/ProvidersTab.tsx`; `AdminApp.tsx` gets only an
import, a tab id and one render line. The old Keys tab / `PUT /api/admin/settings/torbox` still work and write the
same `torbox_key` setting.

Tests: `api/tests/test_adapters.py` (httpx.MockTransport, bodies shaped like the docs): verify/auth/rate-limit/quota
mapping per provider, cached add → play (direct + RD HLS), not-cached cleanup (RD/AD delete), Offcloud fail-safe,
fall-through to the next provider, tri-state capabilities.

### streamvault review (ray0189/streamvault @ dce6441, cloned read-only to the scratchpad)
- Native TorBox search: it calls `https://search-api.torbox.app/{torrents|usenet}/imdb:<id>`. That host is **not in
  TorBox's official API docs** (api-docs.torbox.app), so it was not added as an indexer. Reusable concepts that were
  adopted in Marquee's provider layer instead: in-flight request coalescing (→ `resilience.single_flight`), per-provider
  cool-down after failures with Retry-After honoured on 429 (→ circuit breaker), short per-source timeouts so a slow
  provider can't block results (→ hard timeouts + progressive discovery).
- Usenet: it adds NZBs via `/usenet/createusenetdownload` with a `link` built from the search API. The official docs
  confirm `/usenet/checkcached`, `/usenet/createusenetdownload`, `/usenet/mylist`, `/usenet/requestdl`; Marquee's
  TorBox adapter implements `usenet_cached_status` only. Usenet discovery needs an NZB source Marquee doesn't have
  (Stremio addons return torrent hashes) — left for later, capability reported.
- Provider priority: a comma-separated priority list with aliases, TorBox sources grouped before external fallbacks.
  Marquee's equivalent is `providers.priority` + strategies; indexer (discovery) order is a separate concern.
- Ranking: cached-first, log-scaled seeders, size sanity bands per resolution (penalise tiny and absurd sizes rather
  than "largest wins"). The size-band idea is used in Phase 4's bitrate scoring.

## Phase 4 (backend) — smart playback & source selection: done

New: `api/app/smart.py` (device profile, device-aware scoring, playback path, editions/runtime), `api/app/recovery.py`
(failure ladder, exclusions), routes in `api/app/routes/playback_api.py`. Shared-file edits: `routes/watch.py`
(`PlayReq.provider` + SSE hook, 3 lines), `main.py` (router includes + ProviderError handler), `resolver.py`
(progressive discovery). `advanced.py` is used as-is — **no fields added or renamed**.

- Ranking: `release.score` stays the baseline (byte-identical lists without a device profile). `smart.evaluate`
  adjusts it per device for: target resolution (quality_mode auto/max/balanced/data_saver, max_resolution, display
  maxRes, explicit `resolution`), estimated bitrate (size·8 / TMDB runtime; per-resolution sanity bands so neither
  starved encodes nor 70 GB remuxes win by default), max_bitrate_mbps, throughput (measured > downlink·0.8), video
  codec vs device, hardware decode (`hw`), software-decode feasibility (cores/memGB), HDR/DV vs display (DV without
  HDR10 fallback demoted), audio codec, container/MSE, audio language, provider health (breaker) and fair-use quota,
  recent failures and title cool-downs. Cache state comes from the base score (+1000 confirmed, +400 unknown).
- Progressive discovery: `ready` SSE event once a confirmed-cached ≥1080p (or ≥ min_resolution if 720) source exists
  and `good_enough_wait_s` passed; indexers still stream afterwards; at `discovery_timeout_s` (default 12 s) pending
  indexers are cancelled with a `warning` listing them, and the list is cached 10 min instead of 2 h.
- Recovery: see `recovery.py` docstring; per-kind ladders, in-source steps once per (session, hash, provider), switches
  ≤ max_retries per session, hard cap 4·max_retries+6 answers, tried pairs never re-offered, title cool-downs
  (wrong_content 7 d, missing_audio 1 d, upstream_failure 30 min), provider-for-hash cool-downs, all Redis TTL'd and
  capped at 50 entries. `auto_switch=false` turns switching steps into `choose_source`.
- Tests: `api/tests/test_smart.py` (14): profile parsing, paths, "largest isn't best", quality modes, explicit res,
  failures/health/language, cuts, ladder order/bounds/settings, cool-down bounds+expiry, auth on all endpoints, plan,
  failure endpoint loop prevention, refresh auth + device binding, SSE with/without profile, progressive discovery.

### Test results (2026-12-05, `~/marquee-next/api/.venv/bin/pytest -q` in `api/`)
84 passed, 1 skipped (start: 49 passed, 1 skipped). Web: `npm run build` OK (pre-existing >900 kB chunk warning).

### Known limitations / next steps
- Usenet discovery not wired (no NZB source); TorBox adapter only reports usenet cache status.
- Real-Debrid library sync is bounded to the 50 newest finished torrents (one info call each).
- Offcloud cache answers are unreadable without documented response shape → effectively cached-only = refused.
- Debrid-Link transcode endpoints not used (fields unverified).
- Hosted e2e (`tests/e2e`) not re-run (needs Docker).
- Quota (`pv:quota:*`) is refreshed only on admin "Check now"/status checks, not continuously.

## API contract (for the player UI / other agents)

All viewer endpoints need the invite session (cookie `mq` or `X-MQ-Session`), i.e. `require_link`.

### Device profile (JSON; send as `device` query param — plain or base64url JSON, ≤1 KB — or `X-MQ-Device` header, or `device` in POST bodies)
```json
{"maxRes":2160,"hdr":true,"dv":false,"hevc":true,"av1":false,"vp9":true,"ac3":true,"eac3":true,"dts":false,
 "truehd":false,"mse":true,"wcodecs":true,"hw":["avc","hevc"],"cores":8,"memGB":8,"downlinkMbps":10,
 "measuredMbps":42.5,"engine":"auto"}
```
All optional; unknown keys ignored; invalid profile = treated as absent. `engine`: auto|mme|legacy.

### SSE `GET /api/streams/{movie|tv}/{tmdb_id}?season&episode&device=<profile>`
Existing events unchanged. Additions:
- every item may carry `providers: ["torbox", ...]`; items from providers without a cache-check API carry
  `cache: "unknown"` (and `cached: false`).
- with a profile: `streams`/`ready` events get `"device": true` and items re-ordered and extended with
  `device_score, path, reasons[], est_bitrate_mbps, runtime_min, cut[], excluded`.
- new `{"type":"ready","reason":"good_enough"|"complete"|"timeout","best":"<hash>","ms":1234,"items":[top 10]}` —
  sent at most once; the player may auto-start on `best` (if `auto_source`). More `indexer`/`streams` events may follow.
- new `{"type":"warning","message":"Some indexers were too slow and were skipped","skipped":["name"]}`.

### `POST /api/play` — unchanged plus optional `"provider": "realdebrid"` (play this hash on that provider).
Non-TorBox responses add `"provider"`; relay URL is `/api/pmedia/<sig>` (same semantics as `/api/media/<sig>`).
New 409 codes: `NO_TRANSCODE` (provider can't transcode), `PROVIDER_UNAVAILABLE`.

### `POST /api/playback/plan`
Request: `{"media_type":"movie","tmdb_id":1,"season":null,"episode":null,"device":{...}?,"prefs":{"quality_mode":"auto|max|balanced|data_saver","max_resolution":2160,"max_bitrate_mbps":0,"provider_transcoding":"never|fallback|prefer","preferred_audio_language":"en","resolution":1080}?,"limit":20}`
Response:
```json
{"candidates":[{"hash":"…","title":"…","size":6000000000,"cached":true,"cache":"unknown?","providers":["torbox"],
  "release":{"resolution":1080,"source":"web-dl","codec":"avc","hdr":[],"audio":["aac"],"container":"mp4","flags":[]},
  "score":1450,"device_score":1430,"path":"native|remux|mme_webcodecs|mme_wasm|provider_transcode",
  "reasons":["…"],"est_bitrate_mbps":6.7,"runtime_min":120,"cut":[]}],
 "auto_source":true,"auto_switch":true,"max_retries":3,"quality_mode":"auto","target_resolution":1080,"runtime_min":120}
```
Uses the cached source list, else runs discovery until `ready`. Excluded (cool-down) hashes are omitted.
Errors: 401, 404 `NO_IMDB`, 422 `EPISODE`.

### `POST /api/playback/failure`
Request: `{"session_id":"<8-64 [A-Za-z0-9_-], one per playback session>","media_type":"movie","tmdb_id":1,"season":null,"episode":null,"hash":"<40 hex>","provider":"torbox"?,"kind":"network_interrupt|url_expired|upstream_failure|unsupported_format|decoder_error|insufficient_throughput|software_decode_overload|missing_audio|persistent_buffering|wrong_content","position":612.4,"duration":7200?,"engine":"mme|legacy|native"?,"path":"<path>"?,"measured_mbps":8.5?,"device":{...}?}`
Response:
```json
{"action":"recover_session|refresh_url|reconnect|alt_engine|provider_transcode|next_source|next_provider|lower_quality|choose_source|give_up",
 "next":{candidate as in plan, plus "provider" for next_provider}|null,
 "exclude":["hash", ...],
 "position":{"seconds":609.4,"rule":"absolute|proportional"},
 "attempt":3,"switches_left":1,"alternatives":[candidates, only for choose_source]}
```
Client handling: `recover_session` = reinitialise the current engine/session at `position`; `refresh_url` = call
`/api/playback/refresh`; `reconnect` = reopen the same URL; `alt_engine` = switch MME⇄legacy; `provider_transcode` =
`/api/play` with `mode:"hls"`; `next_source`/`lower_quality` = `/api/play` with `next.hash`; `next_provider` =
`/api/play` with the same hash and `provider: next.provider`; `choose_source` = show `alternatives` to the viewer;
`give_up` = show an error. Rate limit 60/min per link (429 `SLOW_DOWN`).
Position rule: `absolute` → seek to `position.seconds`; `proportional` (different cut/edition) → seek to
`position.seconds * new_duration / old_duration` once the new source's duration is known (absolute until then).

### `POST /api/playback/refresh`
Request: `{"media_type","tmdb_id","season","episode","hash","provider"?,"mode":"direct|hls","audio_index"?,"subtitle_index"?}`
Response: identical to `/api/play`. Drops the cached URLs for that file, asks the provider for a new one, issues new
device-bound relay handles. 403 `SOURCE_UNKNOWN` if the hash was never listed for the title; 30/min per link.

### Admin (all `require_admin`), prefix `/api/admin/providers`
- `GET ""` → `{"strategy","priority":[names],"preferred","manual","enabled":{name:bool},"order":[names in use],"providers":[P]}`
  where P = `{"name","label","docs","configured","last4","enabled","source"?(torbox: admin|env),"capabilities":{cap:"supported|unsupported|unknown"},"breaker":{"fails","open","open_until"},"health":{"ok","ms","at","kind"?,"code"?}|null}`
  (caps: cache_check, transcoding, usenet, range_requests, audio_track_selection, subtitle_selection, ip_independent_urls, library)
- `PUT /config` `{"strategy":"auto|preferred|priority|manual","priority":[...],"preferred"?,"manual"?}` → overview; 422 for unknown names / missing preferred|manual.
- `PUT /{name}` `{"enabled":bool}` → P.
- `PUT /{name}/credentials` `{"key":"…"}` → verified first (422 `{code,kind,message}` on failure) → P + `"account":{"premium","expires_at","plan","quota_used"}`.
- `DELETE /{name}/credentials` → P (TorBox env key still applies).
- `POST /{name}/verify` → P + `"ok"`, `"account"` or `"error":{kind,code,message}`, `"checked_ms"`.
- `POST /{name}/reset` → `{"ok":true,"breaker":{...}}`.
- `GET /api/admin/status` gains `"providers":[P]`; `library.provider` names the provider behind the library index.
