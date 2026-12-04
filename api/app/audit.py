"""Append-only audit log of security-relevant actions (admin changes, sign-ins, revocations)."""

import logging

from .db import SessionLocal
from .models import AuditEvent

log = logging.getLogger("marquee.audit")


async def record(action: str, target: str = "", actor: str = "admin", ip: str = "", detail: str = "") -> None:
    """Never raises: an audit write failing must not break the action it describes (it is logged instead)."""
    try:
        async with SessionLocal() as s:
            s.add(AuditEvent(action=action[:60], target=target[:120], actor=actor[:40], ip=ip[:64], detail=detail[:2000]))
            await s.commit()
    except Exception:  # noqa: BLE001
        log.exception("audit write failed: %s %s", action, target)
