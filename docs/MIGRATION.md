# Moving Marquee to another server (Migration)

Admin → **Migration** moves an installation between any two compatible Docker installs (NAS → VPS, VPS → VPS,
home server → VPS and back) while friends keep their invite links and signed-in devices. The two servers never
both serve at the same time: the new one goes live only after the old one has confirmed it switched itself off.

## How it works

```
 NEW server (destination)                                   OLD server (source)
 1. "Receive a migration" → pairing code  ──(you type it)──▶ 2. "Pair" (destination admin URL + code)
    standby: refuses viewers                                 3. "Freeze and transfer" (+ approve handover)
                                                                frozen: read-only, viewers see "moving"
 4. receives the encrypted package  ◀──── chunks, resumable ─── encrypted package of the final snapshot
    checks sha256, decrypts, stages the restore
 5. you restart it → restore applied offline (Phase 9),
    then data verified against the source's fingerprints
 6. "Complete handover" ──── signed request (pulled by the source) ───▶ 7. checks it, deactivates itself,
                                                                          answers with a signed acknowledgement
 8. on the acknowledgement: leaves standby, serves
 9. "Check public address": your domain reaches this server  ──▶ both sides marked completed
```

Only the old server opens connections (to the new server's admin API), so an old server at home behind NAT can
move to a VPS. Nothing in this feature runs commands or talks to Docker; there is no remote shell.

### Requirements

- Both servers run this Marquee version or newer; the destination's schema version must be at least the
  source's (checked at pairing). Update the destination first if needed.
- The destination's **admin** API must be reachable from the source's api/worker containers, preferably over
  HTTPS: its `ADMIN_HOST` (behind Cloudflare Access: add a [service token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/)
  to the Access policy and enter its `CF-Access-Client-Id` / `CF-Access-Client-Secret` in the wizard), or its
  admin port (8081) over your LAN/VPN with `ADMIN_BIND` set to that interface. Never expose 8081 to the internet.
  The public watch host never serves `/api/admin`, so the migration API is never on it.
- Free space on the destination of about three times the package size (checked before the transfer).
- Both clocks roughly right (requests older than 5 minutes are refused).

### Step by step

1. **New server**: install Marquee (docs/SETUP.md), create its admin password, open Migration → "On the NEW
   server", choose a *recovery password* (seals the safety backup of whatever is on the new server before it is
   replaced) and press **Receive a migration**. Note the pairing code (valid 30 minutes, single use).
2. **Old server**: Migration → "On the OLD server": the new server's admin URL and the code → **Pair**. The wizard
   shows the destination's version, free space and whether it already holds data (which would be replaced).
3. **Old server**: type `FREEZE`, leave "Approve the handover" ticked (or approve later) → **Freeze and transfer**.
   The old server becomes read-only (viewers get a 503 "moving" message, admin settings are locked, background jobs
   pause). Its worker builds the encrypted package and sends it; progress is shown, and an interrupted transfer
   resumes from the last byte the destination has.
4. **New server**: when it shows "Restore staged", restart it on that machine:

   ```sh
   docker compose stop api worker
   docker compose up -d
   ```

   The restore is applied before the app starts (with a safety backup first; see docs/BACKUP-RESTORE.md). Then sign
   in to the new server with the **old server's admin password** (the settings came across), open Migration: it
   verifies the data and shows the result (per-table counts and content hashes against the source's, signing
   secret identical, invite links decrypt correctly, provider keys readable, Redis reachable, disk space).
5. **New server**: **Complete handover**. Within seconds the old server's worker fetches the request, checks it and
   deactivates; the new server leaves standby on its acknowledgement.
6. **Switch traffic** (see Cloudflare below), then **Check public address** on the new server. It requests
   `<public watch URL>/api/health` and requires the answer to come from *this* installation (by instance id) in
   normal mode; if the old server answers, it says so.

Library and search indexes rebuild on the new server by themselves (library within 5 minutes, search ingest at
start). Viewers may need to reload the page once.

## Security design

- **Pairing**: the code has 100 bits of entropy, lives 30 minutes, works once and is burnt after 5 wrong proofs.
  Both sides prove knowledge of it with an HMAC over both X25519 public keys; the session key is
  HKDF(X25519 shared secret, salt = HKDF(code)), so an attacker in the middle without the code can't pair or read
  anything, and observing a pairing doesn't reveal the key.
- **Requests**: every source → destination call carries a timestamp, a random nonce and an HMAC (direction-specific
  key) over method, path and body hash. Stale requests and reused nonces (kept in the database) are refused; each
  response is signed and bound to the request's nonce, so the source can't be fed a forged answer.
- **Package**: the Phase 9 backup format, sealed with a key derived from the session key; its sha256 is checked
  after transfer and the whole file is authenticated before it is staged. Its counts must match what the source
  announced.
- **Handover**: requires (a) prior approval by the source admin, which issues a single-use token valid 24 h,
  delivered AES-GCM-encrypted; (b) a request from the destination that is HMAC-signed, names this migration, the
  destination's identity (instance id and key fingerprint fixed at pairing), the package hash and the hash of the
  verified data fingerprint, with its own nonce and timestamp. The source consumes the token in one
  compare-and-set, so it switches off exactly once; a repeated request with the same token (lost acknowledgement)
  returns the same signed acknowledgement and changes nothing; any other token is refused.
- **State machine** (table `migrations`, on both servers, never part of a backup):
  source `paired → frozen → transferring → transferred → restoring → verified → handover_requested →
  source_deactivated → destination_active → completed`, destination `draft → paired → …` the same, plus `failed`
  and `rolled_back`. Transitions are compare-and-set, forward only, logged in the row and in the audit log.
  Every step is resumable: a restart of either side continues where it was.
- **Deactivated source**: refuses all viewer requests and admin changes (except backup/migration), its worker
  pauses, and the flag is kept in the database *and* `/data/maintenance.json`, so it stays off after reboots and
  even if its database is later restored from an old backup. Its database and volumes are kept untouched.

## Cloudflare Tunnel

Marquee has no access to Docker or to your Cloudflare account, so switching the tunnel is up to you. Two options:

1. **Stop the old connector** (recommended): on the old server `docker compose stop cloudflared`, and run the tunnel
   on the new server with its own token or the same one (`docker compose --profile tunnel up -d`).
2. **Same tunnel token on both**: Cloudflare treats both as replicas of one tunnel and sends traffic to *all* of
   their connectors ([docs](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/deploy-replicas/)).
   Before the handover that would send some viewers to the new server (which refuses them while in standby);
   afterwards to the old one (which refuses them: it is deactivated). Nothing is written twice, but some requests
   fail until the old connector is stopped. So start the new connector only after the handover and stop the old
   one right away. The public-address check tells you when only the new server answers.

Without a tunnel: point DNS (or your port forward) at the new server after the handover.

## Rolling back

Never automatic, because an automatic rollback is how two writable copies happen.

- **Before the handover** (any state up to "Handover requested"): press **Cancel migration** on the old server. It
  leaves read-only mode at once and tells the new server, which marks the migration cancelled. If the new server
  already applied the restore it stays in standby (it holds a copy of the data); clear that only when you are sure
  the old server stays the live one: `docker compose exec api python -m app.cli reactivate --i-understand` on the
  new server, or reinstall it. If the restore wasn't applied yet, the new server leaves standby by itself.
- **After the handover**: the new server is live. To go back, first stop the new server
  (`docker compose stop` there), then on the old server run
  `docker compose exec api python -m app.cli reactivate --i-understand` and restart its tunnel. Anything changed on
  the new server in the meantime (new links, history) is not on the old one; make a backup on the new server first
  and restore it on the old one (Backup & Restore) if you need it.
- `python -m app.cli mode` shows a server's current mode.

## Relation to `deploy.sh --migrate`

`./deploy.sh <host> --migrate` still works as before: from your workstation, over SSH, it stops the local copy and
copies the raw Docker volumes to a server that has no Marquee data yet. Use it for a first install from the machine
you run `deploy.sh` on. The Migration tab is for moving between two running installations without SSH access
between them, onto a server that already runs Marquee, with verification and a handover. A volume copy also copies
the installation's identity (instance id, local keys, mode file); don't afterwards migrate between the original
and the copy with the wizard (it refuses "same installation").

## Tests

`api/tests/test_migration.py` (9 tests):
- maintenance modes: frozen blocks viewers and admin writes but not backup/migration; deactivated survives a reboot
  (caches cleared) and a database reset (file flag); CLI reactivation needs `--i-understand`;
- pairing: single-use code, wrong proofs counted and the code burnt after 5, expiry;
- request authentication: signature, stale timestamp, replayed nonce, wrong key, unsigned, admin token not accepted
  on peer routes; signed responses;
- handover: forged MAC, wrong token, other package, other destination, stale, other migration, missing approval,
  expired approval, wrong state; single use; lost acknowledgement and exact replay return the same ack; no cancel
  after deactivation;
- forward-only transitions and terminal states; rollback before handover on both sides (destination with applied
  restore stays in standby);
- end to end against a second Marquee started as a separate process (own database, data dir, secret): pairing
  (wrong code refused), freeze, transfer with a dropped connection **and** a destination restart mid-transfer then
  resume, offline restore by the restore helper, verification, handover with a lost acknowledgement, activation
  only after the ack, an existing invite link accepted by the new server, public-address check, source stays
  deactivated with its data intact.
Not covered: PostgreSQL and real Docker/Caddy/Cloudflare (no Docker available here).
