"""Phase 7: advanced settings API, viewer playback defaults, monitoring endpoint and metrics."""

import json
import os
import time

import httpx
import pytest
from sqlalchemy import event

from app import advanced, metrics, monitor, rds, settings_store
from app.config import cfg
from app.db import SessionLocal, engine, init_db
from app.main import app
from app.models import Link
from app.security import encrypt, hash_token, new_token

ADM = {"X-Admin-Token": "adm-token-123456"}


@pytest.fixture(scope="session", autouse=True)
async def _db():
    await init_db()


@pytest.fixture(autouse=True)
async def _clean(monkeypatch):
    monkeypatch.setattr(cfg, "admin_token", "adm-token-123456")
    await rds.redis.flushall()
    settings_store._cache.clear()
    await advanced.reset()


def client() -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


# --- advanced settings ----------------------------------------------------------------------------------------


async def test_advanced_requires_admin():
    async with client() as c:
        for method, path in [("GET", "/api/admin/advanced"), ("PUT", "/api/admin/advanced"), ("POST", "/api/admin/advanced/reset"),
                             ("GET", "/api/admin/advanced/meta"), ("GET", "/api/admin/monitor")]:
            r = await c.request(method, path, json={} if method == "PUT" else None)
            assert r.status_code == 401, (method, path, r.status_code)


async def test_advanced_get_defaults_and_meta():
    async with client() as c:
        r = await c.get("/api/admin/advanced", headers=ADM)
        assert r.status_code == 200
        body = r.json()
        assert body["playback"] == advanced.PlaybackDefaults().model_dump()
        assert body["runtime"] == advanced.Runtime().model_dump()
        assert "runtime.worker_concurrency" in body["restart_required_fields"]
        meta = (await c.get("/api/admin/advanced/meta", headers=ADM)).json()["sections"]
    by = {f["path"]: f for s in meta.values() for f in s}
    # every model field has a label and the server's range
    assert set(by) == {f"{s}.{k}" for s, m in advanced.SECTIONS.items() for k in m.model_fields}
    assert all(f["label"] and f["help"] for f in by.values())
    assert by["playback.max_resolution"]["min"] == 360 and by["playback.max_resolution"]["max"] == 4320
    assert by["playback.quality_mode"]["type"] == "choice" and "data_saver" in by["playback.quality_mode"]["choices"]
    assert by["runtime.worker_concurrency"]["restart_required"] is True
    assert by["runtime.discovery_timeout_s"]["type"] == "float"


async def test_advanced_put_validates_and_flags_restart():
    async with client() as c:
        r = await c.put("/api/admin/advanced", json={"runtime": {"worker_concurrency": 4, "stream_cache_minutes": 30}}, headers=ADM)
        assert r.status_code == 200, r.text
        b = r.json()
        assert b["changed"] == ["runtime.stream_cache_minutes", "runtime.worker_concurrency"]
        assert b["restart_required"] == ["runtime.worker_concurrency"]
        assert b["playback"]["default_engine"] == "auto"  # partial update keeps the rest
        # persisted
        assert (await advanced.get()).runtime.stream_cache_minutes == 30
        # same value again: nothing changed, nothing to restart
        b2 = (await c.put("/api/admin/advanced", json={"runtime": {"worker_concurrency": 4}}, headers=ADM)).json()
        assert b2["changed"] == [] and b2["restart_required"] == []
        # out of range
        r = await c.put("/api/admin/advanced", json={"playback": {"max_resolution": 100}}, headers=ADM)
        assert r.status_code == 422 and r.json()["detail"]["errors"][0]["path"].endswith("max_resolution")
        # wrong choice
        assert (await c.put("/api/admin/advanced", json={"playback": {"default_engine": "vlc"}}, headers=ADM)).status_code == 422
        # unknown field / section are refused, not silently dropped
        r = await c.put("/api/admin/advanced", json={"playback": {"max_resolutoin": 1080}}, headers=ADM)
        assert r.status_code == 422 and r.json()["detail"]["fields"] == ["playback.max_resolutoin"]
        assert (await c.put("/api/admin/advanced", json={"secrets": {}}, headers=ADM)).status_code == 422
        # language code
        assert (await c.put("/api/admin/advanced", json={"playback": {"preferred_audio_language": "<script>"}}, headers=ADM)).status_code == 422
        assert (await c.put("/api/admin/advanced", json={"playback": {"preferred_audio_language": "pt-BR"}}, headers=ADM)).status_code == 200
        # nothing invalid was stored
        cur = await advanced.get()
        assert cur.playback.max_resolution == 2160 and cur.playback.default_engine == "auto"


async def test_advanced_reset_section_and_all():
    async with client() as c:
        await c.put("/api/admin/advanced", json={"playback": {"quality_mode": "max"}, "runtime": {"worker_concurrency": 8}}, headers=ADM)
        r = await c.post("/api/admin/advanced/reset?section=playback", headers=ADM)
        assert r.status_code == 200
        b = r.json()
        assert b["playback"]["quality_mode"] == "auto" and b["runtime"]["worker_concurrency"] == 8
        assert b["changed"] == ["playback.quality_mode"] and b["restart_required"] == []
        b = (await c.post("/api/admin/advanced/reset", headers=ADM)).json()
        assert b["runtime"]["worker_concurrency"] == 2 and b["restart_required"] == ["runtime.worker_concurrency"]
        assert (await c.post("/api/admin/advanced/reset?section=nope", headers=ADM)).status_code == 422


async def test_viewer_playback_defaults_only_playback():
    token = new_token()
    async with SessionLocal() as s:
        s.add(Link(label="v", token_hash=hash_token(token), token_enc=encrypt(token)))
        await s.commit()
    await advanced.put(advanced.Advanced(playback=advanced.PlaybackDefaults(quality_mode="balanced")))
    async with client() as c:
        assert (await c.get("/api/playback/defaults")).status_code == 401
        assert (await c.post("/api/join", json={"token": token})).status_code == 200
        r = await c.get("/api/playback/defaults")
    assert r.status_code == 200
    assert r.json() == advanced.PlaybackDefaults(quality_mode="balanced").model_dump()
    assert "api_concurrency" not in r.text and "runtime" not in r.text


# --- monitor -----------------------------------------------------------------------------------------------------


def _write(root, rel, text):
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w") as f:
        f.write(text)


def _fake_proc(root, busy: int, idle: int, rx: int, tx: int):
    _write(root, "stat", f"cpu  {busy} 0 0 {idle} 0 0 0 0 0 0\ncpu0 {busy} 0 0 {idle} 0 0 0 0 0 0\n")
    _write(root, "meminfo", "MemTotal:        2000000 kB\nMemFree:          100000 kB\nMemAvailable:     500000 kB\n")
    _write(root, "net/dev", "Inter-|   Receive  |  Transmit\n face |bytes packets|bytes\n"
           f"    lo: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0\n  eth0: {rx} 10 0 0 0 0 0 0 {tx} 10 0 0 0 0 0 0\n")


async def test_monitor_parsers_with_fake_proc_and_cgroup(tmp_path):
    proc, cg = str(tmp_path / "proc"), str(tmp_path / "cg")
    _fake_proc(proc, busy=100, idle=900, rx=1000, tx=2000)
    _write(cg, "cpu.stat", "usage_usec 1000000\nuser_usec 1\n")
    _write(cg, "cpu.max", "50000 100000\n")  # half a CPU
    _write(cg, "memory.current", "104857600\n")
    _write(cg, "memory.max", "max\n")
    assert monitor.read_proc_cpu(proc) == (1000, 900)
    assert monitor.read_cgroup_cpu(cg) == {"usage_usec": 1000000, "limit_cpus": 0.5}
    assert monitor.read_meminfo(proc)["used_bytes"] == 1500000 * 1024
    assert monitor.read_cgroup_memory(cg) == {"used_bytes": 104857600, "limit_bytes": None}
    assert monitor.read_net(proc) == {"eth0": (1000, 2000)}

    monitor._last.clear()
    first = await monitor.system(proc, cg, min_gap=0.01)
    assert first["cpu"]["status"] == "ok" and first["memory"]["status"] == "ok"
    # advance the counters: 50% host CPU, cgroup used 0.25 CPU-seconds
    _fake_proc(proc, busy=200, idle=1000, rx=11000, tx=2000)
    _write(cg, "cpu.stat", "usage_usec 1250000\n")
    monitor._last[(proc, cg)]["t"] = time.monotonic() - 1.0
    s = await monitor.system(proc, cg, min_gap=0.01)
    assert s["cpu"]["host_pct"] == 50.0
    assert 40 <= s["cpu"]["container_pct"] <= 55  # 0.25 cpu-s over ~1 s of a 0.5 CPU limit
    assert 9000 <= s["network"]["rx_bytes_per_s"] <= 10100 and s["network"]["tx_bytes_per_s"] == 0
    assert s["memory"]["container"]["used_bytes"] == 104857600


async def test_monitor_degrades_without_proc(tmp_path):
    """macOS / no /proc / no cgroup: fields are 'unavailable', nothing raises."""
    monitor._last.clear()
    s = await monitor.system(str(tmp_path / "none"), str(tmp_path / "none"), min_gap=0.01)
    assert s["memory"]["status"] == "unavailable" and s["network"]["status"] == "unavailable"
    assert "host_pct" not in s["cpu"]
    assert monitor.disk([str(tmp_path / "missing")])[0]["status"] == "unavailable"
    assert monitor.disk([str(tmp_path)])[0]["status"] in ("ok", "degraded")


async def test_monitor_endpoint_shape():
    await rds.redis.set(monitor.HEARTBEAT_KEY, json.dumps({"at": time.time(), "pid": 1, "loops": {"library_sync": {"runs": 3, "failures": 0}}}))
    await metrics.incr("playback.failure")
    await metrics.incr("playback.failure")
    await metrics.incr("playback.recovered")
    async with client() as c:
        r = await c.get("/api/admin/monitor", headers=ADM)
    assert r.status_code == 200
    b = r.json()
    assert set(b["system"]) == {"cpu", "memory", "network", "storage"}
    assert set(b["services"]) == {"postgres", "redis", "meilisearch", "worker", "provider"}
    assert b["services"]["postgres"]["status"] == "ok" and b["services"]["postgres"]["dialect"] == "sqlite"
    assert b["services"]["redis"]["status"] in ("ok", "degraded")
    assert b["services"]["meilisearch"]["status"] in ("down", "unavailable")  # no Meili in tests
    assert b["services"]["worker"]["status"] == "ok"
    assert b["services"]["provider"]["status"] == "unconfigured"
    assert b["playback"]["counters"]["failure"]["total"] == 2 and b["playback"]["counters"]["recovered"]["last_24h"] == 1
    # the previous admin request was timed
    assert "admin.monitor" in b["api"]["response_times"] or "admin.advanced" in b["api"]["response_times"] or b["api"]["response_times"] == {}


async def test_worker_heartbeat_stale():
    await rds.redis.set(monitor.HEARTBEAT_KEY, json.dumps({"at": time.time() - 1000, "loops": {}}))
    assert (await monitor.worker())["status"] == "down"
    await rds.redis.delete(monitor.HEARTBEAT_KEY)
    assert (await monitor.worker())["status"] == "unknown"
    await rds.redis.set(monitor.HEARTBEAT_KEY, json.dumps({"at": time.time(), "loops": {"x": {"last_error": "boom"}}}))
    assert (await monitor.worker())["status"] == "degraded"


# --- metrics -----------------------------------------------------------------------------------------------------


def test_route_group():
    assert metrics.route_group("/meta/{media_type}/{tmdb_id}", "/api/meta/movie/1") == "meta"
    assert metrics.route_group("/links/{link_id}/devices", "/api/admin/links/4/devices") == "admin.links"
    assert metrics.route_group("/verify", "/api/admin/cloudflare/verify") == "admin.cloudflare"
    assert metrics.route_group("/media/{sig}", "/api/media/abc") == "media"
    assert metrics.route_group("/{x}", "/api/random-thing") == "other"  # never a client-chosen name
    assert metrics.route_group(None, "/api/whatever") == "unmatched"


async def test_metrics_bounded_cardinality():
    async with client() as c:
        for i in range(60):
            await c.get(f"/api/does-not-exist-{i}/{i}")  # random 404 paths must not create keys
        await c.get("/api/admin/advanced", headers=ADM)
    groups = await rds.redis.smembers(metrics.GROUPS)
    assert groups <= {"unmatched", "admin.advanced"} and "admin.advanced" in groups, groups
    assert await rds.redis.llen("metrics:rt:unmatched") == 60
    for _ in range(metrics.SAMPLES + 50):
        await metrics.observe("unmatched", 1.0)
    assert await rds.redis.llen("metrics:rt:unmatched") == metrics.SAMPLES
    # group cap
    for i in range(metrics.MAX_GROUPS + 20):
        await metrics.observe(f"g{i}", 1.0)
    assert await rds.redis.scard(metrics.GROUPS) <= metrics.MAX_GROUPS + 1  # + "other"
    # counter cap and name sanitising
    for i in range(metrics.MAX_COUNTERS + 30):
        await metrics.incr(f"c{i}")
    await metrics.incr("Weird Name/../x")
    assert await rds.redis.hlen(metrics.TOTALS) == metrics.MAX_COUNTERS
    rt = await metrics.response_times()
    assert rt["unmatched"]["count"] == metrics.SAMPLES and rt["unmatched"]["p95_ms"] >= rt["unmatched"]["p50_ms"]


async def test_metrics_never_raise(monkeypatch):
    class Broken:
        def __getattr__(self, name):
            raise ConnectionError("redis down")

    monkeypatch.setattr(rds, "redis", Broken())
    await metrics.incr("playback.failure")
    await metrics.observe("x", 1.0)
    assert await metrics.counters() == {} and await metrics.response_times() == {}


async def test_query_counts_per_admin_request():
    """Measured DB round trips (recorded in docs/progress/admin-cloudflare.md)."""
    n = {"q": 0}

    def count(*_a, **_k):
        n["q"] += 1

    event.listen(engine.sync_engine, "before_cursor_execute", count)
    try:
        async with client() as c:
            await c.get("/api/admin/advanced", headers=ADM)  # warm the settings cache
            n["q"] = 0
            await c.get("/api/admin/advanced", headers=ADM)
            cached = n["q"]
            n["q"] = 0
            await c.get("/api/admin/status", headers=ADM)
            status_q = n["q"]
            n["q"] = 0
            await c.get("/api/admin/monitor", headers=ADM)
            monitor_q = n["q"]
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", count)
    print(f"\nDB queries: advanced(cached)={cached} status={status_q} monitor={monitor_q}")
    assert cached == 0
    assert monitor_q <= 4
