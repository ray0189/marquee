# Security model and hardening

This page describes how Marquee protects access and what changed in the `marquee-next` hardening work.
It is kept current as phases land; see `docs/MARQUEE-NEXT-PLAN.md` for status.

## Viewer access

* **Invite links** are random 256-bit tokens. Only their SHA-256 is used for lookup; the token itself is stored
  Fernet-encrypted (key derived from the session secret) so the owner can view the URL again.
* **Sessions** are itsdangerous-signed tokens (cookie `mq`, `HttpOnly`, `SameSite=Lax`, `Secure` over HTTPS;
  also accepted as `X-MQ-Session` for devices that drop cookies).
  * New sessions are **bound to a device row** (`d` claim). A bound session whose device was removed is refused,
    never re-registered.
  * Sessions are **renewed** while in use: a token older than `SESSION_RENEW_DAYS` (default 7) is reissued; the
    response carries a new cookie and an `X-MQ-Session-Renewed` header the app stores. The previous token keeps
    working for 120 s (requests already in flight) and is then refused (`SESSION_REPLACED`).
  * A device unused for longer than `SESSION_IDLE_DAYS` (default 60) is signed out (`SESSION_EXPIRED`).
  * `SESSION_MAX_DAYS` (default 400, the old lifetime) is the absolute cap on any token's age.
  * **Compatibility:** sessions issued by older versions (no `d` claim) keep working. They are registered as a device
    on first use if there is room (as before) and upgraded to a bound session at their first renewal, so nobody is
    signed out by the upgrade unless they have been idle longer than `SESSION_IDLE_DAYS`.
* **Device limit** (`MAX_DEVICES`, default 5) is enforced atomically: a per-link Redis lock plus a PostgreSQL row
  lock around count-and-insert, so concurrent sign-ins can't exceed it.
* **Revocation:** revoking a link signs out all its devices. Admins can sign out one device, all devices of a link
  (`DELETE /api/admin/links/{id}/devices`), or rotate a link's URL with `sign_out_devices: true`.
* **URL tokens** (`mq_t`, 6 h) exist only for URLs the browser fetches itself (EventSource, `<track>`). They are
  accepted **only** on `/api/streams/…` and `/api/subs/vtt`, and are bound to the device.
* **Media handles** (`/api/media/{sig}`) are signed, expire after `MEDIA_LINK_HOURS` (default 6) and are bound to
  the link **and device**: revoking either stops the stream. Handles from older versions (no device) still work
  until they expire. HLS relay ids are device-bound the same way.
* **Source authorisation:** `/api/play` only accepts an info-hash the resolver listed for the same title
  (remembered for 24 h) or a library item matching it. Otherwise `403 SOURCE_UNKNOWN`. This stops a viewer from
  making the server add or stream arbitrary torrents on the owner's provider account.

## Admin access

Cloudflare Access JWT (preferred on a public hostname), `ADMIN_TOKEN`, or an scrypt-hashed password set on first
visit. Failed attempts are rate-limited per IP (8/min) and recorded in the audit log. The admin API is not routed on
the watch host at all (Caddy returns 404).

* The admin port (`ADMIN_PORT`, 8081) is now published on **127.0.0.1 only** by default. To reach it from your
  LAN set `ADMIN_BIND=0.0.0.0` (never forward it on a router), or use an SSH tunnel
  (`ssh -L 8081:localhost:8081 you@server`), or `ADMIN_HOST` behind Cloudflare Access.
* Password recovery: `docker compose exec api python -m app.cli reset-admin-password` (clears it; the next visit
  asks for a new one) or `docker compose exec api python -m app.cli set-admin-password` (interactive).

## Audit log

`audit_log` table, `GET /api/admin/audit`. Records link create/rotate/revoke, device join/removal, sign-out-all,
admin password creation/change, failed admin sign-ins, key changes. Never stores secrets or tokens.

## Deployment defaults

* PostgreSQL, Redis, Meilisearch and the backup sidecar are on an **internal** Docker network (`backend`) with no
  route to the internet and no access from the `web`/`cloudflared` containers.
* If `POSTGRES_PASSWORD` / `MEILI_MASTER_KEY` are left at their built-in defaults the API logs a warning at start.
  They can't be changed silently for existing installs (the database was initialised with them); `deploy.sh`
  generates random values for new servers. To change on an existing install: `ALTER USER marquee PASSWORD '…'`
  in psql, then set the same value in `.env` and restart.
* Container logs are capped (10 MB × 3 per container).
* `API_WORKERS` (default 2) sets uvicorn workers; use 1 on a 1 vCPU / 2 GB VPS.

## Browser hardening (Caddy)

`Content-Security-Policy`: scripts only from the site (+ `www.gstatic.com` for the Cast sender), WebAssembly via
`'wasm-unsafe-eval'` (no `eval`), workers from self/blob, media and engine fetches to `https:` CDNs, images from
TMDB, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`. Plus HSTS, `nosniff`,
`Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin`.
If a browser misbehaves, set `CSP_HEADER=Content-Security-Policy-Report-Only` in `.env` to stop enforcing without
editing the Caddyfile.

## Logs

A logging filter redacts `api_key=`, `token=`, `key=`, `sig=` … query values, bearer tokens, JWTs and auth headers
from every log record and traceback. Errors shown to viewers go through the same redaction.

## CSRF

Viewer and admin mutations are JSON `POST/PUT/DELETE` requests. The session cookie is `SameSite=Lax` (not sent on
cross-site subresource or form POSTs) and admin calls require the `X-Admin-Token` header, which a cross-site form
cannot set. No separate CSRF token is needed for this design; do not add form-encoded mutation endpoints.

## Backups and migration

Backups are AES-256-GCM encrypted with a scrypt-derived key (docs/BACKUP-RESTORE.md); backup passwords and S3
secrets are stored encrypted and never returned to the browser. Restores are applied only while the app is stopped.
`/api/admin/migration/peer/*` is the one admin-host path that does not take the admin password: it is authenticated
by a key agreed with a one-time pairing code (HMAC, timestamps, single-use nonces) and only accepts the narrow
transfer/handover calls described in docs/MIGRATION.md. It is never served on the watch host. No endpoint runs
commands or reaches Docker.

## Reporting

Open a private security advisory on the GitHub repository rather than a public issue.
