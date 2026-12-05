"""Viewer playback routes added with the provider layer (mounted under /api). All need a valid invite session
(require_link) except the relay, whose signed device-bound handle is the authorisation.

/pmedia/{sig}         relay for non-TorBox provider files (same rules as /api/media for TorBox)
/playback/plan        ordered candidates for this device with playback path + reasons
/playback/failure     record a failure, get the next recovery action
/playback/refresh     renew an expired playback URL for the same hash/file
SSE /streams/...      `device=` query or `X-MQ-Device` header adds per-device ranking (device_events)
Contract: docs/progress/providers.md.
"""

from __future__ import annotations

import asyncio

import json
import logging
import time
from collections.abc import AsyncIterator
from typing import Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from .. import advanced, devices, limiter, metrics, playback, recovery, resolver, smart, tmdb
from ..deps import LinkInfo, _link_state, require_link
from ..security import client_ip
from ..http import client
from ..providers import media as pmedia, registry
from ..rds import redis

log = logging.getLogger("marquee.playback")
router = APIRouter()


@router.api_route("/pmedia/{sig}", methods=["GET", "HEAD"])
async def provider_media(sig: str, request: Request):
    """Stream a provider file through this server with Range passed through. The signed, expiring, device-bound
    handle is the authorisation (issued only by /play to a valid invite link), as for /api/media."""
    ids = pmedia.read(sig)
    if not ids:
        raise HTTPException(404, {"code": "BAD_MEDIA", "message": "That stream link has expired. Press play again."})
    name, item_id, file_id, lid, did = ids
    if not (await _link_state(lid))["ok"]:
        raise HTTPException(401, {"code": "REVOKED", "message": "This invite link is no longer active."})
    if not await devices.device_ok(did):
        raise HTTPException(401, {"code": "DEVICE_REMOVED", "message": "This device was signed out."})
    try:
        p = registry.get(name)
    except KeyError:
        raise HTTPException(404, {"code": "BAD_MEDIA", "message": "Not found"}) from None
    ck, fk = f"pv:dl:{name}:{item_id}:{file_id}", f"pv:dlfinal:{name}:{item_id}:{file_id}"
    url = await redis.get(fk) or await redis.get(ck)
    if not url:
        url = await registry.call(p, "download_url", item_id, file_id, None)
        await redis.setex(ck, 480, url)
    return await relay(request, url, ck, fk, lid, p.label)


async def relay(request: Request, url: str, ck: str, fk: str, lid: int, label: str) -> Response:
    headers = {"Range": request.headers["range"]} if "range" in request.headers else {}
    c = client()
    timeout = httpx.Timeout(30.0, read=120.0)
    t0 = time.monotonic()
    up = await c.send(c.build_request(request.method, url, headers=headers, timeout=timeout), stream=True)
    for _ in range(4):  # the shared client doesn't follow redirects
        if up.status_code not in (301, 302, 303, 307, 308) or not up.next_request:
            break
        nxt = up.next_request.url
        await up.aclose()
        up = await c.send(c.build_request(request.method, nxt, headers=headers, timeout=timeout), stream=True)
    if up.status_code >= 300 and up.status_code != 416:
        await up.aclose()
        await redis.delete(ck, fk)  # the link may have expired; the next request fetches a new one
        raise HTTPException(502, {"code": "UPSTREAM", "message": f"{label}'s server answered {up.status_code}."})
    if (took := time.monotonic() - t0) > 1.5:
        log.warning("slow pmedia link=%s first-byte=%.1fs", lid, took)
    if str(up.request.url) != url:
        await redis.setex(fk, 300, str(up.request.url))
    out = {k: v for k, v in up.headers.items() if k.lower() in {"content-length", "content-range", "accept-ranges", "etag", "last-modified"}}
    out.setdefault("Accept-Ranges", "bytes")
    out["Cache-Control"] = "private, max-age=3600"
    ctype = up.headers.get("content-type", "application/octet-stream")
    if request.method == "HEAD":
        await up.aclose()
        return Response(status_code=up.status_code, headers=out, media_type=ctype)

    async def body():
        try:
            async for chunk in up.aiter_raw(1 << 20):
                yield chunk
        finally:
            await up.aclose()

    return StreamingResponse(body(), status_code=up.status_code, headers=out, media_type=ctype)


# --- device-aware SSE ------------------------------------------------------------------------------------------------


def _profile(request: Request) -> smart.DeviceProfile | None:
    return smart.parse_profile(request.query_params.get("device") or request.headers.get("x-mq-device"))


async def device_events(events: AsyncIterator[dict], meta: dict, media_type: str, tmdb_id: int, season: int | None,
                        episode: int | None, request: Request) -> AsyncIterator[dict]:
    """Without a device profile the resolver's events pass through untouched. With one, every item list is re-ranked
    for the device and each item gains device_score / path / reasons / est_bitrate_mbps / runtime_min / cut."""
    dev = _profile(request)
    if dev is None:
        async for ev in events:
            yield ev
        return
    p = await smart.prefs()
    tkey = recovery.title_key(media_type, tmdb_id, season, episode)
    async for ev in events:
        if ev.get("type") in ("streams", "ready") and ev.get("items"):
            ctx = await smart.context([i["hash"] for i in ev["items"]], tkey)
            items = smart.annotate(ev["items"], dev, p, ctx, meta.get("runtime"), media_type, meta.get("title") or "")
            ev = {**ev, "items": items, "device": True}
            if ev["type"] == "ready":
                ev["best"] = items[0]["hash"]
        yield ev


# --- plan --------------------------------------------------------------------------------------------------------------


MediaType = Literal["movie", "tv"]


class TitleRef(BaseModel):
    media_type: MediaType
    tmdb_id: int
    season: int | None = None
    episode: int | None = None


class PlanReq(TitleRef):
    device: smart.LenientProfile = None
    prefs: smart.PrefsOverride | None = None
    limit: int = Field(20, ge=1, le=100)


async def _meta(ref: TitleRef) -> dict:
    if ref.media_type == "tv" and (ref.season is None or ref.episode is None):
        raise HTTPException(422, {"code": "EPISODE", "message": "season and episode are required"})
    m = await tmdb.meta(ref.media_type, ref.tmdb_id)
    if not m.get("imdb_id"):
        raise HTTPException(404, {"code": "NO_IMDB", "message": "No IMDb id for this title, can't look up sources."})
    return m


async def _items(m: dict, ref: TitleRef, ip: str) -> list[dict]:
    """The title's source list: the shared cache when present; else what a discovery already running for this title
    has found so far (the watch page's stream list starts one first); else run discovery until it is ready."""
    ck = f"streams:{resolver.CACHE_VERSION}:{m['imdb_id']}:{ref.season or 0}:{ref.episode or 0}"
    for i in range(8):  # up to ~1.6 s for a running discovery to list something
        hit = await redis.get(ck) or await redis.get(f"{ck}:partial")
        if hit:
            return json.loads(hit)["items"]
        if not await redis.exists(f"{ck}:busy"):
            break
        await asyncio.sleep(0.2)
    else:
        return []  # discovery is running but has nothing yet: the player keeps its own order
    items: list[dict] = []
    agen = resolver.resolve(m, ref.season, ref.episode, ip)
    try:
        async for ev in agen:
            if ev.get("type") in ("streams", "ready") and ev.get("items"):
                items = ev["items"]
                await resolver.remember_offered(m, ref.season, ref.episode, [i["hash"] for i in items])
            if ev.get("type") in ("ready", "done", "error"):
                break
    finally:
        await agen.aclose()
    return items


async def _plan(m: dict, ref: TitleRef, items: list[dict], dev, p: smart.Prefs) -> list[dict]:
    tkey = recovery.title_key(ref.media_type, ref.tmdb_id, ref.season, ref.episode)
    ctx = await smart.context([i["hash"] for i in items], tkey)
    return smart.annotate(items, dev, p, ctx, m.get("runtime"), ref.media_type, m.get("title") or "", drop_excluded=True)


def _candidate(i: dict) -> dict:
    keys = ("hash", "title", "size", "cached", "cache", "providers", "release", "score", "device_score", "path",
            "reasons", "est_bitrate_mbps", "runtime_min", "cut")
    return {k: i[k] for k in keys if k in i}


@router.post("/playback/plan")
async def plan(body: PlanReq, request: Request, link: LinkInfo = Depends(require_link)):
    m = await _meta(body)
    p = await smart.prefs(body.prefs)
    items = await _items(m, body, client_ip(request))
    ranked = await _plan(m, body, items, body.device or _profile(request), p)
    pb = (await advanced.get()).playback
    return {
        "candidates": [_candidate(i) for i in ranked[: body.limit]],
        "auto_source": pb.auto_source, "auto_switch": pb.auto_switch, "max_retries": pb.max_retries,
        "quality_mode": p.quality_mode, "target_resolution": smart.target_resolution(p, body.device),
        "runtime_min": m.get("runtime"),
    }


# --- failure -----------------------------------------------------------------------------------------------------------


class FailureReq(TitleRef):
    session_id: str = Field(pattern=r"^[A-Za-z0-9_-]{8,64}$")
    hash: str = Field(pattern=r"^[A-Fa-f0-9]{40}$")
    provider: str | None = Field(None, max_length=20, pattern=r"^[a-z]+$")
    kind: recovery.Kind
    position: float = Field(0, ge=0)
    duration: float | None = Field(None, ge=0)
    engine: Literal["mme", "legacy", "native"] | None = None
    path: Literal["native", "remux", "mme_webcodecs", "mme_wasm", "provider_transcode"] | None = None
    measured_mbps: float | None = Field(None, ge=0, le=100000)
    device: smart.LenientProfile = None


@router.post("/playback/failure")
async def failure(body: FailureReq, request: Request, link: LinkInfo = Depends(require_link)):
    try:
        await limiter.acquire(redis, f"pbfail:{link.id}", 60, 60_000)
    except limiter.RateLimited:
        raise HTTPException(429, {"code": "SLOW_DOWN", "message": "Too many failure reports"}) from None
    m = await _meta(body)
    h = body.hash.lower()
    pb = (await advanced.get()).playback
    p = await smart.prefs()
    dev = body.device or _profile(request)
    if body.measured_mbps:
        dev = (dev or smart.DeviceProfile()).model_copy(update={"measuredMbps": body.measured_mbps})
    tkey = recovery.title_key(body.media_type, body.tmdb_id, body.season, body.episode)
    await recovery.record(body.kind, tkey, h, body.provider)
    await metrics.incr("playback.failure")
    await metrics.incr(f"playback.failure.{body.kind}")

    s = await recovery.session(link.id, body.session_id)
    recovery.mark_tried(s, h, body.provider)

    # what the ladder could switch to
    items = await _items(m, body, client_ip(request))
    ranked = await _plan(m, body, items, dev, p)
    current = next((i for i in items if i["hash"] == h), None)
    cur_res = ((current or {}).get("release") or {}).get("resolution") or 0
    cur_cut = smart.cut_tags((current or {}).get("title", ""))
    fresh = [i for i in ranked if i["hash"] != h and not any(t[0] == i["hash"] for t in s["tried"])]
    lower = [i for i in fresh if cur_res and 0 < ((i.get("release") or {}).get("resolution") or 0) < cur_res]
    if body.kind in ("insufficient_throughput", "persistent_buffering", "software_decode_overload") and current:
        cur_br = smart.estimate_bitrate(int(current.get("size") or 0), m.get("runtime"), body.media_type)
        if cur_br:
            lower += [i for i in fresh if i not in lower and i.get("est_bitrate_mbps") and i["est_bitrate_mbps"] < cur_br * 0.6]
    others = [pv for pv in await registry.ordered() if pv.name != (body.provider or "")
              and not recovery.tried_pair(s, h, pv.name) and pv.name not in await recovery.excluded_providers(h)]
    cur_p = registry.get(body.provider) if body.provider and registry.known(body.provider) else await registry.primary()
    can_tc = bool(cur_p and cur_p.supports("transcoding")) and p.provider_transcoding != "never"
    alt_ok = body.engine in ("mme", "legacy") and (dev is None or dev.engine == "auto")

    step = recovery.next_step(body.kind, s, h, body.provider, max_retries=pb.max_retries, auto_switch=pb.auto_switch,
                              can_transcode=can_tc, on_transcode=body.path == "provider_transcode",
                              alt_engine_available=alt_ok, other_providers=bool(others), lower_available=bool(lower))
    nxt = None
    if step == "next_source":
        nxt = _candidate(fresh[0]) if fresh else None
        if nxt is None:
            step = "give_up"
    elif step == "lower_quality":
        nxt = _candidate(lower[0])
    elif step == "next_provider":
        nxt = {**(_candidate(current) if current else {"hash": h}), "provider": others[0].name}
    elif step == "choose_source":
        nxt = None
    recovery.apply(s, step, h, body.provider)
    await recovery.save_session(link.id, body.session_id, s)

    rule, pos = "absolute", body.position
    if nxt and nxt.get("hash") != h and smart.cut_tags(nxt.get("title", "")) != cur_cut:
        rule = "proportional"
    return {
        "action": step,
        "next": nxt,
        "exclude": sorted({t[0] for t in s["tried"]} | await recovery.excluded_hashes(tkey)),
        "position": {"seconds": max(0.0, pos - 3), "rule": rule},
        "attempt": s["answers"],
        "switches_left": max(0, pb.max_retries - s["switches"]),
        "alternatives": [_candidate(i) for i in fresh[:5]] if step == "choose_source" else [],
    }


# --- refresh -----------------------------------------------------------------------------------------------------------


class RefreshReq(TitleRef):
    hash: str = Field(pattern=r"^[A-Fa-f0-9]{40}$")
    provider: str | None = Field(None, max_length=20, pattern=r"^[a-z]+$")
    mode: Literal["direct", "hls"] = "direct"
    audio_index: int | None = None
    subtitle_index: int | None = None


@router.post("/playback/refresh")
async def refresh(body: RefreshReq, request: Request, link: LinkInfo = Depends(require_link)):
    """A new playback URL for the same hash/file. Same source authorisation as /play (only hashes listed for this
    title), and the new relay handles are bound to this invite link and device."""
    try:
        await limiter.acquire(redis, f"pbref:{link.id}", 30, 60_000)
    except limiter.RateLimited:
        raise HTTPException(429, {"code": "SLOW_DOWN", "message": "Too many refreshes"}) from None
    m = await _meta(body)
    h = body.hash.lower()
    if not await resolver.was_offered(m, body.season, body.episode, h, wait=0):
        raise HTTPException(403, {"code": "SOURCE_UNKNOWN", "message": "That source wasn't found for this title. Pick one from the list."})
    film = (m.get("title") or "", m.get("year")) if body.media_type == "movie" else None
    ip = client_ip(request)
    item, f = await playback.locate(h, body.season, body.episode, film, body.provider)
    name = item["provider"]
    keys = ([f"dlraw:{item['id']}:{f['id']}", f"dlfinal:{item['id']}:{f['id']}", f"play:{h}:{f['id']}:{ip}"] if name == "torbox"
            else [f"pv:dl:{name}:{item['id']}:{f['id']}", f"pv:dlfinal:{name}:{item['id']}:{f['id']}"])
    await redis.delete(*keys)
    if body.mode == "hls":
        pat = f"hls:{h}:{f['id']}:*" if name == "torbox" else f"pv:hls:{name}:{h}:{f['id']}:*"
        async for k in redis.scan_iter(pat):
            await redis.delete(k)
    else:
        p = registry.get(name)
        raw = await registry.call(p, "refresh_url", item["id"], f["id"], None, flight=False)
        await redis.setex(keys[0], 480, raw)
    return await playback.play(h, body.season, body.episode, body.mode, ip, body.audio_index, body.subtitle_index,
                               link.id, film, link.device_id, name)


class RecoveredReq(BaseModel):
    action: Literal["recover_session", "refresh_url", "reconnect", "alt_engine", "provider_transcode", "next_source",
                    "next_provider", "lower_quality"]


@router.post("/playback/recovered")
async def recovered(body: RecoveredReq, link: LinkInfo = Depends(require_link)):
    """The player recovered after a failure (counted for the admin Monitor tab; nothing per-viewer is stored)."""
    try:
        await limiter.acquire(redis, f"pbrec:{link.id}", 60, 60_000)
    except limiter.RateLimited:
        raise HTTPException(429, {"code": "SLOW_DOWN", "message": "Too many reports"}) from None
    await metrics.incr("playback.recovered")
    await metrics.incr(f"playback.recovered.{body.action}")
    return {"ok": True}
