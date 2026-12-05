"""Post-merge wiring: provider health in the monitor, playback failure/recovery counters."""

import httpx

from app import monitor, rds
from app.main import app
from app.providers import resilience
from tests.test_auth import _db, join, make_link  # noqa: F401  (session DB fixture)


async def test_provider_health_from_breaker(monkeypatch):
    from app.providers import registry

    class P:
        name, label = "torbox", "TorBox"

    async def configured():
        return [P()]

    monkeypatch.setattr(registry, "configured", configured)
    await rds.redis.flushall()
    h = await monitor.provider_health()
    assert h["status"] == "ok" and h["providers"][0]["status"] == "unknown"
    await resilience.record_success("torbox", 120)
    assert (await monitor.provider_health())["providers"][0]["status"] == "ok"
    for _ in range(resilience.FAILS_TO_OPEN):
        await resilience.record_failure("torbox", TimeoutError(), 5000)
    h = await monitor.provider_health()
    assert h["status"] == "down" and h["providers"][0]["status"] == "down"
    assert "key" not in str(h).lower()


async def test_recovered_counter_requires_session_and_counts():
    _, tok = await make_link()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
        assert (await c.post("/api/playback/recovered", json={"action": "refresh_url"})).status_code == 401
        await join(c, tok)
        r = await c.post("/api/playback/recovered", json={"action": "refresh_url"})
        assert r.status_code == 200
    from app import metrics

    c = await metrics.counters()
    assert c["playback.recovered"]["total"] == 1 and c["playback.recovered.refresh_url"]["last_24h"] == 1
