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
