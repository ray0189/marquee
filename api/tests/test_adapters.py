"""Phase 3: Real-Debrid, AllDebrid, Premiumize, Debrid-Link and Offcloud adapters against mocked HTTP.
Response bodies follow the shapes in each provider's official docs (URLs in docs/PROVIDERS.md)."""

import json

import httpx
import pytest

from app import playback, rds, settings_store as store
from app.config import cfg
from app.db import init_db
from app.providers import media, registry
from app.providers.errors import ProviderAuthError, ProviderNotCached, ProviderQuota, ProviderRateLimited

from tests.mockhttp import form, j, mock_http

H = "b" * 40
KEY = "secret-key-ABCD"


@pytest.fixture(scope="module", autouse=True)
async def _db():
    await init_db()


@pytest.fixture(autouse=True)
async def _clean(monkeypatch):
    await rds.redis.flushall()
    monkeypatch.setattr(cfg, "torbox_api_key", "")
    for k in ["torbox_key", "providers"] + [f"provider_key:{n}" for n in registry.all_providers()]:
        await store.remove(k)
    monkeypatch.setattr("asyncio.sleep", _nosleep)


async def _nosleep(*_a, **_k):
    return None


async def configure(name: str):
    await store.put(f"provider_key:{name}", KEY, secret=True)


# --- Real-Debrid ------------------------------------------------------------------------------------------------------


def rd(state):
    def h(req: httpx.Request):
        p = req.url.path.replace("/rest/1.0", "")
        state.setdefault("calls", []).append(f"{req.method} {p}")
        assert req.headers["authorization"] == f"Bearer {KEY}"
        if p == "/user":
            return j({"username": "u", "type": "premium", "expiration": "2030-01-01T00:00:00.000Z", "premium": 99})
        if p == "/torrents/addMagnet":
            assert form(req)["magnet"].endswith(H)
            return j({"id": "RD1", "uri": "https://api.real-debrid.com/rest/1.0/torrents/info/RD1"}, 201)
        if p == "/torrents/info/RD1":
            n = state["info"] = state.get("info", 0) + 1
            status = "waiting_files_selection" if n == 1 else state.get("status", "downloaded")
            return j({"id": "RD1", "filename": "Film.2020.1080p", "hash": H, "bytes": 3_000_000_000, "status": status,
                      "files": [{"id": 1, "path": "/Film.2020.1080p/Film.2020.1080p.mkv", "bytes": 2_900_000_000, "selected": 1},
                                {"id": 2, "path": "/Film.2020.1080p/info.nfo", "bytes": 100, "selected": 0}],
                      "links": ["https://real-debrid.com/d/ABC"]})
        if p == "/torrents/selectFiles/RD1":
            assert form(req)["files"] == "1"  # video files only
            return httpx.Response(204)
        if p == "/torrents/delete/RD1":
            return httpx.Response(204)
        if p == "/unrestrict/link":
            return j({"id": "UN1", "download": "https://dl.example.com/x/Film.mkv", "filename": "Film.mkv", "streamable": 1})
        if p == "/streaming/transcode/UN1":
            return j({"apple": {"full": "https://stream.example.com/UN1.m3u8"}, "dash": {}, "liveMP4": {}, "h264WebM": {}})
        return j({"error": "unknown_ressource", "error_code": 7}, 404)

    return h


async def test_realdebrid_verify_and_errors():
    p = registry.get("realdebrid")
    with mock_http(rd({})):
        a = await p.verify(KEY)
    assert a["premium"] is True and a["expires_at"] == 1893456000
    with mock_http(lambda r: j({"error": "bad_token", "error_code": 8}, 401)):
        with pytest.raises(ProviderAuthError) as ei:
            await p.verify(KEY)
    assert KEY not in str(ei.value)
    with mock_http(lambda r: j({"error": "too_many_requests", "error_code": 34}, 429)):
        with pytest.raises(ProviderRateLimited):
            await p.verify(KEY)


async def test_realdebrid_cached_add_and_play():
    await configure("realdebrid")
    st = {}
    with mock_http(rd(st)):
        res = await playback.play(H, None, None, "direct", "1.1.1.1", link_id=3, device_id=4)
        assert res["provider"] == "realdebrid" and res["url"] == "https://dl.example.com/x/Film.mkv"
        assert res["proxy"].startswith("/api/pmedia/")
        assert media.read(res["proxy"].rsplit("/", 1)[1])[:3] == ("realdebrid", "RD1", 1)
        hls = await playback.play(H, None, None, "hls", "1.1.1.1", link_id=3, device_id=4)
    assert hls["url"] == "https://stream.example.com/UN1.m3u8" and hls["mime"] == "application/x-mpegurl"
    assert "POST /torrents/selectFiles/RD1" in st["calls"]


async def test_realdebrid_not_cached_is_removed():
    p = registry.get("realdebrid")
    await configure("realdebrid")
    st = {"status": "downloading"}
    with mock_http(rd(st)):
        with pytest.raises(ProviderNotCached):
            await p.add(H, cached_only=True)
    assert "DELETE /torrents/delete/RD1" in st["calls"]


# --- AllDebrid --------------------------------------------------------------------------------------------------------


def ad(state):
    def h(req: httpx.Request):
        p = req.url.path
        state.setdefault("calls", []).append(p)
        if p == "/v4/user":
            if req.headers["authorization"] != f"Bearer {KEY}":
                return j({"status": "error", "error": {"code": "AUTH_BAD_APIKEY", "message": "The auth apikey is invalid"}})
            return j({"status": "success", "data": {"user": {"username": "u", "isPremium": True, "premiumUntil": 1900000000}}})
        if p == "/v4/magnet/upload":
            return j({"status": "success", "data": {"magnets": [{"magnet": H, "hash": H, "name": "Show", "size": 10, "ready": state.get("ready", True), "id": 55}]}})
        if p == "/v4/magnet/files":
            assert form(req)["id[]"] == "55"
            return j({"status": "success", "data": {"magnets": [{"id": "55", "files": [
                {"n": "Show.S01", "e": [{"n": "Show.S01E01.1080p.mkv", "s": 900_000_000, "l": "https://alldebrid.com/f/E1"},
                                        {"n": "Show.S01E02.1080p.mkv", "s": 900_000_000, "l": "https://alldebrid.com/f/E2"}]}]}]}})
        if p == "/v4/magnet/delete":
            return j({"status": "success", "data": {"message": "Magnet was successfully deleted"}})
        if p == "/v4/link/unlock":
            assert form(req)["link"] == "https://alldebrid.com/f/E2"
            return j({"status": "success", "data": {"link": "https://dl.example.com/E2.mkv", "filename": "E2.mkv", "id": "g1"}})
        if p == "/v4.1/magnet/status":
            return j({"status": "success", "data": {"magnets": [{"id": 55, "filename": "Show", "size": 10, "statusCode": 4}]}})
        return j({"status": "error", "error": {"code": "404", "message": "nope"}}, 404)

    return h


async def test_alldebrid_episode_play_and_errors():
    await configure("alldebrid")
    p = registry.get("alldebrid")
    with mock_http(ad({})):
        with pytest.raises(ProviderAuthError):
            await p.verify("wrong-key-123")
        res = await playback.play(H, 1, 2, "direct", "1.1.1.1", link_id=1, device_id=1)
        assert res["provider"] == "alldebrid" and res["url"] == "https://dl.example.com/E2.mkv"
        lib = await p.library()
        assert lib and lib[0]["files"][0]["name"] == "Show.S01/Show.S01E01.1080p.mkv"
        with pytest.raises(Exception) as ei:
            await playback.play(H, 1, 2, "hls", "1.1.1.1")
        assert ei.value.status_code == 409 and ei.value.detail["code"] == "NO_TRANSCODE"
    st = {"ready": False}
    with mock_http(ad(st)):
        with pytest.raises(ProviderNotCached):
            await p.add(H, cached_only=True)
    assert "/v4/magnet/delete" in st["calls"]
    with mock_http(lambda r: j({"status": "error", "error": {"code": "MAGNET_TOO_MANY_ACTIVE", "message": "x"}})):
        with pytest.raises(ProviderQuota):
            await p.add(H)


# --- Premiumize -------------------------------------------------------------------------------------------------------


def pm(cached: bool):
    def h(req: httpx.Request):
        p = req.url.path.replace("/api", "")
        if p == "/account/info":
            return j({"status": "success", "customer_id": "1", "premium_until": 1900000000, "limit_used": 0.25})
        if p == "/cache/check":
            items = form(req)["items[]"]
            items = items if isinstance(items, list) else [items]
            return j({"status": "success", "response": [cached] * len(items), "filename": [None] * len(items), "filesize": [0] * len(items)})
        if p == "/transfer/directdl":
            return j({"status": "success", "content": [{"path": "Film.2021.2160p/Film.2021.2160p.mkv", "size": 20_000_000_000, "link": "https://pm.example.com/dl/1"}]})
        return j({"status": "error", "message": "nope", "code": "not_found"})

    return h


async def test_premiumize_cache_quota_and_play():
    await configure("premiumize")
    p = registry.get("premiumize")
    with mock_http(pm(True)):
        a = await p.account()
        assert a["quota_used"] == 0.25 and a["premium"]
        assert await p.cached_status([H, "c" * 40]) == {H: True, "c" * 40: True}
        res = await playback.play(H, None, None, "direct", "1.1.1.1", link_id=1, device_id=1)
    assert res["url"] == "https://pm.example.com/dl/1" and res["provider"] == "premiumize"
    await rds.redis.flushall()
    with mock_http(pm(False)):
        with pytest.raises(Exception) as ei:
            await playback.play(H, None, None, "direct", "1.1.1.1")
    assert ei.value.detail == {"code": "NOT_CACHED", "message": "This source isn't cached on Premiumize. Pick another one."}
    with mock_http(lambda r: j({"status": "error", "message": "x", "code": "account_limit_reached"})):
        with pytest.raises(ProviderQuota):
            await p.account()


# --- Debrid-Link ------------------------------------------------------------------------------------------------------


def dl(cached: bool):
    item = {"id": "T1", "name": "Film 2019", "hashString": H, "totalSize": 5, "isZip": False, "status": 100,
            "files": [{"id": "T1-1", "name": "Film.2019.720p.mp4", "size": 800_000_000, "downloadUrl": "https://seed1.debrid.link/dl/x", "downloadPercent": 100}]}

    def h(req: httpx.Request):
        p = req.url.path.replace("/api/v2", "")
        if p == "/account/infos":
            return j({"success": True, "value": {"username": "u", "accountType": 1, "premiumLeft": 3600}})
        if p == "/seedbox/add":
            assert json.loads(req.content)["url"] == H
            return j({"success": True, "value": item}) if cached else j({"success": False, "error": "notAddTorrent"}, 400)
        if p == "/seedbox/list":
            return j({"success": True, "value": [item], "pagination": {"page": 0, "pages": 1, "next": -1, "previous": -1}})
        return j({"success": False, "error": "unknowR"}, 404)

    return h


async def test_debridlink_add_is_cache_check():
    await configure("debridlink")
    p = registry.get("debridlink")
    with mock_http(dl(True)):
        assert (await p.account())["premium"]
        res = await playback.play(H, None, None, "direct", "1.1.1.1", link_id=1, device_id=1)
        assert res["url"] == "https://seed1.debrid.link/dl/x"
        assert len(await p.library()) == 1
    with mock_http(dl(False)):
        with pytest.raises(ProviderNotCached):
            await p.add(H)
    with mock_http(lambda r: j({"success": False, "error": "badToken"}, 401)):
        with pytest.raises(ProviderAuthError):
            await p.verify(KEY)


# --- Offcloud ---------------------------------------------------------------------------------------------------------


async def test_offcloud_unknown_cache_shape_fails_safe():
    await configure("offcloud")
    p = registry.get("offcloud")
    seen = []

    def h(req):
        seen.append(req)
        assert req.url.params["key"] == KEY
        if req.url.path == "/api/cache":
            return j({"something": "undocumented"})
        return j({"error": "unexpected"})

    with mock_http(h):
        assert await p.cached_status([H]) == {}
        with pytest.raises(ProviderNotCached):
            await p.add(H, cached_only=True)
    assert all(r.url.path == "/api/cache" for r in seen)  # never started a cloud download it couldn't undo

    def ok(req):
        if req.url.path == "/api/cache":
            return j({"cachedItems": [H]})
        if req.url.path == "/api/cloud":
            return j({"requestId": "R1", "status": "downloaded", "fileName": "Film.2018.1080p.mkv", "url": "https://oc.example.com/R1"})
        if req.url.path == "/api/cloud/explore/R1":
            return j(["https://oc.example.com/R1/Film.2018.1080p.mkv"])
        return j({"error": "nope"})

    with mock_http(ok):
        res = await playback.play(H, None, None, "direct", "1.1.1.1", link_id=1, device_id=1)
    assert res["url"] == "https://oc.example.com/R1/Film.2018.1080p.mkv"


# --- multi-provider order + key hygiene ----------------------------------------------------------------------------------


async def test_play_falls_through_to_next_provider():
    await configure("premiumize")
    await configure("debridlink")
    await registry.save_config(registry.ProvidersConfig(strategy="priority", priority=["premiumize", "debridlink"]))
    a, b = pm(False), dl(True)

    def h(req):
        return a(req) if "premiumize" in req.url.host else b(req)

    with mock_http(h):
        res = await playback.play(H, None, None, "direct", "1.1.1.1", link_id=1, device_id=1)
    assert res["provider"] == "debridlink"


async def test_capabilities_are_tri_state():
    for p in registry.all_providers().values():
        caps = p.caps()
        assert set(caps.values()) <= {"supported", "unsupported", "unknown"} and len(caps) == 8
