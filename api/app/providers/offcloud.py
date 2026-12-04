"""Offcloud adapter (minimal; most of its API shape is undocumented).

Docs: https://github.com/offcloud/offcloud-api (README, "official Offcloud.com API documentation"; read 2026-12-04;
https://offcloud.com/api only shows a login page). Verified there: base https://offcloud.com/api, `?key=<api key>`
auth, POST /cache (hashes), POST /cloud (url -> requestId, status, fileName, url), POST /cloud/status (requestId),
GET /cloud/explore/{requestId} (array of file links), errors as {"error": "..."}.
NOT documented: the /cache response shape, any account/plan endpoint, delete, rate limits. Therefore:
- cache_check is "unknown": the answer is parsed defensively and, when it can't be read, Marquee assumes "not
  cached" in cached-only mode (it never starts an uncached cloud download it couldn't remove again);
- verify() can only show that the key is accepted, not plan or expiry.
The key travels in the query string (the only documented method): the shared httpx client logs at WARNING only and
adapter errors never include URLs.
"""

from __future__ import annotations

from typing import Any
from urllib.parse import unquote, urlsplit

from .base import Provider, magnet
from .errors import ProviderNotCached, make

BASE = "https://offcloud.com/api"


class Offcloud(Provider):
    name = "offcloud"
    label = "Offcloud"
    docs_url = "https://github.com/offcloud/offcloud-api"
    per_minute = 60
    timeout_s = 15.0
    capabilities = {
        "cache_check": "unknown",
        "transcoding": "unsupported",
        "usenet": "unknown",
        "range_requests": "unknown",
        "audio_track_selection": "unsupported",
        "subtitle_selection": "unsupported",
        "ip_independent_urls": "unknown",
        "library": "unsupported",
    }

    async def embeds_secret(self, url: str) -> bool:
        return await super().embeds_secret(url) or "key=" in url

    async def _req(self, method: str, path: str, *, key: str | None = None, data: Any = None) -> Any:
        r = await self._send(method, BASE + path, key=key, auth="query", query_key_name="key", data=data)
        if r.status_code == 429:
            raise make("rate_limited", "OC_429", "Offcloud is rate limiting this account", 429, self.name)
        try:
            body = r.json()
        except Exception:  # noqa: BLE001
            raise make("unavailable" if r.status_code >= 500 else "upstream", f"OC_{r.status_code}", "Non-JSON answer", r.status_code, self.name) from None
        if isinstance(body, dict) and body.get("error"):
            msg = str(body["error"])
            low = msg.lower()
            kind = "auth" if (r.status_code in (401, 403) or "key" in low or "log" in low) else "quota" if "premium" in low else "upstream"
            raise make(kind, "OC_ERROR", msg[:200], r.status_code, self.name)
        if r.status_code >= 400:
            raise make("unavailable" if r.status_code >= 500 else "upstream", f"OC_{r.status_code}", f"HTTP {r.status_code}", r.status_code, self.name)
        return body

    async def verify(self, key: str) -> dict:
        await self._req("POST", "/cache", key=key, data={"hashes[]": ["0" * 40]})
        return {"premium": None, "expires_at": None, "plan": None, "quota_used": None}

    async def account(self) -> dict:
        return await self.verify(await self.key())

    async def cached_status(self, hashes: list[str]) -> dict[str, bool]:
        hashes = [h.lower() for h in hashes][:100]
        body = await self._req("POST", "/cache", data={"hashes[]": hashes})
        items = body.get("cachedItems") if isinstance(body, dict) else body if isinstance(body, list) else None
        if not isinstance(items, list):
            return {}  # shape not documented: say nothing rather than guess
        have = {str(x).lower() for x in items if isinstance(x, str)}
        return {h: h in have for h in hashes}

    async def add(self, info_hash: str, cached_only: bool = True) -> dict | None:
        if cached_only and not (await self.cached_status([info_hash])).get(info_hash.lower(), False):
            raise ProviderNotCached("NOT_CACHED", "Not cached on Offcloud (or its cache answer couldn't be read)", provider=self.name)
        c = await self._req("POST", "/cloud", data={"url": magnet(info_hash)})
        rid = (c or {}).get("requestId")
        if not rid or c.get("status") != "downloaded":
            return None
        return await self.item(rid, c.get("fileName") or "", info_hash)

    async def item(self, item_id: Any, name: str = "", info_hash: str = "") -> dict | None:
        links = await self._req("GET", f"/cloud/explore/{item_id}")
        if not isinstance(links, list):
            return None
        files = [{"id": i, "name": unquote(urlsplit(u).path.rsplit("/", 1)[-1]), "size": 0} for i, u in enumerate(links) if isinstance(u, str)]
        return {"id": str(item_id), "hash": info_hash.lower(), "name": name, "size": 0, "ready": True, "files": files}

    async def download_url(self, item_id: Any, file_id: Any, user_ip: str | None = None) -> str:
        links = await self._req("GET", f"/cloud/explore/{item_id}")
        try:
            url = links[int(file_id)]
        except (TypeError, ValueError, IndexError, KeyError):
            raise make("not_found", "OC_FILE", "File not in this download", provider=self.name) from None
        if not isinstance(url, str) or not url.startswith("http"):
            raise make("upstream", "OC_BAD_LINK", "Offcloud did not return a link", provider=self.name)
        return url
