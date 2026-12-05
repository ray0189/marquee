"""Debrid-Link adapter.

Docs: https://debrid-link.com/api_doc/v2/introduction (rendered in a browser, read 2026-12-04; the pages need
JavaScript). Verified there: base https://debrid-link.com/api/v2, `Authorization: Bearer <token or private API key>`,
envelope {success, value, pagination?} / {success:false, error}, GET /account/infos (accountType, premiumLeft),
POST /seedbox/add (url = torrent URL, magnet or hash; "The hash is only added if it is already cached"),
GET /seedbox/list (ids, page, perPage 20..100) with files[] {id, name, size, downloadUrl, downloadPercent},
DELETE /seedbox/{ids}/remove, and the error code list.
Listed but not verified field-by-field (so not used): /stream/transcode/add, /stream/transcode/{id}/infos.
No batch cache-check endpoint is listed: adding by hash is the cache check.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

from .base import Provider
from .errors import ProviderNotCached, make

BASE = "https://debrid-link.com/api/v2"

_CODES = {
    "badToken": "auth", "unverifiedEmail": "quota", "floodDetected": "rate_limited",
    "maxTorrent": "quota", "maxTransfer": "quota", "maxLink": "quota", "maxLinkHost": "quota", "maxData": "quota",
    "maxDataHost": "quota", "torrentTooBig": "quota", "badId": "not_found", "fileNotFound": "not_found",
    "internalError": "unavailable", "freeServerOverload": "unavailable", "maintenanceHost": "unavailable",
    "fileNotAvailable": "unavailable", "infringingFile": "unavailable", "unknowR": "unsupported",
    "notAddTorrent": "not_cached", "badArguments": "upstream",
}


class DebridLink(Provider):
    name = "debridlink"
    label = "Debrid-Link"
    docs_url = "https://debrid-link.com/api_doc/v2/introduction"
    per_minute = 60  # no number documented; floodDetected blocks for ~1 h, so stay well clear
    timeout_s = 12.0
    capabilities = {
        "cache_check": "unsupported",
        "transcoding": "unknown",
        "usenet": "unsupported",
        "range_requests": "unknown",
        "audio_track_selection": "unknown",
        "subtitle_selection": "unknown",
        "ip_independent_urls": "unknown",
        "library": "supported",
    }

    async def _req(self, method: str, path: str, *, key: str | None = None, params: dict | None = None, json_body: Any = None) -> dict:
        r = await self._send(method, BASE + path, key=key, params=params, json_body=json_body)
        try:
            body = r.json()
        except Exception:  # noqa: BLE001
            raise make("unavailable" if r.status_code >= 500 else "upstream", f"DL_{r.status_code}", "Non-JSON answer", r.status_code, self.name) from None
        if r.status_code >= 400 or not body.get("success"):
            code = str(body.get("error") or f"HTTP_{r.status_code}")
            kind = _CODES.get(code) or ("rate_limited" if r.status_code == 429 else "unavailable" if r.status_code >= 500 else "upstream")
            raise make(kind, code, code, r.status_code, self.name)
        return body

    async def verify(self, key: str) -> dict:
        return _account((await self._req("GET", "/account/infos", key=key)).get("value") or {})

    async def account(self) -> dict:
        return _account((await self._req("GET", "/account/infos")).get("value") or {})

    async def _list(self, ids: str) -> dict | None:
        rows = (await self._req("GET", "/seedbox/list", params={"ids": ids})).get("value") or []
        return rows[0] if rows else None

    async def add(self, info_hash: str, cached_only: bool = True) -> dict | None:
        try:
            v = (await self._req("POST", "/seedbox/add", json_body={"url": info_hash.lower(), "wait": False})).get("value") or {}
        except ProviderNotCached:
            raise ProviderNotCached("NOT_CACHED", "Not cached on Debrid-Link", provider=self.name) from None
        for i in range(3):
            if v.get("isZip") or not v.get("files"):
                v = await self._list(str(v.get("id"))) or v
            if _ready(v):
                return _item(v, info_hash)
            if i < 2:
                await asyncio.sleep(0.8)
                v = await self._list(str(v.get("id"))) or v
        return None  # accepted (so cached) but not ready yet: the caller reports "still preparing"

    async def item(self, item_id: Any) -> dict | None:
        v = await self._list(str(item_id))
        return _item(v) if v and _ready(v) else None

    async def library(self) -> list[dict]:
        out, page = [], 0
        while page < 20:
            body = await self._req("GET", "/seedbox/list", params={"page": page, "perPage": 100})
            out += [_item(v) for v in body.get("value") or [] if _ready(v)]
            nxt = (body.get("pagination") or {}).get("next", -1)
            if nxt in (-1, None):
                break
            page = nxt
        return out

    async def download_url(self, item_id: Any, file_id: Any, user_ip: str | None = None) -> str:
        v = await self._list(str(item_id))
        f = next((x for x in (v or {}).get("files") or [] if str(x.get("id")) == str(file_id)), None)
        url = (f or {}).get("downloadUrl")
        if not isinstance(url, str) or not url.startswith("http"):
            raise make("not_found", "DL_FILE", "File not in this torrent", provider=self.name)
        return url


def _ready(v: dict) -> bool:
    files = v.get("files") or []
    return bool(files) and not v.get("isZip") and all((f.get("downloadPercent") or 0) >= 100 for f in files)


def _item(v: dict, info_hash: str = "") -> dict:
    files = [{"id": f.get("id"), "name": f.get("name") or "", "size": f.get("size") or 0} for f in v.get("files") or []]
    return {"id": str(v.get("id")), "hash": (v.get("hashString") or info_hash).lower(), "name": v.get("name") or "",
            "size": v.get("totalSize") or 0, "ready": _ready(v), "files": files}


def _account(v: dict) -> dict:
    t = v.get("accountType")
    left = int(v.get("premiumLeft") or 0)
    return {"premium": t in (1, 2), "expires_at": int(time.time()) + left if left else None,
            "plan": {0: "free", 1: "premium", 2: "lifetime"}.get(t, None), "quota_used": None}
