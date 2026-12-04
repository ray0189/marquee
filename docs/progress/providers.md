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
