# Progress: Phase 9 (Backup & Restore) and Phase 10 (Migration + handover)

Branch `wt/backup`. Started from draft PR #2 (`origin/feature/portable-backups` @ 571bfc8), cherry-picked with
authorship kept (commit "feat: encrypted portable migration backups in admin"), then evolved.

## Phase 9 — status: done (tests below); PostgreSQL end-to-end not run (no Docker)

Decisions
- **Format v2** (`app/backup_crypto.py`): chunked AES-256-GCM STREAM (counter + last-chunk flag in nonce, header hash
  as AAD), scrypt N=2^15 r=8 p=1 → HKDF. Chosen over Fernet because memory stays flat (2 GB VPS) and no base64
  inflation. Version 1 (PR #2 Fernet JSON) files are still accepted and converted (`restore.convert_legacy`);
  `app/portable_backup.py` is kept unchanged for that and for its offline `restore` CLI.
- Payload (`app/backup_data.py`): gzip NDJSON, tables links/devices/history/settings/audit_log + session secret;
  end record with counts, per-table sha256 (canonical rows, identical on PG and SQLite) and payload sha256.
  `version.SCHEMA_VERSION = 2` (must be bumped when a backed-up table changes; documented in version.py).
- Excluded tables (`app/ops_models.py`): backup_runs, app_state, restore_journal, migrations, migration_nonces.
- **Safe restore** (`app/restore.py`): API only stages (`/data/restore/pending.json` + staged file + derived key);
  `python -m app.restore boot` in `api/docker-entrypoint.sh` applies before uvicorn starts: advisory lock, refuses if
  any `application_name='marquee-app'` connection exists (set in `db.py` via asyncpg server_settings), sha256 re-check,
  mandatory pre-restore safety backup (sealed with the password typed at staging), single transaction incl.
  `restore_journal` row, then atomic secret write (`session_secret.prev` kept), journal file for crash recovery.
  No Docker socket anywhere.
- Destinations (`app/backup_service.py`): local `/data/backups` always; NAS path must resolve under
  `/backups:/mnt:/media:/nas` (env `MARQUEE_BACKUP_ROOTS`); S3 via `app/s3sig.py` (own SigV4, httpx, no boto3).
- Schedule: `worker.backup_loop` → `backup_service.scheduled_tick()` every 60 s; retention per target for
  `scheduled` kind only; failures → BackupRun failed + audit `backup_failed` + `app_state.backup_alert` banner.
- No new dependencies. Upload is a raw `application/octet-stream` body (python-multipart is not a runtime dep).

Docs relied on (fetched 2026-12-04)
- AWS SigV4 S3 header auth + the 4 worked examples (used as test vectors; all 4 match):
  https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html (content read via the mirror
  https://docs.aws.eu/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html; the .com page is a JS shell)
- Path-style still supported in all regions: https://docs.aws.amazon.com/AmazonS3/latest/userguide/VirtualHosting.html
- R2: endpoint `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`, region `auto`, ListObjectsV2/Put/Get/Delete supported:
  https://developers.cloudflare.com/r2/api/s3/api/ ; token "Object Read & Write" scoped to buckets:
  https://developers.cloudflare.com/r2/api/s3/tokens/ . R2 path-style vs virtual-host: **not stated on those pages**
  (path-style is the default here; virtual-hosted is selectable).
- B2: endpoint `https://s3.<region>.backblazeb2.com`, SigV4 only, path-style supported:
  https://www.backblaze.com/docs/cloud-storage-call-the-s3-compatible-api ; key capabilities
  https://www.backblaze.com/docs/cloud-storage-application-keys (page marked stale). Signing region = endpoint
  region is inferred, not stated.
- Generic SigV4 test suite (get-vanilla): not located in official docs; not used.

API contract (all under `/api/admin/backup`, admin auth)
- `GET /status`, `PUT /config {config, password?, s3_secret?}`, `POST /test-target {target}`,
  `POST /run {password?, targets[]}`, `GET /runs/{id}/download`, `DELETE /runs/{id}`, `DELETE /alert`,
  `POST /upload` (raw body) → `{upload_id}`, `GET /remote/{local|nas|s3}`, `POST /remote/fetch {target,name}`,
  `POST /inspect {source:{upload_id|run_id}, password}`, `POST /restore/stage {source,password,confirm:"REPLACE ALL DATA"}`,
  `DELETE /restore/pending`. The old `POST /api/admin/backup/export` (PR #2) was replaced.

Shared files touched: `db.py` (application_name connect arg; import ops_models), `main.py` (router include),
`worker.py` (backup_loop), `routes/admin.py` (removed PR #2 export route), `AdminApp.tsx` (import + tab),
`tests/conftest.py` (MARQUEE_DATA_DIR temp dir), `README.md`, `api/docker-entrypoint.sh`.

## Phase 10 — status: done (tests below); PostgreSQL/Docker/Cloudflare not exercised (no Docker)

Decisions
- **Pull-based handover**: only the source opens connections (source → destination admin API), so a NAS behind
  NAT can migrate to a VPS. The destination publishes a signed handover envelope in its status; the source fetches
  it, validates (prior approval, single-use 24 h token, package hash, fingerprint hash, destination instance + key
  fingerprint, nonce, timestamp, HMAC d2s), deactivates, and POSTs a signed ack (resent until received). The
  destination activates only on a valid ack.
- Pairing: 100-bit code, HKDF → lookup + proofs; X25519 (`cryptography`) → K → per-direction MAC keys, AES-GCM enc
  key, package key. Peer requests: ts (±300 s) + nonce (persisted `migration_nonces`) + HMAC; responses signed.
- Migration key material sealed with `/data/instance_key` (localdata.seal_local), not the session secret, so the
  destination can still read it after the restore replaced its secret.
- Package = Phase 9 backup format with a raw key; destination stages it via `restore.stage` (recovery key from the
  recovery password entered at "Receive a migration"); applied by the Phase 9 offline helper on restart.
- Verification: per-table count + sha256 of canonical rows (audit_log only up to the snapshot's max id), signing
  secret fingerprint, invite tokens decrypt to their hashes, provider keys readable, Redis ping, disk.
- `maintenance.py`: modes normal/frozen/standby/deactivated in `app_state` + `/data/maintenance.json` (deactivated
  wins if either says so) + Redis/in-process cache; ASGI middleware (registered in main.py) returns 503
  `{code: MAINTENANCE, mode, message}`; admin GETs and `/api/admin/{backup,migration}` stay allowed; worker loops
  pause; `/api/health` now also returns `mode` and a 16-hex `instance` (status stays 200: compose healthcheck and
  deploy.sh unchanged).
- CLI: `python -m app.cli mode`, `python -m app.cli reactivate --i-understand`.
- `config.py`: secret file path follows `MARQUEE_DATA_DIR` (default unchanged `/data/session_secret`).
- Cloudflare: no API calls. Replica behaviour per
  https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/deploy-replicas/
  ("Traffic will be sent to all cloudflared processes associated with the tunnel"). Service token headers per
  https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/ (`CF-Access-Client-Id`, `CF-Access-Client-Secret`).

API contract
- Admin (`/api/admin/migration`): `GET ""`, `POST /destination/start {recovery_password}` → `{id, code, expires_at}`,
  `POST /source/pair {dest_url, code, cf_access_client_id?, cf_access_client_secret?}`,
  `POST /{id}/freeze {confirm:"FREEZE", approve_handover}`, `POST /{id}/approve`, `POST /{id}/sync`,
  `POST /{id}/handover` (destination), `POST /{id}/check-public` (destination), `POST /{id}/cancel`.
- Peer (`/api/admin/migration/peer`, destination only): `POST /pair`, `GET /{id}/status`, `POST /{id}/begin`,
  `PUT /{id}/chunk?offset=`, `POST /{id}/complete`, `POST /{id}/approval`, `POST /{id}/ack`, `POST /{id}/cancel`.
- Viewer API in a migration mode: HTTP 503 `{"detail": {"code": "MAINTENANCE", "mode", "message"}}` (frontend
  shows the message via the existing ApiError path; a dedicated viewer screen is not built).

## Test results (2026-12-05, M1, Python 3.12 venv)
- `cd api && ~/marquee-next/api/.venv/bin/pytest -q` → **81 passed, 1 skipped** (baseline before Phases 9/10: 49 passed, 1 skipped)
- `tests/test_backup.py` 21 passed; `tests/test_migration.py` 9 passed (end-to-end uses a second Marquee process,
  `tests/peer_server.py`, on 127.0.0.1).
- `cd web && npm run build` → builds (pre-existing >900 kB chunk warning only).
- Manual UI check in the Browser pane against a local API (SQLite + fakeredis): Backup tab create → list →
  Restore… → Check backup (preview) → stage (banner with restart instructions) → cancel; Migration tab start screen
  → Receive a migration (pairing code shown) → cancel. Found and fixed: pairing code disappeared when the card
  re-rendered; table cell spacing.

## Known limitations / not done
- Not run on PostgreSQL / in Docker (daemon unavailable): advisory lock, `pg_stat_activity` check, `LOCK TABLE`,
  sequence reset, entrypoint hook, NAS mount permissions, real S3/R2/B2. PG statements are unit-checked with a stand-in.
- Viewer frontend has no dedicated "server moving" screen; it shows the 503 message through existing error paths.
- Package and backups are built in one pass in the event loop of the process making them (API for manual backups,
  worker for scheduled/migration); very large databases would block that process while it runs.
- The handover token travels inside the signed status response in clear (useless without the MAC key); the
  token delivery itself is AES-GCM encrypted.
- `SCHEMA_VERSION` must be bumped by any agent that adds a column to a backed-up table (see version.py);
  new tables are only backed up once added to `backup_data.TABLES`.
- Admin auth failures still write audit rows on a deactivated source (local audit only).
