# Progress: Phases 7 (advanced admin + monitoring), 8 (Cloudflare), server efficiency

Branch `wt/admin`. Status: **done**, except for the open items listed at the end.

## Test results (real runs, 2026-12-05, M1 / Python 3.12 venv)

| Suite | Command | Result |
|---|---|---|
| API (all) | `cd api && ~/marquee-next/api/.venv/bin/pytest -q` | **81 passed, 1 skipped** (baseline 49 + 32 new) |
| New: advanced/monitor/metrics | `pytest -q tests/test_admin_ops.py` | 13 passed |
| New: Cloudflare | `pytest -q tests/test_cloudflare.py` | 19 passed (all HTTP mocked with `httpx.MockTransport`) |
| Web | `cd web && npm run build` | builds (only the existing >900 kB chunk warning) |
| Compose | `docker compose --profile tunnel config --quiet` | valid (CLI only; the daemon isn't running) |

Not run: a Docker image build and the Caddy runtime. The `Caddyfile` and `Dockerfile.web` changes are **untested
in a container**: no Docker daemon and no caddy binary here. See open items.

## Phase 7: advanced settings

* `api/app/advanced.py` (shared contract). No existing field was renamed. Added:
  * `runtime.library_sync_minutes` (5) and `runtime.search_ingest_hours` (24), both wired in the worker;
  * `SECTIONS`, `META` (labels/tooltips), `field_metadata()` (type, default, choices, min/max/max_length, unit and
    restart flag, all derived from the pydantic models), `changed_paths()`, `reset_section()`.
* `api/app/routes/ops.py`:
  * `GET /api/admin/advanced` returns `{playback, runtime, restart_required_fields}`.
  * `GET /api/admin/advanced/meta` returns `{sections: {playback: [field…], runtime: [field…]}, restart_required_fields}`.
  * `PUT /api/admin/advanced` takes a partial `{playback?: {...}, runtime?: {...}}`. Unknown sections or fields
    get 422 `UNKNOWN_FIELD`; out-of-range values get 422 `INVALID` with `errors[{path, message}]`; the audio
    language must match `^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$`. It returns the saved value plus `changed[]` and
    `restart_required[]` (the changed fields that are in `RESTART_REQUIRED`). Changes are audited.
  * `POST /api/admin/advanced/reset[?section=playback|runtime]` returns the same shape.
  * `GET /api/playback/defaults` (`require_link`) returns **only** `PlaybackDefaults`.
* UI: `web/src/pages/admin/AdvancedTab.tsx`. Grouped sections, tooltips, "Restart required" badges, a reset per
  section and for everything, client validation driven by the server metadata, save/discard. There are no unsafe
  controls: no secrets, no free-form URLs.

### Wiring of runtime settings

| Field | Status |
|---|---|
| `worker_concurrency` | wired: TMDB ingest semaphore in `worker.py`, read at worker start (restart required). **Behaviour change:** ingest concurrency was a hard-coded 6; it now defaults to 2. Ingest gets slower (daily job), and CPU peaks drop on 1 vCPU. |
| `library_sync_minutes`, `search_ingest_hours` | wired in `worker.py`, read every loop (no restart) |
| `stream_cache_minutes` | **not wired**: lives in `resolver.py` (provider-layer agent). Change: `resolver.py` line ~163 `redis.setex(ck, 7200 if items else 120, …)` → `(await advanced.get()).runtime.stream_cache_minutes * 60 if items else 120`. |
| `api_concurrency` | **not wired**: belongs to the provider/indexer request path. Suggest a per-process `asyncio.Semaphore` created lazily from `advanced.get()`; if it's created once, add `"runtime.api_concurrency"` to `RESTART_REQUIRED`. |
| `discovery_timeout_s`, `good_enough_wait_s` | **not wired**: resolver (provider-layer agent). |
| `metadata_cache_minutes` | **not wired**: every `tmdb.req` caller passes an explicit TTL (600 s … 86400 s), so there is no default to replace without changing behaviour. Options: treat it as a cap, or drop it. Left for the owner of the contract to decide. |

## Phase 7: monitoring

* `api/app/monitor.py`, `GET /api/admin/monitor`:
  * CPU: `/proc/stat` deltas (host %), cgroup v2 `cpu.stat` `usage_usec` deltas against `cpu.max` (container %),
    and `os.getloadavg()`.
  * Memory: cgroup `memory.current`/`memory.max`, with `/proc/meminfo` as a fallback.
  * Storage: `statvfs` on `MONITOR_DISK_PATHS` (default `/data`). The backup folder is mounted only in the backup
    sidecar. Mount it read-only into `api` and add it to the env var to monitor it.
  * Network: `/proc/net/dev` deltas (lo excluded).
  * Sampling: the previous sample is reused when it is 0.25–300 s old; otherwise two samples are taken 0.25 s apart.
  * Services: PostgreSQL (`SELECT 1` latency, connections, max_connections, db size, pool checked-out), Redis (PING
    latency, used_memory, maxmemory, policy, evicted_keys), Meilisearch (`/health`, `/stats`), the worker
    heartbeat, and `provider_health()`.
  * Playback: counters with the `playback.` prefix; API: per-route-group p50/p95/max.
  * Paths are injectable (`MONITOR_PROC_ROOT`, `MONITOR_CGROUP_ROOT`, or function args). Each probe degrades to
    `{"status": "unavailable"}` (macOS) and never raises.
* **Hook for the provider layer:** `monitor.provider_health()` must return
  `{"status", "providers": [{"name", "status", …}]}`. Today it uses `torbox.user_me_cached()` (60 s cache). Replace
  the body; keep the shape and never return e-mails or keys.
* `api/app/metrics.py`:
  * `await metrics.incr("playback.failure")` / `"playback.recovered"` etc. **The playback layer should call
    these.** They never raise. Names are sanitised, and there are at most 64 counters, each kept as a total plus
    hourly buckets (26 h TTL).
  * Timing middleware (`metrics.install(app)`): groups come only from router prefixes and the static segments of
    the matched route template. 404s go to `unmatched`, and there are at most 40 groups, each a list of the last
    200 samples. `/api/health` is skipped. Streaming routes measure time to first byte. Cost: one pipelined Redis
    round trip per API request, plus 1–2 small set checks.
* `worker.py` writes `worker:heartbeat` (JSON: at, pid, started_at, per-loop runs/failures/last_run_at/last_ok_at/
  last_ms/interval_s/last_error) every 30 s and after each loop. The monitor marks it stale after 180 s.
* UI: `web/src/pages/admin/MonitorTab.tsx`. Refreshes every 5 s and pauses while the tab is hidden (`usePoll.ts`).

## Phase 8: Cloudflare

* `api/app/cloudflare.py` holds the config model, token handling, checks, overall state, `.env` lines, and
  plan/apply. `api/app/routes/cloudflare.py` serves `/api/admin/cloudflare`:
  * `GET ""` returns `{config, token:{set,last4}, configured, state, last_verify, env, permissions, states}`.
  * `PUT /config`, `PUT /token`, `DELETE /token`, `DELETE ""`.
  * `POST /verify`, `POST /plan`, `POST /apply {plan_id, confirm:true}`. Apply needs mode `automated`.
  * One shared rate limit covers verify, token check, plan and apply: 6/min.
* Global API Keys (37 hex) are refused before any network call. The token is stored with `secret=True`. Tests
  assert it never appears in responses, the audit log, or the raw DB value.
* Each overall state (configured/connected/verified/degraded/disconnected/unknown) is reached by a test, plus a
  pure table test of `overall()`.
* UI: `web/src/pages/admin/CloudflareTab.tsx`, a guided wizard: mode, hostnames, tunnel and `.env` block, token
  with the permissions table, review/apply, verify.
* Docs: `docs/CLOUDFLARE.md` covers setup, permissions, states, egress/privacy, caching, the ToS note on media
  relay, WAF, rate limiting (incl. `/api/join`), Access, cache rules, R2 (links to `docs/BACKUP-RESTORE.md`, which
  the backup agent writes).
* Doc URLs relied on are listed at the end of `docs/CLOUDFLARE.md`. Two points are unverified:
  * the wire form `name.exact=` for the DNS list filter; failure mode is "no record" (fail), never a false pass;
  * whether a catch-all ingress rule is required (the docs don't say). Marquee keeps or adds `http_status:404` last
    either way.

## Server efficiency (measured where possible)

| Item | Before | After | Evidence |
|---|---|---|---|
| Admin overview polling | every 3 s, also in hidden tabs; `/api/admin/status` = **5 DB queries** + ~10 Redis calls + the TorBox lookup (60 s cache) | every 10 s, **stopped while hidden** | query count measured in `test_query_counts_per_admin_request`: 100 → 30 DB queries/min per open admin tab, 0 when hidden |
| `/api/admin/advanced` (settings cache warm) | n/a | 0 DB queries | same test |
| `/api/admin/monitor` | n/a | 1 DB query (sqlite; 4 on PostgreSQL) | same test |
| Static asset compression | Caddy gzips on every response | prebuilt `.br`/`.gz` served by `precompressed br gzip` | Measured on this build: 56 files, 20.8 MB raw → 6.6 MB gzip-6 → 5.2 MB brotli-11 (−21 % bytes vs gzip). gzip-6 of all of them took 1.25 s CPU on an M1 (the per-cold-client cost Caddy no longer pays; a VPS core is slower). Build-time cost: ~35 s for brotli-11. **Container not built/tested.** |
| PostgreSQL pool | SQLAlchemy default 5 + 10 overflow per process | `DB_POOL_SIZE` = 5, `DB_MAX_OVERFLOW` = 5 (env); max 30 connections for 3 processes | config only |
| Meilisearch | unbounded indexing memory/threads | `MEILI_MAX_INDEXING_MEMORY` = 192 MiB (bytes), `MEILI_MAX_INDEXING_THREADS` = 1 (env-overridable) | not measured |
| Container memory | none | `mem_limit` guard rails, env-overridable: web 128m, api 640m, worker 384m, postgres 512m, redis 448m, meili 512m, backup 256m, cloudflared 128m | **estimates, not measurements.** Caps, not reservations (sum > 2 GB on purpose) |
| Worker | library sync 5 min, ingest daily at concurrency 6 | same intervals (now configurable), ingest concurrency 2 | not measured |

Other traffic reviewed in the web app: the player saves its position every 15 s **only while playing** (fine), the
URL token refreshes at half its 6 h life, and the hero carousel makes no requests. Nothing else polls. The Redis
connection pool was left unbounded: a plain `max_connections` raises errors instead of waiting, which is riskier
than the cost it saves.

## Shared files touched (small, additive)

`api/app/main.py` (3 router includes + `metrics.install`), `api/app/config.py` (2 pool fields), `api/app/db.py`
(pool kwargs for PostgreSQL only), `api/app/worker.py` (heartbeat, intervals), `api/app/advanced.py` (fields +
metadata), `web/src/pages/admin/AdminApp.tsx` (3 imports + 3 tab entries + the Overview uses `usePoll` at 10 s),
`compose.yaml`, `deploy/Caddyfile`, `deploy/Dockerfile.web`. No new dependencies.

## Open items / next steps

1. Build `deploy/Dockerfile.web` and check:
   * `curl -sI -H 'Accept-Encoding: br' http://localhost:8080/assets/<x>.wasm` → `Content-Encoding: br` and
     `Content-Type: application/wasm`;
   * `.woff2` → `font/woff2`;
   * the SPA fallback still serves `index.html`.
   If `header >Content-Type` misbehaves, drop those two lines (they are cosmetic).
2. Check real memory use (`docker stats`) on a 2 GB VPS, then tune the `mem_limit` defaults.
3. Provider-layer agent: replace `monitor.provider_health()`, call `metrics.incr("playback.failure" |
   "playback.recovered" | …)`, and wire `stream_cache_minutes`, `api_concurrency` and `discovery_timeout_s` as
   described above.
4. Decide what `metadata_cache_minutes` should mean (see the wiring table).
