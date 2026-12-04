"""Real-Debrid adapter.

Docs: https://api.real-debrid.com/ (REST 1.0, read 2026-12-04). Verified there: Bearer auth, GET /user,
POST /torrents/addMagnet, GET /torrents/info/{id}, POST /torrents/selectFiles/{id}, GET /torrents,
DELETE /torrents/delete/{id}, POST /unrestrict/link, GET /streaming/transcode/{id}, error {error, error_code},
250 requests/minute.
Not documented any more: /torrents/instantAvailability (error code 37 is "Disabled endpoint"), so there is no
cache check: a hash is added, and if Real-Debrid hasn't finished it within a few seconds it was not cached and is
removed again (cached-only mode).
Assumption (not stated in the docs, flagged in docs/PROVIDERS.md): `links` lists one link per selected file in file
order; if the counts differ the file is reported unsupported rather than guessed.
"""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Any

from ..rds import redis
from ..release import is_video
from .base import Provider, magnet
from .errors import ProviderNotCached, ProviderUnsupported, make

BASE = "https://api.real-debrid.com/rest/1.0"

# error_code -> kind (https://api.real-debrid.com/ "Errors")
_CODES = {
    8: "auth", 9: "quota", 14: "auth", 15: "auth", 20: "quota", 21: "quota", 22: "auth", 23: "quota",
    5: "rate_limited", 34: "rate_limited", 36: "quota", 37: "unsupported",
    7: "not_found", 24: "not_found", 6: "unavailable", 17: "unavailable", 19: "unavailable", 25: "unavailable",
    35: "unavailable", 29: "quota", 33: "upstream",
}


class RealDebrid(Provider):
    name = "realdebrid"
    label = "Real-Debrid"
    docs_url = "https://api.real-debrid.com/"
    per_minute = 200  # documented limit 250/min
    timeout_s = 12.0
    capabilities = {
        "cache_check": "unsupported",
        "transcoding": "supported",
        "usenet": "unsupported",
        "range_requests": "unknown",
        "audio_track_selection": "unsupported",
        "subtitle_selection": "unsupported",
        "ip_independent_urls": "unknown",
        "library": "supported",
    }

    async def _req(self, method: str, path: str, *, key: str | None = None, data: dict | None = None, params: dict | None = None) -> Any:
        r = await self._send(method, BASE + path, key=key, data=data, params=params)
        if r.status_code == 204 or (r.status_code < 300 and not r.content):
            return None
        try:
            body = r.json()
        except Exception:  # noqa: BLE001
            body = {}
        if r.status_code >= 400 or (isinstance(body, dict) and "error" in body and r.status_code >= 300):
            code = body.get("error_code") if isinstance(body, dict) else None
            kind = _CODES.get(code) or {401: "auth", 403: "quota", 404: "not_found", 429: "rate_limited"}.get(
                r.status_code, "unavailable" if r.status_code >= 500 else "upstream")
            msg = str(body.get("error") or f"HTTP {r.status_code}") if isinstance(body, dict) else f"HTTP {r.status_code}"
            raise make(kind, f"RD_{code if code is not None else r.status_code}", msg, r.status_code, self.name)
        return body

    # --- account ---

    async def verify(self, key: str) -> dict:
        return _account(await self._req("GET", "/user", key=key))

    async def account(self) -> dict:
        return _account(await self._req("GET", "/user"))

    # --- torrents ---

    async def _info(self, tid: str) -> dict:
        return await self._req("GET", f"/torrents/info/{tid}") or {}

    async def add(self, info_hash: str, cached_only: bool = True) -> dict | None:
        created = await self._req("POST", "/torrents/addMagnet", data={"magnet": magnet(info_hash)})
        tid = str((created or {}).get("id") or "")
        if not tid:
            return None
        info = await self._info(tid)
        if info.get("status") == "waiting_files_selection":
            vids = [str(f["id"]) for f in info.get("files") or [] if is_video({"name": f.get("path", "")})]
            await self._req("POST", f"/torrents/selectFiles/{tid}", data={"files": ",".join(vids) or "all"})
        for i in range(3):  # a cached torrent is "downloaded" almost at once
            info = await self._info(tid)
            if info.get("status") == "downloaded":
                return _item(info)
            if i < 2:
                await asyncio.sleep(0.8)
        if cached_only:
            try:
                await self._req("DELETE", f"/torrents/delete/{tid}")
            finally:
                raise ProviderNotCached("NOT_CACHED", "Not cached on Real-Debrid", provider=self.name)
        return None

    async def item(self, item_id: Any) -> dict | None:
        info = await self._info(str(item_id))
        return _item(info) if info.get("status") == "downloaded" else None

    async def library(self) -> list[dict]:
        rows = await self._req("GET", "/torrents", params={"page": 1, "limit": 100}) or []
        done = [r for r in rows if r.get("status") == "downloaded"][:50]  # each needs an info call: keep it bounded
        out = []
        for r in done:
            info = await self._info(str(r["id"]))
            if info:
                out.append(_item(info))
        return out

    async def download_url(self, item_id: Any, file_id: Any, user_ip: str | None = None) -> str:
        info = await self._info(str(item_id))
        sel = [f for f in info.get("files") or [] if f.get("selected")]
        links = info.get("links") or []
        if len(sel) != len(links):
            raise ProviderUnsupported("RD_LINKS", "Real-Debrid packed this torrent's files; pick another source", provider=self.name)
        idx = next((i for i, f in enumerate(sel) if str(f["id"]) == str(file_id)), None)
        if idx is None:
            raise make("not_found", "RD_FILE", "File not in this torrent", provider=self.name)
        un = await self._req("POST", "/unrestrict/link", data={"link": links[idx]}) or {}
        if un.get("id"):
            await redis.setex(f"pv:rd:uid:{item_id}:{file_id}", 6 * 3600, str(un["id"]))
        url = un.get("download")
        if not isinstance(url, str) or not url.startswith("http"):
            raise make("upstream", "RD_BAD_LINK", "Real-Debrid did not return a download link", provider=self.name)
        return url

    async def stream(self, item_id: Any, file_id: Any, audio_index: int | None = None, subtitle_index: int | None = None) -> dict:
        uid = await redis.get(f"pv:rd:uid:{item_id}:{file_id}")
        if not uid:
            await self.download_url(item_id, file_id)
            uid = await redis.get(f"pv:rd:uid:{item_id}:{file_id}")
        data = await self._req("GET", f"/streaming/transcode/{uid}") or {}
        apple = data.get("apple") or {}
        url = next((v for v in apple.values() if isinstance(v, str) and v.startswith("http")), None) if isinstance(apple, dict) else None
        return {"hls_url": url, "needs_transcoding": True, "audios": [], "subtitles": [], "video": {}}


def _account(u: dict) -> dict:
    exp = None
    if u.get("expiration"):
        try:
            exp = int(datetime.fromisoformat(str(u["expiration"]).replace("Z", "+00:00")).timestamp())
        except ValueError:
            exp = None
    return {"premium": u.get("type") == "premium", "expires_at": exp, "plan": u.get("type"), "quota_used": None}


def _item(info: dict) -> dict:
    files = [{"id": f["id"], "name": str(f.get("path") or "").lstrip("/"), "size": f.get("bytes") or 0}
             for f in info.get("files") or [] if f.get("selected")]
    return {"id": str(info.get("id")), "hash": str(info.get("hash") or "").lower(), "name": info.get("filename") or "",
            "size": info.get("bytes") or 0, "ready": info.get("status") == "downloaded", "files": files}
