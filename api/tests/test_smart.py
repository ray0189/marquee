"""Phase 4: device-aware ranking, recovery ladder, plan/failure/refresh endpoints, progressive discovery."""

import asyncio
import contextlib
import json
import time

import httpx
import pytest

from app import advanced, rds, recovery, resolver, settings_store as store, smart
from app.config import cfg
from app.db import SessionLocal, init_db
from app.indexers import Candidate
from app.main import app
from app.models import Link
from app.release import parse
from app.security import encrypt, hash_token, new_token

from tests.mockhttp import j, mock_http

HA, HB, HC, HD = "a" * 40, "b" * 40, "c" * 40, "d" * 40


@pytest.fixture(scope="module", autouse=True)
async def _db():
    await init_db()


@pytest.fixture(autouse=True)
async def _clean(monkeypatch):
    await rds.redis.flushall()
    monkeypatch.setattr(cfg, "torbox_api_key", "")
    for k in ("torbox_key", "providers", "advanced", "provider_key:realdebrid"):
        await store.remove(k)


def item(h, title, size_gb, cached=True, score=None):
    rel = parse(title)
    return {"hash": h, "title": title, "size": int(size_gb * 1e9), "seeders": 10, "cached": cached, "owned": False,
            "indexers": ["x"], "release": rel.to_dict(), "score": score if score is not None else 1300}


P = smart.Prefs()
CTX = smart.Ctx(default_providers=["torbox"], transcoders={"torbox"})


# --- pure scoring ----------------------------------------------------------------------------------------------------


def test_profile_parsing_is_lenient():
    import base64

    raw = json.dumps({"maxRes": 2160, "hevc": True, "unknown": 1})
    assert smart.parse_profile(raw).maxRes == 2160
    assert smart.parse_profile(base64.urlsafe_b64encode(raw.encode()).decode().rstrip("=")).hevc
    assert smart.parse_profile("not json") is None and smart.parse_profile("x" * 2000) is None
    assert smart.parse_profile(json.dumps({"cores": -3})) is None


def test_device_paths():
    dev = smart.DeviceProfile(hevc=False, wcodecs=True, cores=8)
    rel = parse("Film.2020.1080p.WEB-DL.H264.AAC.mp4")
    assert smart.playback_path(rel, dev, P, False)[0] == "native"
    assert smart.playback_path(parse("Film.2020.1080p.BluRay.x264.AAC.mkv"), dev, P, False)[0] == "remux"
    assert smart.playback_path(parse("Film.2020.1080p.BluRay.x264.DTS-HD.mkv"), dev, P, False)[0] == "mme_webcodecs"
    assert smart.playback_path(parse("Film.2020.1080p.BluRay.x265.AAC.mkv"), dev, P, False)[0] == "mme_wasm"
    weak = smart.DeviceProfile(cores=2, wcodecs=False)
    assert smart.playback_path(parse("Film.2020.2160p.x265.mkv"), weak, P, True)[0] == "provider_transcode"
    legacy = smart.DeviceProfile(engine="legacy", cores=2)
    assert smart.playback_path(parse("Film.2020.2160p.x265.mkv"), legacy, P, False)[2][-1] == "likely unplayable on this device"
    # With the engine, a "DV"-only name is played from the file (profile 8 shows its HDR10 layer; the engine itself
    # hands profile 5 to the conversion); the legacy player still can't, so that goes to the conversion up front.
    dv = smart.playback_path(parse("Film.2160p.DV.x265.mkv"), smart.DeviceProfile(hevc=True), P, True)
    assert dv[0] != "provider_transcode" and any("Dolby Vision" in r for r in dv[2])
    dv_legacy = smart.playback_path(parse("Film.2160p.DV.x265.mkv"), smart.DeviceProfile(hevc=True, engine="legacy"), P, True)
    assert dv_legacy[0] == "provider_transcode"


def test_largest_is_not_best_and_throughput_matters():
    remux = item(HA, "Film.2020.2160p.BluRay.REMUX.HEVC.DV.TrueHD.mkv", 70, score=1600)
    web4k = item(HB, "Film.2020.2160p.WEB-DL.HDR.x265.EAC3.mkv", 16, score=1520)
    web1080 = item(HC, "Film.2020.1080p.WEB-DL.x264.AAC.mkv", 6, score=1450)
    tv = smart.DeviceProfile(maxRes=2160, hdr=True, hevc=True, eac3=True, wcodecs=True, cores=8, measuredMbps=50)
    best = smart.annotate([remux, web4k, web1080], tv, smart.Prefs(quality_mode="auto"), CTX, 120, "movie", "Film")
    assert best[0]["hash"] == HB  # 4K that fits the connection, not the 70 GB remux
    assert best[0]["est_bitrate_mbps"] == pytest.approx(17.8, abs=0.1)
    laptop = smart.DeviceProfile(maxRes=1080, hevc=False, wcodecs=True, cores=4, downlinkMbps=10)
    assert smart.annotate([remux, web4k, web1080], laptop, P, CTX, 120, "movie", "Film")[0]["hash"] == HC
    mx = smart.annotate([remux, web4k, web1080], tv.model_copy(update={"measuredMbps": 500, "dv": True, "truehd": True}),
                        smart.Prefs(quality_mode="max"), CTX, 120, "movie", "Film")
    assert mx[0]["hash"] == HA  # max mode on a capable device with bandwidth takes the remux


def test_quality_modes_and_explicit_resolution():
    a = item(HA, "Film.2020.2160p.WEB-DL.x265.mkv", 15, score=1500)
    b = item(HB, "Film.2020.1080p.WEB-DL.x264.mkv", 6, score=1400)
    c = item(HC, "Film.2020.720p.WEB-DL.x264.mkv", 3, score=1250)
    dev = smart.DeviceProfile(maxRes=2160, hevc=True, cores=8, wcodecs=True)
    rank = lambda mode, **kw: [i["hash"] for i in smart.annotate([a, b, c], dev, smart.Prefs(quality_mode=mode, **kw), CTX, 120, "movie")]  # noqa: E731
    assert rank("max")[0] == HA
    assert rank("balanced")[0] == HB
    assert rank("data_saver")[0] == HC
    assert rank("max", resolution=720)[0] == HC
    assert rank("max", max_bitrate_mbps=8)[0] != HA


def test_failures_health_and_language():
    a = item(HA, "Film.2020.1080p.WEB-DL.x264.mkv", 6)
    b = item(HB, "Film.2020.1080p.BluRay.x264.mkv", 8, score=1290)
    ctx = CTX.model_copy(update={"failures": {HA: 2}})
    assert smart.annotate([a, b], None, P, ctx, 120, "movie")[0]["hash"] == HB
    ctx = CTX.model_copy(update={"excluded": {HA}})
    assert [i["hash"] for i in smart.annotate([a, b], None, P, ctx, 120, "movie", drop_excluded=True)] == [HB]
    ctx = CTX.model_copy(update={"unhealthy": {"torbox"}})
    assert "provider currently unhealthy" in smart.evaluate(a, None, P, ctx, 120)["reasons"]
    ita = item(HC, "Film.2020.1080p.WEB-DL.ITA.x264.mkv", 6, score=1400)
    assert smart.annotate([a, ita], None, P, CTX, 120, "movie", "Film")[0]["hash"] == HA


def test_cuts_and_runtime():
    ext = item(HA, "Film.2020.Extended.Cut.1080p.BluRay.x264.mkv", 10)
    assert smart.cut_tags(ext["title"]) == ["extended"]
    ev = smart.evaluate(ext, None, P, CTX, 150)
    assert ev["runtime_min"] is None and ev["cut"] == ["extended"]
    assert smart.evaluate(item(HB, "Film.2020.1080p.mkv", 8), None, P, CTX, 150)["runtime_min"] == 150
    assert smart.estimate_bitrate(40_000_000_000, 50, "tv") is None  # season pack


# --- ladder (pure) -----------------------------------------------------------------------------------------------------


def walk(kind, max_retries=2, **kw):
    s = {"steps": {}, "switches": 0, "answers": 0, "tried": []}
    flags = dict(max_retries=max_retries, auto_switch=True, can_transcode=True, on_transcode=False,
                 alt_engine_available=True, other_providers=True, lower_available=True) | kw
    out = []
    for _ in range(30):
        step = recovery.next_step(kind, s, HA, "torbox", **flags)
        out.append(step)
        if step == "give_up":
            break
        recovery.apply(s, step, HA, "torbox")
    return out


def test_ladder_order_bounds_and_settings():
    # Other sources first; the provider's transcode only once switching is used up.
    assert walk("decoder_error") == ["recover_session", "alt_engine", "next_source", "next_source", "provider_transcode", "give_up"]
    assert walk("unsupported_format", max_retries=0) == ["alt_engine", "provider_transcode", "give_up"]
    assert walk("network_interrupt", max_retries=1) == ["recover_session", "refresh_url", "reconnect", "next_provider", "give_up"]
    assert walk("wrong_content", max_retries=0) == ["give_up"]
    assert walk("unsupported_format", can_transcode=False, alt_engine_available=False)[:1] == ["next_source"]
    assert walk("insufficient_throughput")[:2] == ["reconnect", "lower_quality"]
    assert walk("url_expired", auto_switch=False)[:2] == ["refresh_url", "choose_source"]
    # The in-source steps stay in master order inside every ladder.
    for steps in recovery.LADDERS.values():
        ins = [x for x in steps if x in recovery.IN_SOURCE]
        assert ins == sorted(ins, key=recovery.MASTER.index)
    for kind in recovery.LADDERS:  # never unbounded
        assert walk(kind, max_retries=10)[-1] == "give_up"


async def test_cooldowns_are_bounded_and_expire():
    tkey = recovery.title_key("movie", 1, None, None)
    await recovery.record("wrong_content", tkey, HA, "torbox")
    await recovery.record("upstream_failure", tkey, HB, "realdebrid")
    await recovery.record("network_interrupt", tkey, HC, "torbox")
    assert await recovery.excluded_hashes(tkey) == {HA, HB}
    assert await recovery.excluded_providers(HB) == {"realdebrid"}
    assert await recovery.failure_counts([HA, HC]) == {HA: 1}  # transient kinds don't count against a release
    for i in range(recovery.MAX_SET + 10):
        await recovery.record("wrong_content", tkey, f"{i:040x}", None)
    assert await rds.redis.zcard(f"pb:excl:{tkey}") <= recovery.MAX_SET
    await rds.redis.zadd(f"pb:exprov:{HD}", {"torbox": time.time() - 1})
    assert await recovery.excluded_providers(HD) == set()
    assert 0 < await rds.redis.ttl(f"pb:excl:{tkey}") <= 7 * 86400


# --- endpoints -------------------------------------------------------------------------------------------------------


async def viewer():
    token = new_token()
    async with SessionLocal() as s:
        link = Link(label="t", token_hash=hash_token(token), token_enc=encrypt(token))
        s.add(link)
        await s.commit()
    c = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
    r = await c.post("/api/join", json={"token": token})
    c.headers["X-MQ-Session"] = r.json()["session"]
    return c


META = {"imdb_id": "tt0000001", "title": "Film", "year": 2020, "type": "movie", "runtime": 120}


@pytest.fixture
def meta(monkeypatch):
    async def m(*a, **k):
        return dict(META)

    monkeypatch.setattr("app.tmdb.meta", m)


async def seed_streams(items):
    await rds.redis.setex(f"streams:{resolver.CACHE_VERSION}:tt0000001:0:0", 600, json.dumps({"items": items, "hidden": 0}))


ITEMS = [item(HA, "Film.2020.2160p.BluRay.REMUX.HEVC.DV.TrueHD.mkv", 70, score=1600),
         item(HB, "Film.2020.1080p.WEB-DL.x264.AAC.mp4", 6, score=1450),
         item(HC, "Film.2020.720p.WEB-DL.x264.AAC.mp4", 2.5, score=1250)]


async def test_endpoints_require_link(meta):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
        for path, body in [("/api/playback/plan", {"media_type": "movie", "tmdb_id": 1}),
                           ("/api/playback/failure", {}), ("/api/playback/refresh", {})]:
            assert (await c.post(path, json=body)).status_code == 401


async def test_plan_orders_for_device(meta):
    await seed_streams(ITEMS)
    c = await viewer()
    async with contextlib.aclosing(c):
        r = await c.post("/api/playback/plan", json={"media_type": "movie", "tmdb_id": 1,
                                                     "device": {"maxRes": 1080, "downlinkMbps": 20, "cores": 4}})
        assert r.status_code == 200
        body = r.json()
        assert [x["hash"] for x in body["candidates"]][0] == HB and body["candidates"][0]["path"] == "native"
        assert body["target_resolution"] == 1080 and body["runtime_min"] == 120
        assert all({"reasons", "path", "device_score", "cut", "runtime_min"} <= set(x) for x in body["candidates"])
        r = await c.post("/api/playback/plan", json={"media_type": "movie", "tmdb_id": 1, "prefs": {"resolution": 720}})
        assert r.json()["candidates"][0]["hash"] == HC


async def test_failure_ladder_endpoint_prevents_loops(meta):
    await seed_streams(ITEMS)
    await advanced.put(advanced.Advanced(playback=advanced.PlaybackDefaults(max_retries=2)))
    c = await viewer()
    base = {"media_type": "movie", "tmdb_id": 1, "session_id": "sess-12345", "provider": "torbox", "position": 600}
    async with contextlib.aclosing(c):
        r = await c.post("/api/playback/failure", json={**base, "hash": HB, "kind": "wrong_content"})
        a = r.json()
        assert a["action"] == "next_source" and a["next"]["hash"] in (HA, HC) and HB in a["exclude"]
        assert a["position"]["seconds"] == 597
        nxt = a["next"]["hash"]
        r = await c.post("/api/playback/failure", json={**base, "hash": nxt, "kind": "wrong_content"})
        a2 = r.json()
        assert a2["action"] == "next_source" and a2["next"]["hash"] not in (HB, nxt)
        r = await c.post("/api/playback/failure", json={**base, "hash": a2["next"]["hash"], "kind": "wrong_content"})
        assert r.json()["action"] == "give_up" and r.json()["switches_left"] == 0
        # The wrong release stays excluded for this title in a new session and in the plan.
        plan = (await c.post("/api/playback/plan", json={"media_type": "movie", "tmdb_id": 1})).json()
        assert HB not in [x["hash"] for x in plan["candidates"]]
        # url_expired: refresh first, once per source
        b2 = {**base, "session_id": "sess-other1", "hash": HC, "kind": "url_expired"}
        assert (await c.post("/api/playback/failure", json=b2)).json()["action"] == "refresh_url"
        assert (await c.post("/api/playback/failure", json=b2)).json()["action"] != "refresh_url"
        bad = await c.post("/api/playback/failure", json={**b2, "kind": "nope"})
        assert bad.status_code == 422


async def test_refresh_keeps_source_authorisation_and_device_binding(meta):
    from app import resolver as rs
    from app.security import read_media

    c = await viewer()
    await store.put("torbox_key", "tb-key-12345678", secret=True)
    n = {"dl": 0}

    def tb(req):
        p = req.url.path
        if p.endswith("/torrents/checkcached"):
            return j({"success": True, "data": [HB]})
        if p.endswith("/torrents/createtorrent"):
            return j({"success": True, "data": {"torrent_id": 9}})
        if p.endswith("/torrents/mylist"):
            return j({"success": True, "data": {"id": 9, "hash": HB, "name": "Film.2020.1080p", "size": 6, "files": [{"id": 0, "name": "Film.2020.1080p.mp4", "size": 6_000_000_000}]}})
        if p.endswith("/torrents/requestdl"):
            n["dl"] += 1
            return j({"success": True, "data": f"https://cdn.example.com/{n['dl']}?token=tb-key-12345678"})
        return j({"success": False, "error": "X"}, 404)

    async with contextlib.aclosing(c):
        body = {"media_type": "movie", "tmdb_id": 1, "hash": HB}
        r = await c.post("/api/playback/refresh", json=body)
        assert r.status_code == 403 and r.json()["detail"]["code"] == "SOURCE_UNKNOWN"
        await rs.remember_offered(META, None, None, [HB])
        me = (await c.get("/api/me")).json()
        with mock_http(tb):
            r1 = (await c.post("/api/play", json=body)).json()
            r2 = await c.post("/api/playback/refresh", json=body)
        assert r2.status_code == 200 and r2.json()["proxied"] and n["dl"] == 2  # a fresh link was fetched
        assert "tb-key" not in r2.text
        tid, fid, lid, did = read_media(r2.json()["proxy"].rsplit("/", 1)[1])
        assert (tid, fid) == (9, 0) and did != 0 and lid == read_media(r1["proxy"].rsplit("/", 1)[1])[2]
        assert me  # session still valid


async def test_sse_device_ranking(meta):
    await seed_streams(ITEMS)
    c = await viewer()
    dev = json.dumps({"maxRes": 1080, "cores": 4, "downlinkMbps": 15})
    async with contextlib.aclosing(c):
        plain = (await c.get("/api/streams/movie/1")).text
        tuned = (await c.get("/api/streams/movie/1", params={"device": dev})).text
    ev0 = [json.loads(line[6:]) for line in plain.splitlines() if line.startswith("data: ")]
    ev1 = [json.loads(line[6:]) for line in tuned.splitlines() if line.startswith("data: ")]
    s0 = next(e for e in ev0 if e["type"] == "streams")
    s1 = next(e for e in ev1 if e["type"] == "streams")
    assert "path" not in s0["items"][0] and s0["items"][0]["hash"] == HA  # unchanged without a profile
    assert s1["device"] and s1["items"][0]["hash"] == HB and s1["items"][0]["path"] == "native"


# --- progressive discovery ------------------------------------------------------------------------------------------


async def test_progressive_discovery_ready_and_timeout(monkeypatch):
    await advanced.put(advanced.Advanced(runtime=advanced.Runtime(discovery_timeout_s=3, good_enough_wait_s=0)))
    await store.put("indexers", [{"name": "fast", "url": "https://fast.example.com", "enabled": True, "timeout": 8},
                                 {"name": "slow", "url": "https://slow.example.com", "enabled": True, "timeout": 8}])

    async def fetch(ix, mt, imdb, s, e):
        if ix["name"] == "slow":
            await asyncio.sleep(30)
        return [Candidate(hash=HB, title="Film.2020.1080p.WEB-DL.x264.mp4", size=6_000_000_000, seeders=50, indexers={"fast"}, cached=True)]

    monkeypatch.setattr("app.indexers.fetch", fetch)

    async def no_lib(*a, **k):
        return []

    monkeypatch.setattr("app.library.match", no_lib)
    t0 = time.monotonic()
    evs = [e async for e in resolver.resolve(dict(META), None, None, "1.1.1.1")]
    took = time.monotonic() - t0
    types = [e["type"] for e in evs]
    ready = next(e for e in evs if e["type"] == "ready")
    assert ready["reason"] == "good_enough" and ready["best"] == HB
    assert types.index("ready") < types.index("done")
    warn = next(e for e in evs if e["type"] == "warning")
    assert warn["skipped"] == ["slow"] and 2.5 < took < 6  # discovery_timeout_s respected
    assert await rds.redis.ttl(f"streams:{resolver.CACHE_VERSION}:tt0000001:0:0") <= 600
    await store.remove("indexers")
