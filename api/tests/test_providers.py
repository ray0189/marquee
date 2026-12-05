"""Phase 2: provider interface, TorBox adapter, registry strategies, circuit breaker, single-flight, admin API."""

import asyncio
import json

import httpx
import pytest

from app import library, playback, rds, settings_store as store, torbox
from app.config import cfg
from app.db import init_db
from app.main import app
from app.providers import registry, resilience
from app.providers.base import Provider
from app.providers.errors import (ProviderAuthError, ProviderError, ProviderNotCached, ProviderUnavailable)

from tests.mockhttp import j, mock_http

HASH = "a" * 40


@pytest.fixture(scope="module", autouse=True)
async def _db():
    await init_db()


@pytest.fixture(autouse=True)
async def _clean(monkeypatch):
    await rds.redis.flushall()
    for k in ("torbox_key", "providers", "provider_key:fake1", "provider_key:fake2"):
        await store.remove(k)
    monkeypatch.setattr(cfg, "torbox_api_key", "")
    yield
    for n in ("fake1", "fake2"):
        registry._instances.pop(n, None)


def tb_handler(state: dict):
    """A small TorBox: one cached hash, add -> mylist with two files, requestdl -> CDN link."""

    def h(req: httpx.Request) -> httpx.Response:
        p = req.url.path
        state.setdefault("paths", []).append(p)
        if p.endswith("/torrents/checkcached"):
            body = json.loads(req.content)
            return j({"success": True, "data": [x for x in body["hashes"] if x in state.get("cached", [])]})
        if p.endswith("/torrents/createtorrent"):
            return j({"success": True, "data": {"torrent_id": 7, "hash": HASH}})
        if p.endswith("/torrents/mylist"):
            return j({"success": True, "data": {"id": 7, "hash": HASH, "name": "Film.2020.1080p.WEB-DL.x264", "size": 2_000_000_000,
                                                "files": [{"id": 0, "name": "Film.2020.1080p.WEB-DL.x264/Film.2020.1080p.WEB-DL.x264.mp4", "size": 1_900_000_000},
                                                          {"id": 1, "name": "Film.2020.1080p.WEB-DL.x264/sample.mp4", "size": 10_000_000}]}})
        if p.endswith("/torrents/requestdl"):
            return j({"success": True, "data": "https://cdn.example.com/dl/abc/film.mp4"})
        if p.endswith("/user/me"):
            if req.headers.get("authorization") == "Bearer bad-key-123":
                return j({"success": False, "error": "BAD_TOKEN", "detail": "invalid"}, 401)
            return j({"success": True, "data": {"plan": 2, "email": "x@example.com", "premium_expires_at": "2030-01-01"}})
        return j({"success": False, "error": "NOPE", "detail": p}, 404)

    return h


# --- errors ---------------------------------------------------------------------------------------------------------


def test_torbox_errors_are_provider_errors():
    assert isinstance(torbox.TorBoxError("X"), ProviderError)
    assert torbox.TorBoxAuthError("X").kind == "auth" and isinstance(torbox.TorBoxAuthError("X"), ProviderAuthError)
    assert torbox.TorBoxRateLimited("X").kind == "rate_limited"
    assert torbox.TorBoxError("X", status=503).kind == "unavailable"
    assert torbox.TorBoxError("X", status=404).kind == "not_found"
    assert torbox.TorBoxError("X").provider == "torbox"


# --- TorBox adapter: existing configuration keeps working ------------------------------------------------------------


async def test_existing_env_and_settings_key_are_used(monkeypatch):
    assert [p.name for p in await registry.configured()] == []
    monkeypatch.setattr(cfg, "torbox_api_key", "env-key-12345678")
    assert [p.name for p in await registry.ordered()] == ["torbox"]
    assert await registry.get("torbox").key() == "env-key-12345678"
    await store.put("torbox_key", "admin-key-87654321", secret=True)
    assert await registry.get("torbox").key() == "admin-key-87654321"


async def test_torbox_play_flow_unchanged(monkeypatch):
    await store.put("torbox_key", "tb-key-12345678", secret=True)
    state = {"cached": [HASH]}
    with mock_http(tb_handler(state)):
        res = await playback.play(HASH, None, None, "direct", "203.0.113.5", link_id=1, device_id=2)
    assert res["url"] == "https://cdn.example.com/dl/abc/film.mp4"
    assert res["proxy"].startswith("/api/media/") and res["file"]["name"].endswith(".mp4") and res["mode"] == "direct"
    assert "provider" not in res  # TorBox responses keep their exact shape
    # Same endpoints in the same order as before the provider layer.
    tb_paths = [p.rsplit("/api", 1)[-1] for p in state["paths"]]
    assert tb_paths == ["/torrents/checkcached", "/torrents/createtorrent", "/torrents/mylist", "/torrents/requestdl", "/torrents/requestdl"]
    assert await library.item_by_hash(HASH)  # added to the library index as before
    assert await rds.redis.get(f"dlraw:7:0") and await rds.redis.get(f"cached:{HASH}") == "1"


async def test_torbox_not_cached_message_unchanged():
    await store.put("torbox_key", "tb-key-12345678", secret=True)
    with mock_http(tb_handler({"cached": []})):
        with pytest.raises(Exception) as ei:
            await playback.play(HASH, None, None, "direct", "1.1.1.1")
    assert ei.value.status_code == 409
    assert ei.value.detail == {"code": "NOT_CACHED", "message": "This source isn't cached on TorBox. Pick another one."}


async def test_key_embedding_link_is_proxied():
    await store.put("torbox_key", "tb-key-12345678", secret=True)
    st = {"cached": [HASH]}
    base = tb_handler(st)

    def h(req):
        if req.url.path.endswith("/torrents/requestdl"):
            return j({"success": True, "data": "https://cdn.example.com/dl?token=tb-key-12345678"})
        return base(req)

    with mock_http(h):
        res = await playback.play(HASH, None, None, "direct", "1.1.1.1", link_id=1, device_id=2)
    assert res.get("proxied") and "tb-key" not in json.dumps(res)


# --- registry strategies ---------------------------------------------------------------------------------------------


class Fake(Provider):
    capabilities = {"cache_check": "supported"}

    def __init__(self, name, have=(), fail=False):
        self.name, self.label, self.have, self.fail, self.calls = name, name.title(), set(have), fail, 0

    async def key(self):
        return "k" * 10

    async def cached_status(self, hashes):
        self.calls += 1
        if self.fail:
            raise ProviderUnavailable("DOWN", "down", provider=self.name)
        return {h: h in self.have for h in hashes}

    async def account(self):
        return {"premium": True}


def install(*fakes):
    registry._build()
    for f in fakes:
        registry._instances[f.name] = f


async def test_strategies():
    install(Fake("fake1"), Fake("fake2"))
    base = ["fake1", "fake2"]
    await registry.save_config(registry.ProvidersConfig(strategy="priority", priority=["fake2", "fake1"]))
    assert [p.name for p in await registry.ordered()] == ["fake2", "fake1"]
    await registry.save_config(registry.ProvidersConfig(strategy="preferred", priority=base, preferred="fake2"))
    assert [p.name for p in await registry.ordered()] == ["fake2", "fake1"]
    await registry.save_config(registry.ProvidersConfig(strategy="manual", priority=base, manual="fake2"))
    assert [p.name for p in await registry.ordered()] == ["fake2"]
    await registry.save_config(registry.ProvidersConfig(strategy="auto", priority=base))
    assert [p.name for p in await registry.ordered()] == ["fake1", "fake2"]
    for _ in range(resilience.FAILS_TO_OPEN):  # fake1 becomes unhealthy: auto puts the healthy one first
        await resilience.record_failure("fake1", ProviderUnavailable("DOWN"), 10)
    assert [p.name for p in await registry.ordered()] == ["fake2", "fake1"]
    await registry.save_config(registry.ProvidersConfig(strategy="priority", priority=base, enabled={"fake1": False}))
    assert [p.name for p in await registry.ordered()] == ["fake2"]


async def test_unhealthy_provider_does_not_block_cache_check():
    from app import resolver

    good, bad = Fake("fake1", have=[HASH]), Fake("fake2", fail=True)
    install(good, bad)
    await registry.save_config(registry.ProvidersConfig(strategy="priority", priority=["fake2", "fake1"]))
    st, where, maybe = await resolver._cache_across_providers([HASH, "b" * 40])
    assert st[HASH] is True and where[HASH] == ["fake1"] and maybe == []


# --- circuit breaker, single flight, timeout ----------------------------------------------------------------------


async def test_circuit_breaker_opens_and_closes():
    async def boom():
        raise ProviderUnavailable("DOWN", "down", provider="x")

    for _ in range(resilience.FAILS_TO_OPEN):
        with pytest.raises(ProviderUnavailable):
            await resilience.guarded("x", "op", boom, timeout=1)
    st = await resilience.breaker_state("x")
    assert st["open"] and st["fails"] == resilience.FAILS_TO_OPEN
    with pytest.raises(ProviderUnavailable) as ei:
        await resilience.guarded("x", "op", boom, timeout=1)
    assert ei.value.code == "CIRCUIT_OPEN"
    # Not skipped when it is the only option; a success closes the breaker.
    assert await resilience.guarded("x", "op", lambda: asyncio.sleep(0, result=5), timeout=1, skip_if_open=False) == 5
    assert not (await resilience.breaker_state("x"))["open"]


async def test_answers_do_not_trip_the_breaker():
    async def nc():
        raise ProviderNotCached("NC")

    for _ in range(5):
        with pytest.raises(ProviderNotCached):
            await resilience.guarded("y", "op", nc, timeout=1)
    assert not (await resilience.breaker_state("y"))["open"]


async def test_timeout_is_hard_and_retry_backs_off():
    n = 0

    async def slow():
        nonlocal n
        n += 1
        await asyncio.sleep(5)

    with pytest.raises(ProviderUnavailable) as ei:
        await resilience.guarded("z", "op", slow, timeout=0.05, retries=1)
    assert ei.value.code == "TIMEOUT" and n == 2


async def test_single_flight_dedups():
    n = 0

    async def work():
        nonlocal n
        n += 1
        await asyncio.sleep(0.05)
        return n

    res = await asyncio.gather(*(resilience.guarded("w", "op", work, timeout=1, flight_key="same") for _ in range(5)))
    assert n == 1 and res == [1] * 5


# --- admin API -----------------------------------------------------------------------------------------------------


def admin_client():
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", headers={"X-Admin-Token": "adm-token-123456"})


async def test_admin_providers_never_return_keys(monkeypatch):
    monkeypatch.setattr(cfg, "admin_token", "adm-token-123456")
    with mock_http(tb_handler({})):
        async with admin_client() as c:
            r = await c.put("/api/admin/providers/torbox/credentials", json={"key": "bad-key-123"})
            assert r.status_code == 422 and await store.get("torbox_key") is None  # verified before saving
            r = await c.put("/api/admin/providers/torbox/credentials", json={"key": "good-key-5678"})
            assert r.status_code == 200 and r.json()["last4"] == "5678"
            assert await store.torbox_key() == "good-key-5678"  # same storage as /settings/torbox
            r = await c.get("/api/admin/providers")
            assert r.status_code == 200 and "good-key-5678" not in r.text
            tb = next(p for p in r.json()["providers"] if p["name"] == "torbox")
            assert tb["configured"] and tb["capabilities"]["cache_check"] == "supported" and tb["source"] == "admin"
            r = await c.put("/api/admin/providers/config", json={"strategy": "manual", "priority": ["torbox"]})
            assert r.status_code == 422
            r = await c.put("/api/admin/providers/config", json={"strategy": "auto", "priority": ["torbox", "nope"]})
            assert r.status_code == 422
            r = await c.post("/api/admin/providers/torbox/verify")
            assert r.json()["ok"] is True and r.json()["account"]["plan"] == "Pro"
            r = await c.delete("/api/admin/providers/torbox/credentials")
            assert r.status_code == 200 and not r.json()["configured"]
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as anon:
            assert (await anon.get("/api/admin/providers")).status_code in (401, 403)
