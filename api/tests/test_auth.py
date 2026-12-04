"""Viewer sessions, devices, URL tokens, media handles and source authorisation (Phase 1 hardening)."""

import asyncio
import time

import httpx
import pytest
from sqlalchemy import select, update

from app import devices, rds, resolver, security
from app.config import cfg
from app.db import SessionLocal, init_db
from app.main import app
from app.models import AuditEvent, Device, Link
from app.security import encrypt, hash_token, new_token


@pytest.fixture(scope="session", autouse=True)
async def _db():
    await init_db()


@pytest.fixture(autouse=True)
async def _flush():
    await rds.redis.flushall()


def client() -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


async def make_link(label: str = "Friend") -> tuple[int, str]:
    token = new_token()
    async with SessionLocal() as s:
        link = Link(label=label, token_hash=hash_token(token), token_enc=encrypt(token))
        s.add(link)
        await s.commit()
        return link.id, token


async def join(c: httpx.AsyncClient, token: str) -> httpx.Response:
    return await c.post("/api/join", json={"token": token})


async def test_unauthenticated_rejected():
    async with client() as c:
        r = await c.get("/api/me")
    assert r.status_code == 401 and r.json()["detail"]["code"] == "NO_LINK"


async def test_invalid_and_revoked_invite():
    lid, tok = await make_link()
    async with client() as c:
        assert (await join(c, "x" * 40)).status_code == 403
        async with SessionLocal() as s:
            await s.execute(update(Link).where(Link.id == lid).values(revoked_at=security.time and __import__("datetime").datetime.now(__import__("datetime").timezone.utc)))
            await s.commit()
        assert (await join(c, tok)).status_code == 403


async def test_join_binds_session_to_device_and_me_works():
    lid, tok = await make_link()
    async with client() as c:
        r = await join(c, tok)
        assert r.status_code == 200
        sess = security.read_session_full(r.json()["session"])
        assert sess and sess.link_id == lid and sess.device_id
        me = await c.get("/api/me")
        assert me.status_code == 200 and me.json()["label"] == "Friend"


async def test_device_limit_is_atomic_under_concurrency(monkeypatch):
    monkeypatch.setattr(cfg, "max_devices", 2)
    _, tok = await make_link()

    async def one():
        async with client() as c:  # separate cookie jars = separate devices
            return (await join(c, tok)).status_code

    codes = await asyncio.gather(*(one() for _ in range(6)))
    assert codes.count(200) == 2 and codes.count(403) == 4


async def test_header_session_works_without_cookie():
    _, tok = await make_link()
    async with client() as c:
        s = (await join(c, tok)).json()["session"]
    async with client() as c2:
        assert (await c2.get("/api/me", headers={"X-MQ-Session": s})).status_code == 200


async def test_session_renewal_and_grace(monkeypatch):
    lid, tok = await make_link()
    async with client() as c:
        old = (await join(c, tok)).json()["session"]
    monkeypatch.setattr(cfg, "session_renew_days", 1)
    real_read = security.read_session_full

    def aged(token):  # pretend the token was issued 2 days ago
        s = real_read(token)
        if s and token == old:
            s.issued_at -= 2 * 86400
        return s

    monkeypatch.setattr("app.deps.read_session_full", aged)
    async with client() as c:
        r = await c.get("/api/me", headers={"X-MQ-Session": old})
        assert r.status_code == 200
        new = r.headers.get("X-MQ-Session-Renewed")
        assert new and new != old
        assert "mq=" in r.headers.get("set-cookie", "")
    async with client() as c:
        assert (await c.get("/api/me", headers={"X-MQ-Session": new})).status_code == 200
        # The old token still works during the grace period (requests already in flight)...
        assert (await c.get("/api/me", headers={"X-MQ-Session": old})).status_code == 200
    # ...and is refused afterwards, not registered as a new device.
    async with SessionLocal() as s:
        await s.execute(update(Device).where(Device.prev_session_hash == hash_token(old)).values(
            rotated_at=__import__("datetime").datetime(2000, 1, 1, tzinfo=__import__("datetime").timezone.utc)))
        await s.commit()
    await rds.redis.flushall()
    async with client() as c:
        r = await c.get("/api/me", headers={"X-MQ-Session": old})
        assert r.status_code == 401 and r.json()["detail"]["code"] == "SESSION_REPLACED"
    async with SessionLocal() as s:
        n = len((await s.execute(select(Device).where(Device.link_id == lid))).scalars().all())
    assert n == 1


async def test_legacy_session_still_accepted_and_registered():
    lid, _ = await make_link()
    legacy = security._ser.dumps({"l": lid, "n": "abcdef"})  # pre-renewal format: no device id
    async with client() as c:
        assert (await c.get("/api/me", headers={"X-MQ-Session": legacy})).status_code == 200
    async with SessionLocal() as s:
        dev = (await s.execute(select(Device).where(Device.session_hash == hash_token(legacy)))).scalar_one()
    assert dev.link_id == lid


async def test_idle_session_expires(monkeypatch):
    _, tok = await make_link()
    async with client() as c:
        s = (await join(c, tok)).json()["session"]
    async with SessionLocal() as db:
        await db.execute(update(Device).where(Device.session_hash == hash_token(s)).values(
            last_seen_at=__import__("datetime").datetime(2000, 1, 1, tzinfo=__import__("datetime").timezone.utc)))
        await db.commit()
    await rds.redis.flushall()
    async with client() as c:
        r = await c.get("/api/me", headers={"X-MQ-Session": s})
    assert r.status_code == 401 and r.json()["detail"]["code"] == "SESSION_EXPIRED"


async def test_bound_session_of_deleted_device_is_not_reregistered():
    _, tok = await make_link()
    async with client() as c:
        s = (await join(c, tok)).json()["session"]
    async with SessionLocal() as db:
        dev = (await db.execute(select(Device).where(Device.session_hash == hash_token(s)))).scalar_one()
        await db.delete(dev)
        await db.commit()
    await rds.redis.flushall()
    async with client() as c:
        r = await c.get("/api/me", headers={"X-MQ-Session": s})
    assert r.status_code == 401 and r.json()["detail"]["code"] == "DEVICE_REMOVED"


async def test_url_token_scoped_to_listed_routes():
    _, tok = await make_link()
    async with client() as c:
        s = (await join(c, tok)).json()["session"]
        t = (await c.get("/api/url-token")).json()["token"]
    async with client() as c:
        # Not accepted for general API calls...
        assert (await c.get("/api/me", params={"mq_t": t})).status_code == 401
        assert (await c.get("/api/history", params={"mq_t": t})).status_code == 401
        # ...only on the routes that need it (subtitle VTT here; the upstream fetch itself fails, which is fine).
        r = await c.get("/api/subs/vtt", params={"mq_t": t, "u": "https://evil.example/x.srt"})
        assert r.status_code != 401


async def test_removing_device_stops_media_handles_and_url_tokens():
    lid, tok = await make_link()
    async with client() as c:
        s = (await join(c, tok)).json()["session"]
        t = (await c.get("/api/url-token")).json()["token"]
    did = security.read_session_full(s).device_id
    sig = security.sign_media(1, 2, lid, did)
    assert security.read_media(sig) == (1, 2, lid, did)
    assert await devices.device_ok(did)
    async with SessionLocal() as db:
        await db.execute(update(Device).where(Device.id == did).values(revoked_at=__import__("datetime").datetime.now(__import__("datetime").timezone.utc)))
        await db.commit()
    await rds.redis.flushall()
    async with client() as c:
        assert (await c.get(f"/api/media/{sig}")).status_code == 401
        assert (await c.get("/api/subs/vtt", params={"mq_t": t, "u": "https://x.strem.io/a"})).status_code == 401
        assert (await c.get("/api/me", headers={"X-MQ-Session": s})).status_code == 401


def test_legacy_media_handle_still_reads():
    legacy = security._media.dumps([5, 6, 7])
    assert security.read_media(legacy) == (5, 6, 7, 0)


async def test_admin_rotate_can_sign_out_devices(monkeypatch):
    monkeypatch.setattr(cfg, "admin_token", "adm-token-123456")
    lid, tok = await make_link()
    async with client() as c:
        s = (await join(c, tok)).json()["session"]
    async with client() as c:
        hdr = {"X-Admin-Token": "adm-token-123456"}
        r = await c.post(f"/api/admin/links/{lid}/rotate", json={"sign_out_devices": True}, headers=hdr)
        assert r.status_code == 200
        assert (await join(c, tok)).status_code == 403  # old URL dead
        assert (await c.get("/api/me", headers={"X-MQ-Session": s})).status_code == 401
        log = (await c.get("/api/admin/audit", headers=hdr)).json()
        assert any(e["action"] == "link_rotated" for e in log)


async def test_admin_requires_auth(monkeypatch):
    monkeypatch.setattr(cfg, "admin_token", "adm-token-123456")
    async with client() as c:
        assert (await c.get("/api/admin/links")).status_code == 401
        assert (await c.get("/api/admin/links", headers={"X-Admin-Token": "wrong-token-xx"})).status_code == 401
    async with SessionLocal() as s:
        assert (await s.execute(select(AuditEvent).where(AuditEvent.action == "admin_auth_failed"))).first()


async def test_play_refuses_unlisted_hash(monkeypatch):
    lid, tok = await make_link()

    async def meta(mt, tid):
        return {"type": mt, "id": tid, "imdb_id": "tt0000001", "title": "Film", "year": 2020}

    async def no_lib(*a, **k):
        return []

    monkeypatch.setattr("app.tmdb.meta", meta)
    monkeypatch.setattr("app.library.match", no_lib)
    m = await meta("movie", 1)
    assert not await resolver.was_offered(m, None, None, "a" * 40, wait=0.1)
    await resolver.remember_offered(m, None, None, ["A" * 40])
    assert await resolver.was_offered(m, None, None, "a" * 40, wait=0.1)
    # A different title's list doesn't authorise it.
    assert not await resolver.was_offered({**m, "imdb_id": "tt0000002"}, None, None, "a" * 40, wait=0.1)

    monkeypatch.setattr(resolver, "was_offered", lambda *a, **k: asyncio.sleep(0, result=False))
    async with client() as c:
        await join(c, tok)
        r = await c.post("/api/play", json={"media_type": "movie", "tmdb_id": 1, "hash": "b" * 40})
    assert r.status_code == 403 and r.json()["detail"]["code"] == "SOURCE_UNKNOWN"


def test_log_redaction():
    from app.logsafe import redact

    s = redact("GET https://api.example/x?api_key=SECRET123&token=abc.def&q=1 Bearer abcdefghijklmnop")
    assert "SECRET123" not in s and "abc.def" not in s and "abcdefghijklmnop" not in s and "q=1" in s
