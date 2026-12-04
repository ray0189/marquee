"""TorBox adapter: a thin wrapper over `app.torbox`, which stays the only module that talks to TorBox.

Behaviour is the same as before the provider layer existed: same endpoints, same Redis keys (`cached:*`, `tb:me`),
same budgets, same errors (TorBoxError is a ProviderError).
Docs: https://api-docs.torbox.app/ (checked 2026-12-04).
"""

from __future__ import annotations

import asyncio
from typing import Any

from .. import settings_store as store, torbox as tb
from ..config import cfg
from ..rds import redis
from .base import Provider
from .errors import ProviderNotCached


class TorBox(Provider):
    name = "torbox"
    label = "TorBox"
    docs_url = "https://api-docs.torbox.app/"
    per_minute = 280  # the module's own budget (cfg.limit_per_min) applies; this is informational
    timeout_s = 25.0  # the shared client already times out at 20 s; this is only a backstop
    capabilities = {
        "cache_check": "supported",
        "transcoding": "supported",  # /stream/createstream (Pro plan)
        "usenet": "supported",  # /usenet/* endpoints exist; Marquee discovery is torrent-only for now
        "range_requests": "supported",
        "audio_track_selection": "supported",
        "subtitle_selection": "supported",
        "ip_independent_urls": "supported",  # requestdl takes an optional user_ip only to pick a CDN
        "library": "supported",
    }

    async def key(self) -> str:
        return await store.torbox_key()  # settings "torbox_key", else env TORBOX_API_KEY (unchanged)

    async def verify(self, key: str) -> dict:
        return _account(await tb.user_me(key=key))

    async def account(self) -> dict:
        return _account(await tb.user_me_cached())

    async def cached_status(self, hashes: list[str]) -> dict[str, bool]:
        return await tb.cached_status(hashes)

    async def add(self, info_hash: str, cached_only: bool = True) -> dict | None:
        if cached_only and not (await tb.cached_status([info_hash])).get(info_hash.lower(), False):
            raise ProviderNotCached("NOT_CACHED", "Not cached on TorBox", provider=self.name)
        created = await tb.create_torrent(info_hash)
        tid = created.get("torrent_id")
        if not tid:
            return None
        full = None
        for _ in range(4):  # cached torrents appear almost instantly
            full = await tb.mylist_one(int(tid))
            if full and full.get("files"):
                break
            await asyncio.sleep(0.7)
        return full or {"id": int(tid), "files": []}

    async def item(self, item_id: Any) -> dict | None:
        return await tb.mylist_one(int(item_id))

    async def library(self) -> list[dict]:
        return await tb.mylist_all()

    async def download_url(self, item_id: Any, file_id: Any, user_ip: str | None = None) -> str:
        return await tb.request_dl_raw(int(item_id), int(file_id), user_ip)

    async def safe_download_url(self, item_id: Any, file_id: Any, user_ip: str | None = None) -> str:
        return await tb.request_dl(int(item_id), int(file_id), user_ip)

    async def stream(self, item_id: Any, file_id: Any, audio_index: int | None = None, subtitle_index: int | None = None) -> dict:
        return tb.normalize_stream(await tb.create_stream(int(item_id), int(file_id), audio_index, subtitle_index))

    async def embeds_secret(self, url: str) -> bool:
        return await tb.embeds_key(url)

    async def usenet_cached_status(self, hashes: list[str]) -> dict[str, bool]:
        # GET /usenet/checkcached?hash=a,b&format=list (https://api-docs.torbox.app/operations/get_usenet_cached_availability.md)
        hashes = list(dict.fromkeys(h.lower() for h in hashes))[:100]
        if not hashes:
            return {}
        data = await tb._call("GET", "/usenet/checkcached", params={"hash": ",".join(hashes), "format": "list"})
        present = tb._present(data)
        return {h: h in present for h in hashes}

    async def budget(self) -> dict:
        from .. import limiter

        return {
            "minute": {"used": await limiter.usage(redis, "tb:min", 60_000), "limit": cfg.limit_per_min},
            "hour": {"used": await limiter.usage(redis, "tb:add", 3_600_000), "limit": cfg.limit_adds_per_hour},
        }


_PLANS = {0: "Free", 1: "Essential", 2: "Pro", 3: "Standard"}  # /user/me plan enum per the TorBox docs


def _account(me: dict) -> dict:
    exp = me.get("premium_expires_at")
    plan = me.get("plan")
    return {
        "premium": bool(plan) if plan is not None else None,
        "expires_at": exp,
        "plan": _PLANS.get(plan, str(plan) if plan is not None else None),
        "quota_used": None,
        "raw_plan": plan,
    }
