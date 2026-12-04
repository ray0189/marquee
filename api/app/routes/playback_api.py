"""Viewer playback routes added with the provider layer (mounted under /api).

/pmedia/{sig}  relay for non-TorBox provider files (same rules as /api/media for TorBox)
"""

from __future__ import annotations

import logging
import time

import httpx
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import StreamingResponse

from .. import devices
from ..deps import _link_state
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
