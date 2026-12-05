"""Turn (hash, season, episode) into something a browser can play."""

import asyncio
import json
import mimetypes
from urllib.parse import urlsplit

from fastapi import HTTPException

from .adult import is_adult
from .language import english_track
from . import library, security, settings_store as store
from .providers import registry
from .providers.errors import ProviderError, ProviderNotCached
from .rds import redis
from .release import parse, pick_file


def _err(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status, {"code": code, "message": message})


async def _excluded(info_hash: str) -> set[str]:
    """Providers the recovery ladder has put on cool-down for this hash (Phase 4)."""
    try:
        from . import recovery

        return await recovery.excluded_providers(info_hash)
    except ImportError:  # pragma: no cover
        return set()


async def locate(info_hash: str, season: int | None, episode: int | None, film: tuple[str, int | None] | None = None,
                 provider: str | None = None) -> tuple[dict, dict]:
    """Return (item, chosen file); item["provider"] names the provider that holds it. Adds the torrent to an
    account only if needed. Providers are tried in the configured order (or `provider` alone when given)."""
    item = await library.item_by_hash(info_hash)
    lib_name = await library.provider_name()
    if item and provider and provider != lib_name:
        item = None
    if item:
        item = {**item, "provider": lib_name}
    else:
        item = await _from_providers(info_hash, provider)
    if is_adult(item.get("name") or "", (film or ("", None))[0]):
        raise _err(404, "NOT_THIS_FILM", "This release isn't the film. Pick another source.")
    f = pick_file(item["files"], season, episode, *(film or (None, None)))
    if not f:
        what = f"S{season:02d}E{episode:02d}" if season is not None and episode is not None else "a video file"
        raise _err(404, "FILE_NOT_FOUND", f"Couldn't find {what} in this release. Try another source.")
    return item, f


async def _from_providers(info_hash: str, only: str | None) -> dict:
    q = await store.quality()
    allow_uncached = q["allow_uncached_add"] and not q["cached_only"]
    ps = await registry.ordered()
    if only:
        ps = [p for p in ps if p.name == only]
        if not ps:
            raise _err(409, "PROVIDER_UNAVAILABLE", "That provider isn't available. Pick another source.")
    elif len(ps) > 1 and (skip := await _excluded(info_hash)):
        ps = [p for p in ps if p.name not in skip] or ps
    if not ps:
        ps = [registry.get("torbox")]  # nothing configured: TorBox answers with its usual "no key" error
    lib_name = await library.provider_name()
    errors: list[Exception] = []
    for p in ps:
        hit = await redis.get(f"pv:item:{p.name}:{info_hash}")
        if hit:
            return {**json.loads(hit), "provider": p.name}
        try:
            return await _add_on(p, info_hash, allow_uncached, lib_name)
        except (HTTPException, ProviderError) as e:
            errors.append(e)
            if len(ps) == 1:
                raise
    raise errors[0]


async def _add_on(p, info_hash: str, allow_uncached: bool, lib_name: str) -> dict:
    if p.supports("cache_check"):
        cached = (await registry.call(p, "cached_status", [info_hash])).get(info_hash.lower(), False)
        if not cached and not allow_uncached:
            raise _err(409, "NOT_CACHED", f"This source isn't cached on {p.label}. Pick another one.")
        full = await registry.call(p, "add", info_hash, False)
    else:
        try:
            full = await registry.call(p, "add", info_hash, not allow_uncached)
        except ProviderNotCached:
            raise _err(409, "NOT_CACHED", f"This source isn't cached on {p.label}. Pick another one.") from None
    if full is None:
        raise _err(409, "QUEUED", f"{p.label} queued this download. Try again in a few minutes.")
    if p.name == lib_name:
        item = await library.put_item(full or {})
    else:
        item = library._slim(full or {})
        if item:
            await redis.setex(f"pv:item:{p.name}:{info_hash}", 6 * 3600, json.dumps(item))
    if not item:
        raise _err(409, "DOWNLOADING", f"{p.label} is still downloading this one. Try again shortly.")
    return {**item, "provider": p.name}


def _mime(name: str) -> str:
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    # Chromium plays H.264/AAC in Matroska when labelled as mp4; labelling it mkv makes players refuse it.
    return {"mkv": "video/mp4", "mp4": "video/mp4", "m4v": "video/mp4", "mov": "video/mp4", "webm": "video/webm"}.get(
        ext, mimetypes.guess_type(name)[0] or "video/mp4"
    )


_warming: set[asyncio.Task] = set()


def _warm(coro) -> None:
    """Fire-and-forget that keeps a reference (so it isn't garbage-collected) and never surfaces errors."""
    async def run():
        try:
            await coro
        except Exception:  # noqa: BLE001  (the player asks again for real and gets a proper error then)
            pass

    t = asyncio.create_task(run())
    _warming.add(t)
    t.add_done_callback(_warming.discard)


def _likely_transcode(hints: dict) -> bool:
    # DTS and TrueHD are decoded on the viewer's device now, so only Dolby Vision (non-Apple) still lands on
    # TorBox's transcode often enough to be worth starting early.
    # Only names that say Dolby Vision *without* an HDR10 layer: a "DV HDR10" file plays its HDR10 layer in the engine,
    # so warming a conversion for it would only cost the provider work.
    hdr = hints.get("hdr") or []
    return "DV" in hdr and not any(h != "DV" for h in hdr)


def _short(name: str) -> str:
    return name.rsplit("/", 1)[-1]


async def play(
    info_hash: str,
    season: int | None,
    episode: int | None,
    mode: str,
    ip: str,
    audio_index: int | None = None,
    subtitle_index: int | None = None,
    link_id: int = 0,
    film: tuple[str, int | None] | None = None,
    device_id: int = 0,
    provider: str | None = None,
) -> dict:
    item, f = await locate(info_hash, season, episode, film, provider)
    hints = parse(_short(f["name"]), item["name"]).to_dict()
    base = {"file": {"name": _short(f["name"]), "size": f["size"]}, "hints": hints, "mode": mode}
    p = registry.get(item["provider"])
    if p.name != "torbox":
        return await _play_other(p, item, f, base, info_hash, mode, audio_index, subtitle_index, link_id, device_id)
    tb = p  # TorBox: exactly the pre-provider-layer flow (same Redis keys, same responses)

    if mode == "direct" and _likely_transcode(hints):
        # The player will probably end up asking for TorBox's transcode (browsers can't play DTS/TrueHD-only
        # audio or, outside Safari, Dolby Vision). Start it now so it's ready when the player switches,
        # instead of only after the player has tried the file and given up.
        _warm(play(info_hash, season, episode, "hls", ip, None, None, link_id, film, device_id, provider))

    if mode == "direct":
        # TorBox's CDN links can embed the account key. Such a link never reaches a browser: the file is
        # served through this server instead (Range supported), which also removes any CORS problem.
        raw = await redis.get(f"dlraw:{item['id']}:{f['id']}")
        if not raw:
            raw = await registry.call(tb, "download_url", item["id"], f["id"], None)
            await redis.setex(f"dlraw:{item['id']}:{f['id']}", 480, raw)
        proxy = f"/api/media/{security.sign_media(item['id'], f['id'], link_id, device_id)}"
        if await tb.embeds_secret(raw):
            return {**base, "url": proxy, "proxy": proxy, "mime": _mime(f["name"]), "proxied": True}
        ck = f"play:{info_hash}:{f['id']}:{ip}"
        url = await redis.get(ck)
        if not url:
            url = await registry.call(tb, "safe_download_url", item["id"], f["id"], ip or None)
            await redis.setex(ck, 480, url)
        return {**base, "url": url, "proxy": proxy, "mime": _mime(f["name"])}

    en_key = f"hlsen:{info_hash}:{f['id']}"
    if audio_index is None and (known := await redis.get(en_key)) is not None:
        audio_index = int(known)  # this file's English track, found on an earlier play
    ck = f"hls:{info_hash}:{f['id']}:{audio_index}:{subtitle_index}"
    raw = await redis.get(ck)
    if raw:
        s = json.loads(raw)
    else:
        s = await registry.call(tb, "stream", item["id"], f["id"], audio_index, subtitle_index)
        if audio_index is None and s["hls_url"]:
            # TorBox defaults to the file's first audio track, which in multi-language releases is often a dub.
            # Start on English when the file has it (cached under its own key like any explicit choice).
            eng = english_track(s["audios"])
            if eng not in (None, 0):
                await redis.setex(en_key, 86400, str(eng))
                return await play(info_hash, season, episode, mode, ip, eng, subtitle_index, link_id, film, device_id, provider)
        if not s["hls_url"]:
            raise _err(502, "NO_HLS", "TorBox couldn't prepare a transcoded stream for this file.")
        await redis.setex(ck, 1200, json.dumps(s))
    url = s["hls_url"]
    if await tb.embeds_secret(url):
        # Same rule as direct play: a URL carrying the account key never reaches a browser. Serve the playlist
        # and its segments through this server under an opaque id instead.
        url = await _hls_relay(url, link_id, device_id)
    return {
        **base,
        "url": url,
        "mime": "application/x-mpegurl",
        "audios": s["audios"],
        "subtitles": s["subtitles"],
        "needs_transcoding": s["needs_transcoding"],
    }


async def _hls_relay(url: str, link_id: int, device_id: int) -> str:
    pid = security.new_token()[:24]
    await redis.setex(f"hlsproxy:{pid}", 6 * 3600, json.dumps({"url": url, "link": link_id, "device": device_id}))
    return f"/api/hls/{pid}/{_short(urlsplit(url).path) or 'index.m3u8'}"


async def _play_other(p, item: dict, f: dict, base: dict, info_hash: str, mode: str, audio_index: int | None,
                      subtitle_index: int | None, link_id: int, device_id: int) -> dict:
    """Any provider other than TorBox. Same response shape as TorBox's, plus "provider"."""
    from .providers import media

    base = {**base, "provider": p.name}
    if mode == "direct":
        ck = f"pv:dl:{p.name}:{item['id']}:{f['id']}"
        raw = await redis.get(ck)
        if not raw:
            raw = await registry.call(p, "download_url", item["id"], f["id"], None)
            await redis.setex(ck, 480, raw)
        proxy = f"/api/pmedia/{media.sign(p.name, item['id'], f['id'], link_id, device_id)}"
        # A link with a secret in it, or one the provider ties to the server's IP, is relayed by this server
        # (the same account, used from the same place it was generated: no IP games).
        if await p.embeds_secret(raw) or p.capabilities.get("ip_independent_urls") == "unsupported":
            return {**base, "url": proxy, "proxy": proxy, "mime": _mime(f["name"]), "proxied": True}
        return {**base, "url": raw, "proxy": proxy, "mime": _mime(f["name"])}

    if not p.supports("transcoding"):
        raise _err(409, "NO_TRANSCODE", f"{p.label} can't transcode files. Try another source or the other player.")
    ck = f"pv:hls:{p.name}:{info_hash}:{f['id']}:{audio_index}:{subtitle_index}"
    raw = await redis.get(ck)
    if raw:
        s = json.loads(raw)
    else:
        s = await registry.call(p, "stream", item["id"], f["id"], audio_index, subtitle_index)
        if not s.get("hls_url"):
            raise _err(502, "NO_HLS", f"{p.label} couldn't prepare a transcoded stream for this file.")
        await redis.setex(ck, 1200, json.dumps(s))
    url = s["hls_url"]
    if await p.embeds_secret(url):
        url = await _hls_relay(url, link_id, device_id)
    return {**base, "url": url, "mime": "application/x-mpegurl", "audios": s.get("audios") or [],
            "subtitles": s.get("subtitles") or [], "needs_transcoding": s.get("needs_transcoding")}
