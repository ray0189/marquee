# Backup & Restore

Marquee has two backup mechanisms. Both can run at the same time.

| | Encrypted backups (Admin → Backup & Restore) | Nightly `backup` container |
|---|---|---|
| What | Application data + signing secret, one encrypted file | `pg_dump` of the whole database + `session_secret` copy |
| Protection | AES-256-GCM, password (scrypt) | none (plain gzip; protect the folder) |
| Where | `/data/backups` in the appdata volume, plus a NAS folder or S3 / R2 / B2 | `./backups` (or `BACKUP_DIR`) on the host |
| Restore | From the admin panel, applied on restart, with a safety backup first | by hand with `psql` (docs/SETUP.md) |

## What a backup contains

Everything that lives in PostgreSQL and matters:

- invite links (the token hash and the encrypted token, so the admin can still show each URL),
- devices, including their session hashes (signed-in devices stay signed in),
- watch history,
- settings: the admin password hash, provider and TMDB keys (still encrypted), quality, sources, playback and
  advanced settings (`advanced`), backup settings, the public watch URL, and Cloudflare settings when stored there,
- the audit log,
- the **session signing secret**. It signs every viewer session and derives the key that encrypts stored
  credentials and invite tokens. Restoring it with the data is what keeps invite links, sessions and stored keys
  working after a restore or on another server.

Not included, on purpose:

- **Redis**: rate limits, short-lived caches and the TorBox library index. The worker rebuilds the index within
  five minutes (library sync); everything else refills on use.
- **Meilisearch**: the title search index. The worker re-ingests it (daily, or at start when empty); search falls
  back to TMDB meanwhile.
- This installation's own operational state: backup history, maintenance mode, migration state, local keys.
- `.env` and Docker configuration (domains, `CLOUDFLARE_TUNNEL_TOKEN`, `POSTGRES_PASSWORD`, `ADMIN_TOKEN`, keys set
  only in the environment). Keep a copy of `.env` yourself.

## File format

`marquee-YYYYMMDDTHHMMSSZ-<kind>-<id>.mqbk`, plus a `.json` sidecar manifest (no secrets: versions, created_at,
row counts per table, sizes, sha256 of the file and of the payload).

- Header (readable, authenticated): format version (2), app version, schema version, created_at, KDF parameters.
- Body: gzip-compressed records, encrypted in 256 KiB chunks with AES-256-GCM (the STREAM construction: chunk
  counter and a final-chunk flag in the nonce, the header hash as associated data). Reordered, dropped, appended or
  edited data and truncated files are all rejected.
- Key: scrypt (N=2^15, r=8, p=1) of the password, then HKDF-SHA256. Only the `cryptography` package is used.
- Inside, an end record repeats the counts, a sha256 per table and a sha256 of the whole payload; restore checks
  all of them.

Why not Fernet (the earlier portable format)? Fernet needs the whole backup in memory and grows it by a third with
base64. Chunked AES-GCM keeps memory flat, which matters on a 2 GB VPS. Old version 1 files (the `.json` portable
backups) can still be uploaded and restored: they are converted on the fly.

Compatibility: a backup restores into a Marquee with the same or a newer schema version (columns added later stay
empty). A backup from a newer schema is refused with a message to update first.

## Making backups

- **Now**: Admin → Backup & Restore → Back up now. Enter a password (12+ characters) or leave it empty to use the
  automatic-backup password. Tick NAS / S3 to copy it there too. Download it with the button in the list.
- **Automatically**: tick "Make an encrypted backup automatically", choose the interval, how many to keep and where
  to copy them, set the backup password and save. The **worker** process checks every minute whether one is due.
  A failed backup is retried after an hour.
- **Retention**: only automatic backups are deleted automatically (the oldest beyond "Keep", separately on this
  server and on the copy target). Manual backups are never deleted automatically. Safety backups made before a
  restore: the newest 5 are kept.
- **Failures** (password missing, disk full, NAS not mounted, S3 refused) are shown as a red banner in the tab, kept
  in the list with the reason, and written to the audit log.

Store the backup password in a password manager. Marquee keeps it encrypted in its database, so it is lost with the
server; nobody can open a backup without it.

### NAS folder

Mount the share into the api and worker containers under `/backups`, `/mnt`, `/media` or `/nas` (other paths are
refused) with a `compose.override.yaml` next to `compose.yaml`:

```yaml
services:
  api:
    volumes: ["/volume1/backups/marquee:/backups"]
  worker:
    volumes: ["/volume1/backups/marquee:/backups"]
```

The folder must be writable by uid 10001 (the `marquee` user in the container). Then set the NAS folder to
`/backups` and press Test.

### S3-compatible storage

Marquee signs requests itself (AWS Signature Version 4, path-style by default) with plain HTTPS: PUT, GET,
ListObjectsV2 and DELETE on one bucket and prefix. No other call is made.

| Provider | Endpoint | Region | Credentials (least privilege) |
|---|---|---|---|
| Cloudflare R2 | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` | `auto` | R2 API token with **Object Read & Write**, limited to the one bucket |
| Backblaze B2 | `https://s3.<region>.backblazeb2.com` | the region in the endpoint, e.g. `us-east-005` | application key restricted to the bucket with `listFiles`, `readFiles`, `writeFiles`, `deleteFiles` |
| AWS S3 | `https://s3.<region>.amazonaws.com` | the bucket's region | IAM policy allowing `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` on `arn:aws:s3:::BUCKET/PREFIX*` and `s3:ListBucket` on the bucket (condition `s3:prefix`) |

`deleteFiles`/`DeleteObject` is only needed for retention; without it old backups simply accumulate. The secret
access key is stored encrypted and never sent back to the browser (the panel only shows "set").
References: [AWS SigV4 for S3](https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html),
[path-style status](https://docs.aws.amazon.com/AmazonS3/latest/userguide/VirtualHosting.html),
[R2 S3 API](https://developers.cloudflare.com/r2/api/s3/api/), [R2 tokens](https://developers.cloudflare.com/r2/api/s3/tokens/),
[B2 S3 API](https://www.backblaze.com/docs/cloud-storage-call-the-s3-compatible-api),
[B2 application keys](https://www.backblaze.com/docs/cloud-storage-application-keys).

## Restoring

A restore never replaces data, or the signing secret, while the API or worker is running.

1. **Choose** a backup: upload a file, browse the NAS / S3 copy, or press "Restore…" on one in the list.
2. **Check** it with its password. The whole file is decrypted and verified; you see when and by which version it
   was made, the counts of links / devices / history / settings / audit entries, and whether its signing secret is
   the same as this server's.
3. **Stage** it by typing `REPLACE ALL DATA`. The file and the key it needs go to `/data/restore` (only readable by
   the container user). Marquee keeps running normally: anything changed from now until the restart is replaced.
4. **Apply** it by restarting the app on the server:

   ```sh
   docker compose stop api worker
   docker compose up -d
   ```

   Before uvicorn starts, the api container's entrypoint runs `python -m app.restore boot`, which:
   - takes a PostgreSQL advisory lock (the worker container, starting later, waits) and refuses if any other
     Marquee process is still connected to the database after 30 s (so `docker compose restart api worker` works,
     but a restart of only the api while the worker keeps running does nothing: the panel shows the reason and the
     app starts as before);
   - re-checks the staged file's sha256;
   - writes a **safety backup** of the current data (`…-pre-restore-….mqbk`, same password). If that fails, nothing
     is restored;
   - replaces all backed-up tables in **one transaction**, which also records the restore id;
   - then writes the restored signing secret atomically (the old one is kept as `/data/session_secret.prev`);
   - drops the per-link/device cache keys in Redis.

   The same can be run by hand: `docker compose stop api worker && docker compose run --rm --no-deps api python -m app.restore apply && docker compose up -d`.
   `python -m app.restore status` shows what is staged and the last result; `… cancel` discards it.

If the process dies part-way: before the commit nothing changed and the next start simply tries again (up to three
times, then the panel asks you to stage again); after the commit, the next start sees the journal
(`/data/restore/journal.json`) and the recorded restore id, and finishes writing the secret. The data and the secret
can't end up from different backups.

`SESSION_SECRET` in `.env`: if you set it yourself, a restore can't replace it. Restoring a backup with a different
secret is then refused; remove the line from `.env` (the secret is then kept in the data volume) or set it to the
backup's value.

After a restore, sign in to the admin panel with the **restored** admin password.

## Disaster recovery on a new machine

1. Install Marquee on the new machine (docs/SETUP.md) and open the admin panel.
2. Restore the downloaded backup as above. The new server now has the old signing secret, so existing invite links
   and signed-in devices keep working once the domain points at it.
3. If the public address changed, update it under Keys → Share URL.

To move a running installation without downtime and without two servers serving at once, use **Migration**
(docs/MIGRATION.md) instead.

## Tests

`api/tests/test_backup.py`: format round trip, wrong password, tampering (edited byte, reordered chunks, appended
bytes, edited header), truncation, unsupported format, newer schema refused, version 1 import, full database round
trip with invite link still accepted afterwards, safety backup contents, crash after commit (secret finished on next
start), crash inside the transaction (nothing changed, retried), refusal while other processes are connected,
`SESSION_SECRET` policy, scheduler and retention, failure alerts, the four AWS SigV4 worked examples, the S3 client
against a mock server, and the admin API. PostgreSQL-only statements (advisory lock, `pg_stat_activity`, sequence
reset) are checked against a stand-in connection; the full flow on PostgreSQL needs Docker and was not run here.
