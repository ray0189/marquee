"""AllDebrid adapter.

Docs: https://docs.alldebrid.com/ (newest changelog entry 20/01/2025, read 2026-12-04). Verified there: base
https://api.alldebrid.com, Bearer auth (the "agent" parameter is no longer required), POST by default,
/v4/user, /v4/magnet/upload (returns `ready`), /v4.1/magnet/status, /v4/magnet/files (tree of {n, s, l, e}),
/v4/magnet/delete, /v4/link/unlock, error envelope {status:"error", error:{code, message}}, 12 req/s and 600 req/min.
Not documented: /magnet/instant, so there is no cache check; `ready` on upload is used instead (cached-only mode
deletes a magnet that isn't ready).
"""

from __future__ import annotations

import json
from typing import Any

from ..rds import redis
from .base import Provider
from .errors import ProviderNotCached, make

BASE = "https://api.alldebrid.com"

_QUOTA = {"MUST_BE_PREMIUM", "MAGNET_MUST_BE_PREMIUM", "FREE_TRIAL_LIMIT_REACHED", "MAGNET_TOO_MANY_ACTIVE",
          "MAGNET_TOO_MANY", "LINK_HOST_LIMIT_REACHED", "LINK_TOO_MANY_DOWNLOADS", "LINK_HOST_FULL", "MAGNET_TOO_LARGE"}
_UNAVAILABLE = {"MAINTENANCE", "NO_SERVER", "MAGNET_NO_SERVER", "LINK_HOST_UNAVAILABLE", "LINK_TEMPORARY_UNAVAILABLE"}
_NOT_FOUND = {"MAGNET_INVALID_ID", "LINK_DOWN", "MAGNET_INVALID_URI"}


def _kind(code: str) -> str:
    if code.startswith("AUTH_") or code == "ACCOUNT_INVALID":
        return "auth"
    if code in _QUOTA:
        return "quota"
    if code in _UNAVAILABLE:
        return "unavailable"
    if code in _NOT_FOUND:
        return "not_found"
    return "upstream"


class AllDebrid(Provider):
    name = "alldebrid"
    label = "AllDebrid"
    docs_url = "https://docs.alldebrid.com/"
    per_minute = 300  # documented 600/min
    timeout_s = 12.0
    capabilities = {
        "cache_check": "unsupported",
        "transcoding": "unsupported",  # /link/streaming only picks among a hoster's own qualities
        "usenet": "unsupported",
        "range_requests": "unknown",
        "audio_track_selection": "unsupported",
        "subtitle_selection": "unsupported",
        "ip_independent_urls": "unknown",
        "library": "supported",
    }

    async def _req(self, path: str, data: Any = None, key: str | None = None) -> Any:
        r = await self._send("POST", BASE + path, key=key, data=data)
        if r.status_code == 429:
            raise make("rate_limited", "AD_429", "AllDebrid is rate limiting this account", 429, self.name)
        try:
            body = r.json()
        except Exception:  # noqa: BLE001
            kind = "unavailable" if r.status_code >= 500 else "upstream"
            raise make(kind, f"AD_{r.status_code}", f"HTTP {r.status_code} with a non-JSON body", r.status_code, self.name) from None
        if not isinstance(body, dict) or body.get("status") != "success":
            err = (body.get("error") if isinstance(body, dict) else None) or {}
            code = str(err.get("code") or f"HTTP_{r.status_code}")
            kind = _kind(code) if r.status_code < 500 else "unavailable"
            raise make(kind, code, str(err.get("message") or ""), r.status_code, self.name)
        return body.get("data") or {}

    async def verify(self, key: str) -> dict:
        return _account((await self._req("/v4/user", key=key)).get("user") or {})

    async def account(self) -> dict:
        return _account((await self._req("/v4/user")).get("user") or {})

    async def _files(self, mid: Any) -> list[dict]:
        """Flattened video-or-not files with their links, cached briefly (download_url needs the link)."""
        ck = f"pv:ad:files:{mid}"
        if raw := await redis.get(ck):
            return json.loads(raw)
        data = await self._req("/v4/magnet/files", data={"id[]": [str(mid)]})
        mags = data.get("magnets") or []
        m = mags[0] if mags else {}
        if m.get("error"):
            e = m["error"]
            raise make(_kind(str(e.get("code") or "")), str(e.get("code") or "AD"), str(e.get("message") or ""), provider=self.name)
        out: list[dict] = []

        def walk(nodes: list, prefix: str) -> None:
            for n in nodes or []:
                if "e" in n:
                    walk(n["e"], f"{prefix}{n.get('n', '')}/")
                else:
                    out.append({"id": len(out), "name": f"{prefix}{n.get('n', '')}", "size": n.get("s") or 0, "link": n.get("l") or ""})

        walk(m.get("files") or [], "")
        await redis.setex(ck, 600, json.dumps(out))
        return out

    async def _status(self, mid: Any) -> dict:
        data = await self._req("/v4.1/magnet/status", data={"id": str(mid)})
        mags = data.get("magnets")
        if isinstance(mags, list):
            return mags[0] if mags else {}
        return mags or {}

    async def _item(self, mid: Any, info: dict, info_hash: str = "") -> dict:
        files = [{k: f[k] for k in ("id", "name", "size")} for f in await self._files(mid)]
        return {"id": str(mid), "hash": (info_hash or info.get("hash") or "").lower(), "name": info.get("filename") or info.get("name") or "",
                "size": info.get("size") or 0, "ready": True, "files": files}

    async def add(self, info_hash: str, cached_only: bool = True) -> dict | None:
        data = await self._req("/v4/magnet/upload", data={"magnets[]": [info_hash.lower()]})
        m = (data.get("magnets") or [{}])[0]
        if m.get("error"):
            e = m["error"]
            raise make(_kind(str(e.get("code") or "")), str(e.get("code") or "AD"), str(e.get("message") or ""), provider=self.name)
        mid = m.get("id")
        if mid is None:
            return None
        if m.get("ready"):
            return await self._item(mid, m, info_hash)
        if cached_only:
            try:
                await self._req("/v4/magnet/delete", data={"id": str(mid)})
            finally:
                raise ProviderNotCached("NOT_CACHED", "Not cached on AllDebrid", provider=self.name)
        return None

    async def item(self, item_id: Any) -> dict | None:
        st = await self._status(item_id)
        if st.get("statusCode") != 4:  # 4 = Ready
            return None
        return await self._item(item_id, st)

    async def library(self) -> list[dict]:
        data = await self._req("/v4.1/magnet/status", data={"status": "ready"})
        out = []
        for m in (data.get("magnets") or [])[:100]:
            try:
                out.append(await self._item(m["id"], m))
            except Exception:  # noqa: BLE001  (one bad entry shouldn't drop the library)
                continue
        return out

    async def download_url(self, item_id: Any, file_id: Any, user_ip: str | None = None) -> str:
        files = await self._files(item_id)
        f = next((x for x in files if str(x["id"]) == str(file_id)), None)
        if not f or not f.get("link"):
            raise make("not_found", "AD_FILE", "File not in this magnet", provider=self.name)
        data = await self._req("/v4/link/unlock", data={"link": f["link"]})
        if data.get("delayed") and not data.get("link"):
            raise make("unavailable", "AD_DELAYED", "AllDebrid is still preparing this link, try again shortly", provider=self.name)
        url = data.get("link")
        if not isinstance(url, str) or not url.startswith("http"):
            raise make("upstream", "AD_BAD_LINK", "AllDebrid did not return a download link", provider=self.name)
        return url


def _account(u: dict) -> dict:
    until = u.get("premiumUntil") or None
    return {"premium": bool(u.get("isPremium")), "expires_at": int(until) if until else None,
            "plan": "premium" if u.get("isPremium") else ("trial" if u.get("isTrial") else "free"), "quota_used": None}
