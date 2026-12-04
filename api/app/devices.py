"""Per-link devices. A device is one signed-in browser, identified by a hash of its session token.

Sessions issued since session renewal existed carry their device id ("d"), and are renewed (reissued with a
fresh timestamp) while in use, so an idle or copied-away session expires instead of living 400 days.
Sessions from older versions carry no device id; they keep working and are registered lazily, as before, then
upgraded to a bound session at their first renewal.
"""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, Request
from sqlalchemy import func, select, update

from .config import cfg
from .db import SessionLocal
from .models import Device, Link
from .rds import redis
from .security import Session, client_ip, hash_token, sign_session

FULL = "This link is already in use on {n} devices. Ask the owner to free one up."
RENEW_GRACE = 120  # seconds the previous token keeps working after a renewal (requests already in flight)


def full_error() -> HTTPException:
    return HTTPException(403, {"code": "DEVICE_LIMIT", "message": FULL.format(n=cfg.max_devices)})


def _removed() -> HTTPException:
    return HTTPException(401, {"code": "DEVICE_REMOVED", "message": "This device was signed out. Open your invite link again."})


def _expired() -> HTTPException:
    return HTTPException(401, {"code": "SESSION_EXPIRED", "message": "You haven't been here for a while. Open your invite link again."})


def _aware(dt: datetime | None) -> datetime | None:
    if dt is not None and dt.tzinfo is None:  # sqlite drops tzinfo
        return dt.replace(tzinfo=timezone.utc)
    return dt


@dataclass
class Checked:
    device_id: int
    renewed: str | None = None  # a fresh session token to hand back to the browser


async def active_count(s, link_id: int) -> int:
    q = select(func.count()).select_from(Device).where(Device.link_id == link_id, Device.revoked_at.is_(None))
    return (await s.execute(q)).scalar_one()


async def _lock_link(s, link_id: int) -> None:
    """Database half of the registration lock: a row lock on the link held until commit (PostgreSQL)."""
    await s.execute(select(Link.id).where(Link.id == link_id).with_for_update())


def _reg_lock(link_id: int):
    """Serialise device registration per link across API workers, so concurrent sign-ins can't both take the
    last free slot. Redis lock (all workers) plus the row lock above (belt and braces on PostgreSQL)."""
    return redis.lock(f"lock:devreg:{link_id}", timeout=10, blocking_timeout=10)


def _new_device(link_id: int, session_hash: str, request: Request) -> Device:
    return Device(link_id=link_id, session_hash=session_hash, ip=client_ip(request),
                  user_agent=request.headers.get("user-agent", "")[:300], last_seen_at=datetime.now(timezone.utc))


async def register_new(s, link_id: int, request: Request) -> tuple[str, Device]:
    """Atomically take a free device slot and issue a session bound to it. Commits."""
    async with _reg_lock(link_id):
        return await _register_new(s, link_id, request)


async def _register_new(s, link_id: int, request: Request) -> tuple[str, Device]:
    await _lock_link(s, link_id)
    if await active_count(s, link_id) >= cfg.max_devices:
        await s.rollback()
        raise full_error()
    dev = _new_device(link_id, "pending:" + hash_token(str(datetime.now().timestamp()) + str(id(request)))[:56], request)
    s.add(dev)
    await s.flush()
    token = sign_session(link_id, dev.id)
    dev.session_hash = hash_token(token)
    await s.commit()
    await redis.setex(f"dev:{dev.session_hash}", 300, f"ok:{dev.id}")
    return token, dev


async def register(s, link_id: int, session: str, request: Request) -> None:
    """Kept for callers of the old API (CLI/tests): registers an existing token without a limit check."""
    s.add(_new_device(link_id, hash_token(session), request))


def _cached_id(v) -> int | None:
    if isinstance(v, bytes):
        v = v.decode()
    if isinstance(v, str) and v.startswith("ok:"):
        return int(v[3:])
    return None


async def check(sess: Session, session: str, request: Request) -> Checked:
    """Allow a known device (renewing its session when due), refuse a removed or expired one, and register an
    unknown legacy session if there's room."""
    h = hash_token(session)
    key = f"dev:{h}"
    due = sess.age > cfg.session_renew_days * 86400
    cached = await redis.get(key)
    if cached in (b"0", "0"):
        raise _removed()
    if (cid := _cached_id(cached)) is not None and not due:
        return Checked(cid)

    now = datetime.now(timezone.utc)
    async with SessionLocal() as s:
        dev = (await s.execute(select(Device).where(Device.session_hash == h))).scalar_one_or_none()
        if dev is None:
            prev = (await s.execute(select(Device).where(Device.prev_session_hash == h))).scalar_one_or_none()
            if prev is not None:
                rotated = _aware(prev.rotated_at)
                if prev.revoked_at is None and rotated and (now - rotated).total_seconds() <= RENEW_GRACE:
                    return Checked(prev.id)
                raise HTTPException(401, {"code": "SESSION_REPLACED", "message": "This sign-in was renewed elsewhere. Open your invite link again."})
            if sess.device_id is not None:
                # A bound session whose device row no longer holds it: the device was removed or replaced.
                raise _removed()
            # Legacy session from before devices were tracked: register it if there's room (atomically).
            async with _reg_lock(sess.link_id):
                await _lock_link(s, sess.link_id)
                if await active_count(s, sess.link_id) >= cfg.max_devices:
                    raise full_error()
                dev = _new_device(sess.link_id, h, request)
                s.add(dev)
                await s.commit()
        elif dev.revoked_at is not None:
            await redis.setex(key, 300, "0")
            raise _removed()
        else:
            seen = _aware(dev.last_seen_at) or _aware(dev.created_at)
            if seen and now - seen > timedelta(days=cfg.session_idle_days):
                dev.revoked_at = now
                await s.commit()
                await redis.setex(key, 300, "0")
                raise _expired()
            dev.last_seen_at, dev.ip = now, client_ip(request)
        renewed = None
        if due:
            token = sign_session(sess.link_id, dev.id)
            nh = hash_token(token)
            # Conditional: if two requests renew at once, only one wins; the other carries on with the old token
            # (accepted for RENEW_GRACE seconds).
            res = await s.execute(update(Device).where(Device.id == dev.id, Device.session_hash == h)
                                  .values(prev_session_hash=h, session_hash=nh, rotated_at=now,
                                          last_seen_at=now, ip=client_ip(request)))
            if res.rowcount == 1:
                renewed = token
        dev_id = dev.id
        await s.commit()
    if renewed:
        await redis.setex(key, RENEW_GRACE, f"ok:{dev_id}")
        await redis.setex(f"dev:{hash_token(renewed)}", 300, f"ok:{dev_id}")
    else:
        await redis.setex(key, 300, f"ok:{dev_id}")
    return Checked(dev_id, renewed)


async def device_ok(device_id: int) -> bool:
    """For handles bound to a device (media links): is that device still signed in?"""
    if not device_id:
        return True  # handle issued before handles were device-bound (expires on its own within hours)
    key = f"devok:{device_id}"
    v = await redis.get(key)
    if v is not None:
        return v in ("1", b"1")
    async with SessionLocal() as s:
        dev = await s.get(Device, device_id)
    ok = bool(dev and dev.revoked_at is None)
    await redis.setex(key, 60, "1" if ok else "0")
    return ok


async def forget(session_hash: str, prev_hash: str | None = None, device_id: int | None = None) -> None:
    keys = [f"dev:{session_hash}"] + ([f"dev:{prev_hash}"] if prev_hash else []) + ([f"devok:{device_id}"] if device_id else [])
    await redis.delete(*keys)


async def revoke_all(link_id: int) -> int:
    """Sign every device of a link out. Returns how many were signed out."""
    now = datetime.now(timezone.utc)
    async with SessionLocal() as s:
        devs = (await s.execute(select(Device).where(Device.link_id == link_id, Device.revoked_at.is_(None)))).scalars().all()
        for d in devs:
            d.revoked_at = now
        await s.commit()
    for d in devs:
        await forget(d.session_hash, d.prev_session_hash, d.id)
    return len(devs)
