# Deploying marquee-next (and rolling back)

Run these yourself, on your own server. Nothing here was run against a production server during development.

## Before you start

1. **Back up first.** In the current admin panel, use Backup & Restore → Back up now (if your version has it),
   *and* take a database dump on the server:
   ```sh
   docker compose exec -T postgres pg_dump -U marquee marquee | gzip > ~/marquee-pre-next-$(date +%F).sql.gz
   ```
   Also copy `/data/session_secret` out of the api container's volume (or keep `SESSION_SECRET` from `.env`).
2. Note the commit you're running now (`git rev-parse HEAD` in the server's checkout, or the deploy.sh copy) so
   you can roll back to it.
3. On a 1 vCPU / 2 GB VPS, set `API_WORKERS=1` in `.env`.

## Deploy

From the Mac, on branch `feature/marquee-next`:

```sh
./deploy.sh <server> [--port N] [--tunnel]
```

or on the server, in its checkout: `git fetch && git checkout feature/marquee-next && docker compose up -d --build`.

What changes on first start (all automatic, additive):
- New nullable columns (`devices.prev_session_hash`, `devices.rotated_at`) and the `audit_log` table.
- Existing sessions, devices, invite links and watch history keep working (tested: upgrade from `main` a198707
  with data on PostgreSQL).
- The admin port now binds to **127.0.0.1** by default. If you reached the admin panel over your LAN on :8081,
  set `ADMIN_BIND=0.0.0.0` in `.env` (never forward it on the router), or use an SSH tunnel / `ADMIN_HOST`.
- A stricter Content-Security-Policy is sent. If a browser misbehaves, set
  `CSP_HEADER=Content-Security-Policy-Report-Only` in `.env` and `docker compose up -d` (no rebuild).

## Check it worked (5 minutes)

- `curl -fsS http://<server>:<port>/api/health` returns ok.
- An already-signed-in device still opens the home page without re-joining.
- Play one title end to end; open the player's settings cog (Source, Quality, Audio…).
- Admin panel: Overview, Monitor and Providers load; your provider key shows as set.
- `docker compose logs --since 10m api worker | grep -iE 'error|traceback'` is quiet.

## Roll back

The schema changes are additive, so the previous version runs on the upgraded database.

```sh
git checkout <previous commit>    # or ./deploy.sh from a checkout of main
docker compose up -d --build
```

Only if the data itself is damaged, restore the dump taken above (this replaces all data):

```sh
docker compose stop api worker
gunzip -c ~/marquee-pre-next-YYYY-MM-DD.sql.gz | docker compose exec -T postgres psql -U marquee -d marquee
docker compose up -d
```

## Known gaps in this alpha

- Debrid providers other than TorBox were built from their public API docs and tested against mocks only.
- Tested in Chrome on macOS; Safari, Firefox and mobile are not yet verified.
- Migration's "Check public address" and Cloudflare Access service tokens are untested.
