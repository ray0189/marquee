# Debrid / cloud providers

Marquee talks to providers through one interface (`api/app/providers/`). TorBox is the default and existing installs
need no change: its key is still read from the `torbox_key` setting or `TORBOX_API_KEY`. Other providers are added in
**Admin → Providers** with their API key; a key is checked with the provider before it is saved, stored encrypted,
and never shown again (only its last four characters).

Use each account only as its provider's terms allow. Marquee does not share links between accounts, does not spoof
viewer IPs, and never uses Real-Debrid's `remote` traffic option. A link a provider ties to the server's IP is relayed
by the Marquee server (the same place it was generated) instead of being handed to the viewer.

## Capability matrix

Values describe what Marquee can do through each adapter: **yes** (implemented against documented endpoints),
**no** (the provider doesn't offer it, or its docs mark it deprecated/removed), **unknown** (not documented well enough to
rely on; Marquee fails safe).

| Capability | TorBox | Real-Debrid | AllDebrid | Premiumize | Debrid-Link | Offcloud |
|---|---|---|---|---|---|---|
| Cache check (batch, no side effects) | yes | no ¹ | no ² | yes | no ³ | unknown ⁴ |
| Provider transcoding (HLS) | yes (Pro plan) | yes | no | no ⁵ | unknown ⁶ | no |
| Usenet | yes ⁷ | no | no | unknown | no | unknown |
| Seeking (HTTP Range) | yes | unknown | unknown | unknown | unknown | unknown |
| Audio track selection | yes | no | no | no | unknown | no |
| Subtitle selection | yes | no | no | no | unknown | no |
| IP-independent links | yes | unknown | unknown | unknown | unknown | unknown |
| Library listing | yes | yes (50 newest) | yes (100) | no ⁸ | yes | no |
| Account / expiry | yes | yes | yes | yes (+ fair-use %) | yes | key check only |

1. `/torrents/instantAvailability` is no longer documented (error code 37 = "Disabled endpoint"). Marquee adds the
   magnet, selects the video files, and if it isn't `downloaded` within ~2 s it was not cached: in cached-only mode the
   torrent is deleted again.
2. `/magnet/instant` is not documented. `magnet/upload` returns `ready`; a magnet that isn't ready is deleted again in
   cached-only mode.
3. No cache endpoint is listed. `POST /seedbox/add` with a bare hash "is only added if it is already cached", so adding
   is the cache check.
4. `POST /cache` exists but its response shape is not documented. Marquee reads `cachedItems` (or a plain list) when
   present; otherwise it treats the source as not cached and never starts a cloud download it could not remove (there
   is no documented delete).
5. `stream_link` / `transcode_status` are marked deprecated.
6. `/stream/transcode/add` and `/stream/transcode/{id}/infos` are listed, but their fields were not verified, so they are
   not used.
7. `/usenet/*` endpoints are documented and the adapter can check Usenet cache status; Marquee's discovery is still
   torrent-only (Stremio addons return info-hashes), so Usenet results are not listed yet.
8. The folder API exists; Marquee streams Premiumize files through `/transfer/directdl` instead, which needs no library.

Providers whose cache can't be checked in advance mark sources as `"cache": "unknown"` in the source list. Those rank
below every confirmed-cached source but are not hidden by "Only show instantly available sources".

## Selection

Admin → Providers → *How to pick a provider*:

- **Priority order** (default): try providers in the listed order.
- **Automatic**: healthy providers first (circuit closed, last call OK), then the listed order.
- **Preferred first**: one provider first, then the rest in order.
- **Manual**: only ever use one provider.

A provider that fails three times in a row (timeouts, 5xx, rate limiting) is skipped for 15 s, doubling up to 5 min,
unless it is the only one configured. Auth, quota and "not cached" answers don't count as failures. Every call has a
hard timeout, identical concurrent calls share one request, and calls per provider are limited by
`advanced.runtime.api_concurrency`.

## Sources (read 2026-12-04)

| Provider | Documentation used |
|---|---|
| TorBox | https://api-docs.torbox.app/ (operations, rate-limits, errors, usenet pages; OpenAPI 1.0.0) |
| Real-Debrid | https://api.real-debrid.com/ |
| AllDebrid | https://docs.alldebrid.com/ (newest changelog entry 20/01/2025) |
| Premiumize | https://www.premiumize.me/api |
| Debrid-Link | https://debrid-link.com/api_doc/v2/introduction (+ `/seedbox-add`, `/seedbox-list`, `/account-infos`; JavaScript-rendered) |
| Offcloud | https://github.com/offcloud/offcloud-api (README; https://offcloud.com/api shows only a login page) |

Assumption flagged for Real-Debrid: `links` holds one link per *selected* file in file order (not stated in the
docs). If the counts differ (Real-Debrid packed the files) the source is reported unsupported instead of guessing.
