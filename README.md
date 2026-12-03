# Marquee

> **Private alpha build `v0.1.0-alpha.1`** with the experimental Marquee Media Engine (MME). See
> [docs/MME.md](docs/MME.md). Not for publication.

A private, invite-only streaming site for your [TorBox](https://torbox.app) account. Friends get a personal link
instead of an account. They browse a Netflix-style catalogue (from TMDB), press play, and Marquee finds a cached
release, plays it in the browser and remembers where they got to. Your TorBox key stays on your server.

<p align="center"><img src="docs/screenshots/hero.webp" alt="Marquee on desktop and phone" width="100%"></p>

**New here?** Follow the step-by-step guide: **[docs/SETUP.md](docs/SETUP.md)**. It covers installing, the admin
panel, inviting friends and putting it online with a Cloudflare Tunnel.

- **Invite links, no accounts.** One link per person, up to 5 devices each, so it can't be passed around. You can
  see each person's devices in admin and revoke links or devices at any time.
- **Plays almost anything in the browser.** It uses direct play where it can, otherwise it converts the file in the
  browser (MKV, AC-3/E-AC-3 audio, any audio language) and falls back to TorBox's transcoder for the rest. Works on
  iPhone, Android, desktop and TV browsers.
- **Player.** Audio and subtitle switching, subtitles matched to the file with a sync control, speed, volume boost
  up to 200%, double-tap to skip, Chromecast and AirPlay.
- **Sensible defaults.** Optional English-only sources and audio, adult releases blocked everywhere, recent
  searches, and the right film picked even from big collection packs.
- **Sources.** Searches Torrentio, TorrentsDB, Comet and StremThru Torz in parallel, keeps what TorBox already has
  cached and ranks it for the viewer's device. You can add any Stremio-style addon.
- **Continue watching** and **up next** for series, per link.
- **Runs anywhere Docker runs.** A NAS, a mini PC or a VPS. Includes nightly backups and an optional Cloudflare Tunnel.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/title.webp" alt="Title page with ranked sources"><br><sub><b>Title page</b>: sources ranked for the viewer's device, cached ones only</sub></td>
    <td width="50%"><img src="docs/screenshots/player.webp" alt="Player"><br><sub><b>Player</b>: audio, subtitles with sync, speed, volume boost, cast</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/browse.webp" alt="Browse films"><br><sub><b>Browse</b>: popular, trending, top rated, by genre and service</sub></td>
    <td><img src="docs/screenshots/search.webp" alt="Search"><br><sub><b>Search</b>: typo-tolerant, with recent searches</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/phones.webp" alt="On a phone"><br><sub><b>Phones and tablets</b>: bottom tabs, built for touch</sub></td>
    <td><img src="docs/screenshots/admin.webp" alt="Admin panel"><br><sub><b>Admin</b> (your network only): invite links, devices, sources, quality</sub></td>
  </tr>
</table>

## What you need

- A machine with **Docker** and the **compose plugin**.
- A **TorBox** account (paid plan) and its API key.
- A free **TMDB** API key: <https://www.themoviedb.org/settings/api>.

## Quick start (one machine)

```bash
git clone https://github.com/ray0189/marquee.git
cd marquee
docker compose up -d --build
```

No configuration is needed to start. Then:

1. Open **http://localhost:8081**. The first visit asks you to choose an admin password.
2. Go to **Keys** and paste your TorBox and TMDB keys. Each one is checked, then stored encrypted.
3. Go to **Invite links** and create one per person. Copy it or show the QR code.
4. Under **Keys → "Address friends use"**, enter the address their devices can reach, e.g.
   `http://192.168.1.50:8080` on your Wi-Fi, or your domain once it's online.

Friends open their link at port **8080**. Admin is only on port **8081**, so keep that port on your own network.

> **The admin panel is local-only.** It runs on its own port (**8081**) and is never served through the public
> site or a Cloudflare Tunnel: `/admin` returns 404 there. Only someone on the same network as the server (in
> practice, the person who set it up) can open it, and they also need the admin password. Friends with invite
> links can watch, but can't see or change keys, links, sources or settings.

## Resetting the admin password

If you know your current password, go to **Admin → Keys → Admin password**.

If you forgot it:

1. SSH into the server running Marquee.
2. Check the API container: `docker ps -a --filter name=marquee-api-1`. If stopped, run `docker start marquee-api-1`.
3. After installing the password recovery update, run:

   ```bash
   docker exec -it marquee-api-1 python -m app.cli set-admin-password
   ```

4. Enter and confirm your new password (10–200 characters). Input is hidden.
5. Open `http://<server-ip>:8081/admin` and log in.

Alternatively, run `docker exec marquee-api-1 python -m app.cli reset-admin-password` and immediately choose a new password on the local admin panel.

### Older installations: "An admin password already exists"

If the reset succeeds but the setup page returns this error, clear the stale Redis lock:

```bash
docker exec marquee-api-1 python -m app.cli reset-admin-password && docker exec marquee-redis-1 redis-cli DEL admin:setup_lock && docker restart marquee-api-1
```

Immediately refresh the local admin panel and choose a new password. These commands preserve your database,
invite links, API keys and watch history. Substitute custom container names if necessary. Keep the admin port private.
If authentication is configured through an admin token or Cloudflare Access, manage it through that configuration instead.

## Deploy to a NAS or server over SSH

From a computer with this folder, deploy to any Linux box running Docker that you can reach by SSH key:

```bash
./deploy.sh 192.168.1.50                 # copy code, build, start (run again to update)
./deploy.sh user@192.168.1.50 --port 9090
./deploy.sh 192.168.1.50 --tunnel        # also run a Cloudflare Tunnel (asks for the token, hidden)
./deploy.sh 192.168.1.50 --migrate       # first time only: move an existing install's data from this machine
```

On the first deploy it writes a `.env` on the server with random internal passwords, and it never overwrites that
file afterwards. Your SSH user must be able to run Docker without sudo
(`sudo usermod -aG docker $USER`, then log in again).

## Put it online (Cloudflare Tunnel)

The short version is below. [docs/SETUP.md](docs/SETUP.md#3-put-it-online-with-a-cloudflare-tunnel) has the full
walkthrough with each Cloudflare screen.

You don't need to open any ports on your router:

1. In the Cloudflare dashboard go to **Zero Trust → Networks → Tunnels** and create a tunnel. Copy its token.
2. Add a public hostname (e.g. `watch.example.com`) with the service set to **`http://web:80`**.
3. Put the token in `.env` (or use `./deploy.sh HOST --tunnel`):
   ```
   CLOUDFLARE_TUNNEL_TOKEN=eyJ...
   COMPOSE_PROFILES=tunnel
   ```
4. Run `docker compose up -d`, then set **Admin → Keys → Address friends use** to `https://watch.example.com`.

The admin panel isn't reachable through the tunnel: `/admin` and `/api/admin` return 404 on the public site.

## Settings

Everything is optional. See [`.env.example`](.env.example) for the full list: ports, the public address,
`MAX_DEVICES`, the backup folder, default sources and Cloudflare Access for the admin host.

## Backups

A `backup` container writes a nightly database dump plus the session secret into `./backups` (or `BACKUP_DIR`)
and keeps 14 days. The session secret encrypts your stored keys and signs every invite link, so keep it with the
dump. Point your own backup tool (Duplicati, restic, …) at that folder.

To restore, start a fresh install, stop it, put `session_secret` into the `appdata` volume, then load the dump
into Postgres:

```bash
gunzip -c marquee-DATE.sql.gz | docker compose exec -T postgres psql -U marquee marquee
```

## Updating

```bash
git pull && docker compose up -d --build      # or: ./deploy.sh HOST
```

The database schema updates itself on start.

## How playback works

Four layers; each film uses the first one that works on the viewer's device:

1. **Direct play.** The browser plays the file as-is (container, video and audio all native). Files whose name
   says so start at once, without reading the file first.
2. **Browser remux, audio copied.** The browser reads the file with range requests, copies the video untouched
   into fragmented MP4 and feeds it to the player through Media Source Extensions.
3. **Browser remux, audio decoded on the device.** Same, but the audio is decoded in the browser
   (Dolby Digital AC-3/E-AC-3, **DTS** and **Dolby TrueHD**, via WebAssembly decoders that are only downloaded
   when a film needs them) and re-encoded to AAC or FLAC; 7.1 is mixed down to stereo. Video and audio run in
   separate lanes with their own buffers, so the copied video never waits for the audio, and switching audio
   language only restarts the sound. Blu-ray (open-GOP) encodes are copied with the file's own key frames, so
   chunks arrive every second and seeks start at the nearest key frame instead of the beginning.
4. **TorBox transcode.** The last resort: Dolby Vision on non-Apple devices, or video the device can't decode.

If a layer fails mid-play, the player steps down to the next one at the same second. Sources are ranked per
device so files that play without layer 4 come first. If TorBox's download link embeds your account key (it
does), the file is relayed through your server instead, so the key never reaches a browser.

## Development

```bash
# API tests (Python 3.12). The rate-limiter test uses Redis on localhost:6379 if one is running.
cd api && python -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/pytest

# Web: run the stack with `docker compose up -d`, then a hot-reloading front end against it
cd web && npm ci && API_URL=http://localhost:8080 npm run dev     # http://localhost:5173
npm run build                                                      # type-check + production build
```

Layout:
- `api/`: FastAPI app and background worker (library sync, search index), tests.
- `web/`: React, Vite, Tailwind and Vidstack.
- `deploy/`: Caddy config and the web image.
- `compose.yaml`: Postgres, Redis, Meilisearch, API, worker, web, backups and the optional tunnel.

## Good to know

- Marquee doesn't host or download anything itself. It searches public Stremio addons and only plays what is
  already in your TorBox cache. You are responsible for what you stream and share. Check TorBox's terms on
  account sharing and keep the circle small.
- Rotate any key or tunnel token that was ever pasted into a chat, an issue or a commit.

## License

[MIT](LICENSE). Use it, change it, share it.


## Portable migration backup (experimental)

Open **Admin → Backup & Restore**, enter a unique password of at least 12 characters and download the encrypted JSON file. It contains database-stored invite links, devices, watch history, settings (including encrypted database-stored API keys), and the signing secret. It does not include environment-only credentials, Docker configuration, Cloudflare tokens, Redis/Meili caches or browser-local settings. Store the password separately. Existing nightly backups are unchanged.

To migrate, use the same Marquee version and a **fresh** Docker Compose project with empty volumes. Configure the new environment separately, including domain names and any environment-only API keys. Do not set SESSION_SECRET; the restored secret will be stored in appdata. Do not start the web, API, worker, or backup service before restoring. Place the downloaded file in the project directory as `migration.json`.

```sh
docker compose build api
docker compose up -d --wait postgres redis meili
docker compose run --rm --no-deps -v "$PWD/migration.json:/restore.json:ro" api python -m app.portable_backup restore /restore.json
docker compose up -d
```

Enter the backup password and type RESTORE when prompted. Restore refuses nonempty databases and incompatible schemas. Keep the original installation and backup until the new installation is verified. If a restore is interrupted, discard the fresh destination volumes and retry; do not use a partially restored destination. If the hostname changes, update the public watch URL in Admin → Keys and share the new hostname with users. Existing sessions can survive when the hostname and browser cookies/storage are unchanged. Cache and search indexes rebuild; restore does not copy raw Docker volumes. Never run the restore command against a live installation. The 32 MiB encrypted export limit is intended for small installations; use the existing database dump method for larger ones.

