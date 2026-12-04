"""Signed, expiring, device-bound handles for the relay of non-TorBox provider files (/api/pmedia/{sig}).

Same rules as TorBox's /api/media handles (security.sign_media): opaque (no CDN link inside), valid
MEDIA_LINK_HOURS, carry the invite link and device they were issued to so revoking either stops the stream.
A separate salt keeps the two handle types from being swapped for each other.
"""

from __future__ import annotations

from typing import Any

from itsdangerous import URLSafeTimedSerializer

from ..config import cfg

_ser = URLSafeTimedSerializer(cfg.session_secret, salt="marquee-pmedia")


def sign(provider: str, item_id: Any, file_id: Any, link_id: int, device_id: int | None = None) -> str:
    return _ser.dumps([provider, item_id, file_id, link_id, device_id or 0])


def read(sig: str) -> tuple[str, Any, Any, int, int] | None:
    try:
        p, i, f, link, dev = _ser.loads(sig, max_age=cfg.media_link_hours * 3600)
        return str(p), i, f, int(link), int(dev)
    except Exception:  # noqa: BLE001
        return None
