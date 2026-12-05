"""Premiumize.me adapter.

Docs: https://www.premiumize.me/api (read 2026-12-04; the SwaggerHub copy is gone). Verified there: base
https://www.premiumize.me/api, Bearer auth, GET /account/info (premium_until, limit_used), POST /cache/check
(items[] -> parallel arrays), POST /transfer/directdl (src -> content[] {path, size, link}), POST /transfer/create,
error envelope {status:"error", message, code} with HTTP 200 for business errors.
Deprecated there and not used: stream_link / transcode_status (so no provider transcoding).
Files are reached through /transfer/directdl, so nothing is added to the account's cloud storage for cached items.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

from ..rds import redis
from .base import Provider, magnet
from .errors import ProviderNotCached, make

BASE = "https://www.premiumize.me/api"

_CODES = {
    "authentication_failed": "auth", "rate_limit_reached": "rate_limited", "account_limit_reached": "quota",
    "not_found": "not_found", "service_limit_reached": "unavailable", "transient_error": "unavailable",
    "unknown_error": "upstream", "invalid_request": "upstream",
}


class Premiumize(Provider):
    name = "premiumize"
    label = "Premiumize"
    docs_url = "https://www.premiumize.me/api"
    per_minute = 120  # no numeric limit documented; stay modest
    timeout_s = 15.0
    capabilities = {
        "cache_check": "supported",
        "transcoding": "unsupported",
        "usenet": "unknown",
        "range_requests": "unknown",
        "audio_track_selection": "unsupported",
        "subtitle_selection": "unsupported",
        "ip_independent_urls": "unknown",
        "library": "unsupported",  # the cloud folder API exists; Marquee streams through directdl instead
    }

    async def _req(self, method: str, path: str, *, key: str | None = None, data: Any = None, params: dict | None = None) -> dict:
        r = await self._send(method, BASE + path, key=key, data=data, params=params)
        if r.status_code == 429:
            raise make("rate_limited", "PM_429", "Premiumize is rate limiting this account", 429, self.name)
        try:
            body = r.json()
        except Exception:  # noqa: BLE001
            raise make("unavailable" if r.status_code >= 500 else "upstream", f"PM_{r.status_code}", "Non-JSON answer", r.status_code, self.name) from None
        if r.status_code in (401, 403):
            raise make("auth", "authentication_failed", str(body.get("message") or ""), r.status_code, self.name)
        if not isinstance(body, dict) or body.get("status") != "success":
            code = str((body or {}).get("code") or "unknown_error")
            raise make(_CODES.get(code, "upstream"), code, str((body or {}).get("message") or ""), r.status_code, self.name)
        return body

    async def verify(self, key: str) -> dict:
        return _account(await self._req("GET", "/account/info", key=key))

    async def account(self) -> dict:
        return _account(await self._req("GET", "/account/info"))

    async def cached_status(self, hashes: list[str]) -> dict[str, bool]:
        hashes = list(dict.fromkeys(h.lower() for h in hashes))
        known = await redis.mget([f"pv:premiumize:cached:{h}" for h in hashes]) if hashes else []
        result = {h: v == "1" for h, v in zip(hashes, known) if v is not None}
        todo = [h for h, v in zip(hashes, known) if v is None]
        sem = asyncio.Semaphore(2)

        async def batch(chunk: list[str]) -> None:
            async with sem:
                body = await self._req("POST", "/cache/check", data={"items[]": [magnet(h) for h in chunk]})
            flags = body.get("response") or []
            pipe = redis.pipeline()
            for h, hit in zip(chunk, flags):
                result[h] = bool(hit)
                pipe.setex(f"pv:premiumize:cached:{h}", 6 * 3600 if hit else 20 * 60, "1" if hit else "0")
            await pipe.execute()

        await asyncio.gather(*(batch(todo[i:i + 50]) for i in range(0, len(todo), 50)))
        return result

    async def _content(self, info_hash: str) -> list[dict]:
        ck = f"pv:pm:dl:{info_hash.lower()}"
        if raw := await redis.get(ck):
            return json.loads(raw)
        body = await self._req("POST", "/transfer/directdl", data={"src": magnet(info_hash)})
        content = [{"id": i, "name": c.get("path") or "", "size": int(c.get("size") or 0), "link": c.get("link") or ""}
                   for i, c in enumerate(body.get("content") or [])]
        await redis.setex(ck, 1800, json.dumps(content))
        return content

    async def add(self, info_hash: str, cached_only: bool = True) -> dict | None:
        cached = (await self.cached_status([info_hash])).get(info_hash.lower(), False)
        if not cached:
            if cached_only:
                raise ProviderNotCached("NOT_CACHED", "Not cached on Premiumize", provider=self.name)
            await self._req("POST", "/transfer/create", data={"src": magnet(info_hash)})
            return None
        content = await self._content(info_hash)
        if not content:
            return None
        top = content[0]["name"].split("/", 1)[0]
        return {"id": info_hash.lower(), "hash": info_hash.lower(), "name": top, "size": sum(c["size"] for c in content),
                "ready": True, "files": [{k: c[k] for k in ("id", "name", "size")} for c in content]}

    async def download_url(self, item_id: Any, file_id: Any, user_ip: str | None = None) -> str:
        content = await self._content(str(item_id))
        f = next((c for c in content if str(c["id"]) == str(file_id)), None)
        if not f or not f["link"].startswith("http"):
            raise make("not_found", "PM_FILE", "File not in this transfer", provider=self.name)
        return f["link"]

    async def refresh_url(self, item_id: Any, file_id: Any, user_ip: str | None = None) -> str:
        await redis.delete(f"pv:pm:dl:{str(item_id).lower()}")
        return await self.download_url(item_id, file_id, user_ip)


def _account(b: dict) -> dict:
    until = b.get("premium_until")
    used = b.get("limit_used")
    return {"premium": bool(until), "expires_at": int(until) if until else None, "plan": "premium" if until else "free",
            "quota_used": float(used) if isinstance(used, (int, float)) else None}
