# Cloudflare (optional)

Cloudflare is **never required**. Marquee runs the same on a LAN, behind any other reverse proxy (Caddy, nginx,
Traefik, Tailscale Funnel …) or with no proxy at all. When nothing is configured in **Admin → Cloudflare**, the
integration makes no outbound calls.

This page covers the admin **Cloudflare** tab, the permissions it needs, what each verification state means, and
optional hardening (WAF, rate limiting, Access, caching, R2). The basic tunnel walkthrough is in
[SETUP.md, part 3](SETUP.md#3-put-it-online-with-a-cloudflare-tunnel).

## How the pieces fit

```
viewer ──HTTPS──▶ Cloudflare edge ──tunnel──▶ cloudflared container ──http://web:80──▶ Caddy ──▶ api
```

* The **tunnel token** lives only in `.env` (`CLOUDFLARE_TUNNEL_TOKEN`) and is read by the `cloudflared` container
  (`TUNNEL_TOKEN`, see the cloudflared run parameters). The API has no Docker socket. It can't restart containers
  and it never writes `.env`. The wizard prints the exact lines and commands for you to run.
* The **API token** (optional) is a separate, narrowly scoped Cloudflare API token. Marquee uses it to *read* the
  tunnel, DNS and Access state for verification. In automated mode it can also *add* missing DNS records and tunnel
  routes. It is stored encrypted (`settings_store`, `secret=True`). It is never returned to the browser or logged:
  only its last 4 characters are shown.

## Setup in the admin panel

### Manual mode (recommended)

1. Create the tunnel in the Cloudflare dashboard (Zero Trust → Networks → Tunnels → Create → Cloudflared). Copy
   the `eyJ…` token.
2. In **Admin → Cloudflare**, enter the watch hostname (for friends) and, optionally, an admin hostname. **Save.**
3. Copy the generated `.env` block onto the server, paste the tunnel token into it, then run `docker compose up -d`.
4. In the tunnel, add public hostnames `watch…` → `http://web:80` (and `admin…` → `http://web:80`).
5. If you publish the admin hostname, add a self-hosted **Access application** for it that allows only your e-mail.
   Then put `CF_ACCESS_TEAM` and `CF_ACCESS_AUD` in `.env`. **Note:** with those two set, the admin panel requires
   an Access sign-in everywhere, including the local `:8081` port.
6. Optionally add an API token (read permissions below) plus the account, zone and tunnel IDs for deeper checks.
7. Press **Verify connection**.

### Automated mode

The same steps, but with an API token that also has the two *Edit* permissions. Then **Review changes** shows a
plan. It can only **add** a proxied `CNAME <host> → <tunnel-id>.cfargotunnel.com` and a tunnel ingress rule
`<host> → http://web:80` (with the catch-all `http_status:404` kept last). It never overwrites or deletes an
existing record or route. Conflicts are listed instead. **Apply** asks for confirmation, and the server refuses to
apply if the plan changed since you reviewed it (`plan_id`). Tunnels managed locally (`config_src: local`) can't
be changed through the API. Their routes are reported as a conflict.

The automated path is tested only against a mocked Cloudflare API (`api/tests/test_cloudflare.py`). It has never
been run against a real account.

## API token permissions

Create a **custom token** at *My Profile → API Tokens → Create Token*. Scope it to your account and the single zone.
Optionally restrict it to the server's IP address and set an expiry.

| Scope | Permission | Used for | Needed in |
|---|---|---|---|
| Account | Cloudflare Tunnel Read | tunnel status and connectors | verification |
| Zone | DNS Read | watch/admin DNS records | verification |
| Account | Access: Apps and Policies Read | is the admin hostname behind Access? | verification |
| Account | Cloudflare Tunnel Edit | add public hostnames to the tunnel | automated Apply only |
| Zone | DNS Edit | create the proxied CNAMEs | automated Apply only |

The endpoint pages list the accepted permissions as "Cloudflare Tunnel Read/Write", "DNS Read/Write" and
"Access: Apps (and Policies) Read". The token UI calls the write variants "Edit".

**A Global API Key is never accepted.** A Global API Key is the 37-hex-character legacy key used with
`X-Auth-Email`/`X-Auth-Key`. Marquee refuses it before making any network call. Marquee only sends
`Authorization: Bearer <token>`.

## Verification

**Verify connection** runs these checks. It is rate-limited to 6 Cloudflare actions a minute across verify, token
check, plan and apply.

| Check | How | Without an API token |
|---|---|---|
| API token | `GET /user/tokens/verify`, then `GET /accounts/{id}/tokens/verify` (account-owned tokens) | skipped |
| Tunnel | `GET …/cfd_tunnel/{id}` (`healthy`/`degraded`/`down`/`inactive`) + `…/connections` (connector count) | skipped |
| DNS (watch, admin) | `GET /zones/{zone}/dns_records?name.exact=<host>`: proxied CNAME to the tunnel? | DNS-over-HTTPS lookup |
| Public hostname routing | `GET https://<watch>/api/health`: our JSON **and** a `cf-ray` header | same |
| HTTPS | the above succeeded with certificate validation | same |
| Admin protection | `GET https://<admin>/admin`: expect a redirect to `*.cloudflareaccess.com` or a Cloudflare 401/403, not our page | same |
| Admin hidden on watch host | `GET https://<watch>/api/admin/ping` must be 404 | same |
| Access application | `GET /accounts/{id}/access/apps`: an app whose `domain`/`destinations` cover the admin host | skipped |
| Origin | `GET http://web:80/api/health` (configurable) from the API container | same |
| Application health | Redis `PING` + database `SELECT 1` | same |
| Static caching | `HEAD` a hashed `/assets/…` file: `Cache-Control: immutable` and a cacheable `cf-cache-status` | same |
| API not cached | `/api/health` has `no-store` and isn't a `cf-cache-status: HIT` | same |

Each check is `ok`, `warn`, `fail`, `skipped` or `unknown`. The overall state is never "healthy" without evidence:

| State | Meaning |
|---|---|
| **configured** | Settings saved, never verified (or changed since the last verify). |
| **connected** | The tunnel is healthy per the API, but this server couldn't confirm the public hostname end to end (for example, no outbound route back to itself). |
| **verified** | The watch hostname answered through Cloudflare (`cf-ray`) and no check failed or warned. |
| **degraded** | Traffic flows, but at least one check failed or warned (Access missing, DNS-only record, assets not cached …). |
| **disconnected** | Cloudflare answered with a tunnel/origin error (502/530 …), or the tunnel is down/inactive. |
| **unknown** | Nothing configured, or no evidence either way (no token and no network). |

Diagnostics are sanitised. Details contain HTTP statuses, Cloudflare error codes/messages (truncated) and exception
class names. They never contain the token or request headers.

**Privacy and egress.** Verification makes outbound HTTPS requests from the server to `api.cloudflare.com` (only
with a token), to your own public hostnames, and, without a token, to `cloudflare-dns.com` (DNS-over-HTTPS JSON
API; only the hostnames are sent). You can switch the DoH fallback off in the tab's *Advanced* section.

## Caching and compression behind Cloudflare

Caddy (`deploy/Caddyfile`) already sets:

* `/assets/*` (content-hashed JS, CSS, fonts, `.wasm`): `public, max-age=31536000, immutable`. Cloudflare caches
  `.js/.css/.woff2` by default. `.wasm` is not in Cloudflare's default cached extensions, so add a cache rule if you
  want it cached at the edge.
* Everything else static (`index.html`, icons, manifest): `no-cache` (revalidated with ETag/Last-Modified).
* Every API response defaults to `no-store` (`api/app/main.py`). The few exceptions are `private`
  (`/api/subs/vtt`, HLS segments, `/api/media`), which a shared cache such as Cloudflare doesn't store.
  Authenticated, admin, invite (`/api/join`), session and playback-credential responses are therefore never
  cacheable at the edge.
* MIME types: `.wasm` → `application/wasm` (Go's built-in table; required for `WebAssembly.instantiateStreaming`).
  `.woff2` → `font/woff2` and `.webmanifest` → `application/manifest+json` are set explicitly.
* Compression: the web image ships `.br` and `.gz` copies of JS, CSS, wasm, SVG, HTML and the manifest, made at
  build time. Caddy serves them with `file_server { precompressed br gzip }`, so it no longer compresses ~20 MB of
  assets on the fly. Other responses (API JSON) are still compressed by `encode zstd gzip`. Cloudflare passes the
  origin's encoding through, or re-encodes for the visitor (it may serve Brotli or zstd to browsers itself).

Recommended **Cache Rules** (dashboard → Caching → Cache Rules):

1. `URI Path starts with /api/` → **Bypass cache**. This is a belt-and-braces rule: the origin already says no-store.
2. `URI Path starts with /assets/` → **Eligible for cache**, Edge TTL "use cache-control header". This also covers
   `.wasm`.
3. Don't use "Cache Everything" on the whole hostname.

## Media and Cloudflare's terms

Video should go **directly from the provider's CDN to the viewer**, and it does whenever the provider URL doesn't
embed the account key. Marquee only relays media itself in two places:

* `/api/media/{sig}`: direct play of a file whose provider link embeds the account key;
* `/api/hls/{pid}/…`: HLS playlists and segments when the provider's HLS URL embeds the key.

Behind a tunnel, those relayed bytes pass through Cloudflare's CDN. Cloudflare's Service-Specific Terms (CDN
section) say that, outside Enterprise plans, serving video or a disproportionate share of large files needs a paid
service such as Stream or R2, and Cloudflare may limit the account otherwise. **Don't use the free CDN as a bulk
video relay.** If your provider's links embed the key, expect relayed traffic, and consider exposing the watch
host without Cloudflare's proxy, or a provider/mode whose URLs can go to the browser directly. The Monitor tab's
network rate and the `media`/`hls` response-time groups show how much is being relayed.

## Optional hardening

* **Zero Trust Access for the admin hostname.** Add a self-hosted application for `admin.example.com` with an
  "Allow → Emails → you@…" policy. Then set `CF_ACCESS_TEAM`, `CF_ACCESS_AUD` (and optionally `ADMIN_EMAIL`) in
  `.env` so the API also validates the Access JWT. Verification fails while the admin page is reachable without
  Access.
* **WAF custom rules.** Block `/admin` and `/api/admin` on the watch hostname at the edge. Caddy already returns
  404 there, so this rule just stops those requests earlier. Optionally challenge countries you never watch from,
  and block known-bad ASNs.
* **Rate limiting rules.** Protect invite redemption: `URI Path equals /api/join`, for example 10 requests per
  minute per IP, then block for 10 minutes. Add a looser rule for `/api/*` (for example 600 per minute per IP).
  Marquee keeps its own per-link and per-IP limits either way.
* **Bot Fight Mode / Super Bot Fight Mode** can break the player's API calls on some devices. Test before you
  enable it.
* **R2 for backups.** R2 can serve as an off-site backup destination. That is handled by the backup work (see
  `docs/BACKUP-RESTORE.md`, added with the backup phase).

## API and doc references (checked 2026-12-04)

* Token verify: <https://developers.cloudflare.com/api/resources/user/subresources/tokens/methods/verify/>,
  account tokens: <https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/verify/>
* Tunnel get / connections / configurations (get, update):
  <https://developers.cloudflare.com/api/resources/zero_trust/subresources/tunnels/subresources/cloudflared/methods/get/>,
  <https://developers.cloudflare.com/api/resources/zero_trust/subresources/tunnels/subresources/cloudflared/subresources/connections/methods/get/>,
  <https://developers.cloudflare.com/api/resources/zero_trust/subresources/tunnels/subresources/cloudflared/subresources/configurations/methods/get/>,
  <https://developers.cloudflare.com/api/resources/zero_trust/subresources/tunnels/subresources/cloudflared/subresources/configurations/methods/update/>
* DNS records list / create: <https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list/>,
  <https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/>. The list docs define
  `name` as an object (`exact`, `contains` …). The wire form `name.exact=` is the best reading, but the page has no
  example of it. If it misbehaves, the DNS check reports "no record" (fail), never a false pass.
* Access applications: <https://developers.cloudflare.com/api/resources/zero_trust/subresources/access/subresources/applications/methods/list/>
* Permissions: <https://developers.cloudflare.com/fundamentals/api/reference/permissions/>
* DNS-over-HTTPS JSON: <https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/>
* `cf-cache-status` values: <https://developers.cloudflare.com/cache/concepts/cache-responses/>
* cloudflared `TUNNEL_TOKEN`: <https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/configure-tunnels/cloudflared-parameters/run-parameters/>
* CDN video restriction: <https://www.cloudflare.com/service-specific-terms-application-services/>
