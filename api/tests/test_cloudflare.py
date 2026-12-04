"""Phase 8: optional Cloudflare integration. All Cloudflare and public-hostname HTTP is mocked (httpx.MockTransport);
nothing here can reach a real account."""

import json

import httpx
import pytest
from sqlalchemy import select

from app import cloudflare as cf, rds, settings_store
from app.config import cfg
from app.db import SessionLocal, init_db
from app.main import app
from app.models import AuditEvent, Setting

ADM = {"X-Admin-Token": "adm-token-123456"}
ACC, ZONE, TUN = "a" * 32, "b" * 32, "6ff42ae2-765d-4adf-8112-31c55c1551ef"
TOKEN = "Tok3n_" + "x" * 34 + "9Z1q"  # 44 chars, shaped like an API token (fake)
WATCH, ADMIN = "watch.example.com", "admin.example.com"


@pytest.fixture(scope="session", autouse=True)
async def _db():
    await init_db()


@pytest.fixture(autouse=True)
async def _clean(monkeypatch):
    monkeypatch.setattr(cfg, "admin_token", "adm-token-123456")
    await rds.redis.flushall()
    settings_store._cache.clear()
    await settings_store.remove(cf.KEY)
    await settings_store.remove(cf.TOKEN_KEY)


def client() -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


class FakeCF:
    """A configurable fake of the Cloudflare API, the public hostnames and the local origin."""

    def __init__(self, **kw):
        self.token_ok = kw.get("token_ok", True)
        self.tunnel_status = kw.get("tunnel_status", "healthy")
        self.connectors = kw.get("connectors", 1)
        self.dns = kw.get("dns", {WATCH: True, ADMIN: True})  # host -> proxied CNAME to the tunnel present
        self.public = kw.get("public", "ok")  # ok | no_cf | down | cf_530 | tls
        self.admin = kw.get("admin", "access")  # access | open | 403
        self.access_apps = kw.get("access_apps", [{"name": "Marquee admin", "domain": ADMIN, "type": "self_hosted"}])
        self.static_cache = kw.get("static_cache", "HIT")
        self.config_source = kw.get("config_source", "cloudflare")
        self.ingress = kw.get("ingress", [{"service": "http_status:404"}])
        self.requests: list[httpx.Request] = []

    def __call__(self, req: httpx.Request) -> httpx.Response:
        self.requests.append(req)
        host, path = req.url.host, req.url.path
        if host == "api.cloudflare.com":
            assert req.headers["authorization"] == f"Bearer {TOKEN}"
            return self.api(req, path.removeprefix("/client/v4"))
        if host == "cloudflare-dns.com":
            name = req.url.params["name"]
            if name in self.dns:
                return httpx.Response(200, json={"Status": 0, "Answer": [{"name": name, "type": 1, "TTL": 300, "data": "104.16.0.1"}]})
            return httpx.Response(200, json={"Status": 3})
        if host == "web":  # origin on the Docker network
            return httpx.Response(200, json={"ok": True})
        cfh = {"cf-ray": "8abc-LHR"}
        if host == WATCH:
            if self.public == "down":
                raise httpx.ConnectError("name resolution failed")
            if self.public == "tls":
                raise httpx.ConnectError("[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed")
            if self.public == "cf_530":
                return httpx.Response(530, text="error 1033", headers=cfh)
            h = cfh if self.public == "ok" else {}
            if path == "/api/health":
                return httpx.Response(200, json={"ok": True}, headers={**h, "cache-control": "no-store", **({"cf-cache-status": "DYNAMIC"} if h else {})})
            if path == "/api/admin/ping":
                return httpx.Response(404, headers=h)
            if path == "/":
                return httpx.Response(200, text='<script type="module" src="/assets/index-Ab12Cd.js"></script>', headers=h)
            if path.startswith("/assets/"):
                return httpx.Response(200, headers={**h, "cache-control": "public, max-age=31536000, immutable",
                                                    **({"cf-cache-status": self.static_cache} if h else {})})
        if host == ADMIN and path == "/admin":
            if self.admin == "access":
                return httpx.Response(302, headers={**cfh, "location": "https://team.cloudflareaccess.com/cdn-cgi/access/login/admin.example.com"})
            if self.admin == "403":
                return httpx.Response(403, headers=cfh)
            return httpx.Response(200, text="<html>admin</html>", headers=cfh)
        raise httpx.ConnectError(f"unexpected host in test: {host}")

    def api(self, req: httpx.Request, path: str) -> httpx.Response:
        ok = lambda result, **k: httpx.Response(200, json={"success": True, "errors": [], "result": result, **k})  # noqa: E731
        if path.endswith("/tokens/verify"):
            if self.token_ok:
                return ok({"id": "t1", "status": "active"})
            return httpx.Response(401, json={"success": False, "errors": [{"code": 1000, "message": "Invalid API Token"}]})
        if path == f"/accounts/{ACC}/cfd_tunnel/{TUN}":
            return ok({"id": TUN, "status": self.tunnel_status, "config_src": self.config_source})
        if path == f"/accounts/{ACC}/cfd_tunnel/{TUN}/connections":
            return ok([{"id": f"c{i}", "conns": [{"colo_name": "lhr01"}, {"colo_name": "ams01"}]} for i in range(self.connectors)])
        if path == f"/accounts/{ACC}/cfd_tunnel/{TUN}/configurations":
            if req.method == "PUT":
                return ok({"version": 2})
            return ok({"source": self.config_source, "config": {"ingress": self.ingress, "warp-routing": {"enabled": False}}})
        if path == f"/zones/{ZONE}/dns_records":
            if req.method == "POST":
                return ok({"id": "new"})
            name = req.url.params["name.exact"]
            recs = [{"name": name, "type": "CNAME", "content": f"{TUN}.cfargotunnel.com", "proxied": True}] if self.dns.get(name) else []
            return ok(recs)
        if path == f"/accounts/{ACC}/access/apps":
            return ok(self.access_apps)
        return httpx.Response(404, json={"success": False, "errors": [{"code": 7003, "message": "No route"}]})


def use(monkeypatch, fake: FakeCF) -> FakeCF:
    monkeypatch.setattr(cf, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(fake), follow_redirects=False))
    return fake


async def configure(c: httpx.AsyncClient, token: bool = True, **over) -> None:
    body = {"enabled": True, "mode": "manual", "watch_hostname": WATCH, "admin_hostname": ADMIN, "account_id": ACC,
            "zone_id": ZONE, "tunnel_id": TUN, **over}
    r = await c.put("/api/admin/cloudflare/config", json=body, headers=ADM)
    assert r.status_code == 200, r.text
    if token:
        r = await c.put("/api/admin/cloudflare/token", json={"token": TOKEN}, headers=ADM)
        assert r.status_code == 200, r.text


async def verify(c) -> dict:
    r = await c.post("/api/admin/cloudflare/verify", headers=ADM)
    assert r.status_code == 200, r.text
    return r.json()


# --- auth & secrets ----------------------------------------------------------------------------------------------


async def test_cloudflare_requires_admin():
    async with client() as c:
        for m, p in [("GET", ""), ("PUT", "/config"), ("PUT", "/token"), ("DELETE", "/token"), ("POST", "/verify"),
                     ("POST", "/plan"), ("POST", "/apply"), ("DELETE", "")]:
            r = await c.request(m, "/api/admin/cloudflare" + p, json={} if m in ("PUT", "POST") else None)
            assert r.status_code == 401, (m, p)


async def test_not_configured_is_unknown_and_inert(monkeypatch):
    fake = use(monkeypatch, FakeCF())
    async with client() as c:
        s = (await c.get("/api/admin/cloudflare", headers=ADM)).json()
        assert s["state"] == "unknown" and s["configured"] is False and s["token"] == {"set": False, "last4": ""}
        v = await verify(c)
    assert v["state"] == "unknown" and v["checks"] == []
    assert fake.requests == []  # nothing configured: no outbound calls at all


async def test_global_api_key_never_accepted(monkeypatch):
    fake = use(monkeypatch, FakeCF())
    async with client() as c:
        r = await c.put("/api/admin/cloudflare/token", json={"token": "0123456789abcdef0123456789abcdef01234"}, headers=ADM)
    assert r.status_code == 422 and "Global API Key" in r.json()["detail"]["message"]
    assert fake.requests == [] and not await cf.get_token()


async def test_token_stored_encrypted_and_never_echoed(monkeypatch):
    use(monkeypatch, FakeCF())
    async with client() as c:
        await configure(c, token=False)
        r = await c.put("/api/admin/cloudflare/token", json={"token": TOKEN}, headers=ADM)
        assert r.status_code == 200 and TOKEN not in r.text and r.json()["token"] == {"set": True, "last4": "9Z1q"}
        s = await c.get("/api/admin/cloudflare", headers=ADM)
        assert TOKEN not in s.text and s.json()["token"]["last4"] == "9Z1q"
        v = await c.post("/api/admin/cloudflare/verify", headers=ADM)
        assert TOKEN not in v.text
    async with SessionLocal() as db:
        raw = (await db.get(Setting, cf.TOKEN_KEY)).value
        assert TOKEN not in raw and json.loads(raw).startswith("enc:")
        events = (await db.execute(select(AuditEvent))).scalars().all()
        assert all(TOKEN not in (e.detail or "") + (e.target or "") for e in events)
    assert await cf.get_token() == TOKEN


async def test_invalid_token_rejected(monkeypatch):
    use(monkeypatch, FakeCF(token_ok=False))
    async with client() as c:
        r = await c.put("/api/admin/cloudflare/token", json={"token": TOKEN}, headers=ADM)
    assert r.status_code == 422 and r.json()["detail"]["code"] == "TOKEN_INVALID" and TOKEN not in r.text
    assert not await cf.get_token()


async def test_config_validation():
    async with client() as c:
        for bad in [{"watch_hostname": "not a host"}, {"account_id": "xyz"}, {"tunnel_id": "123"}, {"origin_url": "file:///etc/passwd"},
                    {"watch_hostname": WATCH, "admin_hostname": WATCH}]:
            assert (await c.put("/api/admin/cloudflare/config", json=bad, headers=ADM)).status_code == 422, bad
        r = await c.put("/api/admin/cloudflare/config", json={"watch_hostname": "https://Watch.Example.com/"}, headers=ADM)
        assert r.status_code == 200 and r.json()["config"]["watch_hostname"] == WATCH
        assert r.json()["state"] == "configured"
        assert f"WATCH_HOST={WATCH}" in r.json()["env"] and "CLOUDFLARE_TUNNEL_TOKEN=<paste" in r.json()["env"]


async def test_verify_rate_limited(monkeypatch):
    use(monkeypatch, FakeCF())
    async with client() as c:
        await configure(c)  # the token check uses one slot of the shared budget
        codes = [(await c.post("/api/admin/cloudflare/verify", headers=ADM)).status_code for _ in range(7)]
    assert codes.count(200) == cf_limit() - 1 and codes[-1] == 429


def cf_limit() -> int:
    from app.routes import cloudflare as routes

    return routes.VERIFY_LIMIT


# --- every overall state is reachable -------------------------------------------------------------------------


async def test_state_verified(monkeypatch):
    use(monkeypatch, FakeCF())
    async with client() as c:
        await configure(c)
        v = await verify(c)
        by = {ch["id"]: ch for ch in v["checks"]}
        assert v["state"] == "verified", [(ch["id"], ch["state"], ch["detail"]) for ch in v["checks"] if ch["state"] != "ok"]
        assert by["tunnel"]["connectors"] == 1 and by["tunnel"]["connections"] == 2
        assert by["cache_static"]["state"] == "ok" and by["cache_api"]["state"] == "ok"
        assert by["admin_routing"]["state"] == "ok" and by["access_app"]["state"] == "ok"
        # the result is remembered for the panel
        assert (await c.get("/api/admin/cloudflare", headers=ADM)).json()["state"] == "verified"


async def test_state_degraded_when_admin_open(monkeypatch):
    use(monkeypatch, FakeCF(admin="open", access_apps=[]))
    async with client() as c:
        await configure(c)
        v = await verify(c)
    by = {ch["id"]: ch["state"] for ch in v["checks"]}
    assert v["state"] == "degraded" and by["admin_routing"] == "fail" and by["access_app"] == "fail"


async def test_state_degraded_on_static_cache_and_dns(monkeypatch):
    use(monkeypatch, FakeCF(static_cache="DYNAMIC", dns={WATCH: True, ADMIN: False}))
    async with client() as c:
        await configure(c)
        v = await verify(c)
    by = {ch["id"]: ch["state"] for ch in v["checks"]}
    assert v["state"] == "degraded" and by["cache_static"] == "warn" and by["dns_admin"] == "fail"


async def test_state_disconnected(monkeypatch):
    use(monkeypatch, FakeCF(public="cf_530", tunnel_status="down", connectors=0))
    async with client() as c:
        await configure(c)
        v = await verify(c)
    by = {ch["id"]: ch["state"] for ch in v["checks"]}
    assert v["state"] == "disconnected" and by["tunnel"] == "fail" and by["public_routing"] == "fail"


async def test_state_connected_when_public_check_cannot_run(monkeypatch):
    """Tunnel healthy per the API, but this server can't reach its own public hostname (egress/hairpin): the
    tunnel is connected, but we do not claim 'verified'."""
    use(monkeypatch, FakeCF(public="down"))
    async with client() as c:
        await configure(c)
        v = await verify(c)
    assert v["state"] == "connected"


async def test_state_unknown_without_token_or_network(monkeypatch):
    use(monkeypatch, FakeCF(public="down"))
    async with client() as c:
        await configure(c, token=False)
        v = await verify(c)
    by = {ch["id"]: ch["state"] for ch in v["checks"]}
    assert v["state"] == "unknown" and by["api_auth"] == "skipped" and by["tunnel"] == "skipped"
    # DNS still checked over DoH
    assert by["dns_watch"] == "ok"


async def test_manual_mode_without_token_can_verify(monkeypatch):
    """Manual mode, no API token: routing, HTTPS, Access redirect and caching still prove the setup."""
    fake = use(monkeypatch, FakeCF())
    async with client() as c:
        await configure(c, token=False, account_id="", zone_id="", tunnel_id="")
        v = await verify(c)
    assert v["state"] == "verified"
    assert not any(r.url.host == "api.cloudflare.com" for r in fake.requests)


async def test_https_failure_and_no_cloudflare(monkeypatch):
    use(monkeypatch, FakeCF(public="tls"))
    async with client() as c:
        await configure(c)
        by = {ch["id"]: ch["state"] for ch in (await verify(c))["checks"]}
    assert by["https"] == "fail"
    await rds.redis.flushall()
    use(monkeypatch, FakeCF(public="no_cf"))
    async with client() as c:
        v = await verify(c)
    by = {ch["id"]: ch["state"] for ch in v["checks"]}
    assert by["public_routing"] == "warn" and v["state"] == "degraded"


async def test_overall_states_table():
    mk = lambda **s: [{"id": k, "state": v} for k, v in s.items()]  # noqa: E731
    assert cf.overall(mk(public_routing="ok", tunnel="ok", dns_watch="ok")) == "verified"
    assert cf.overall(mk(public_routing="ok", tunnel="skipped")) == "verified"
    assert cf.overall(mk(public_routing="ok", tunnel="warn")) == "degraded"
    assert cf.overall(mk(public_routing="fail", tunnel="ok")) == "degraded"
    assert cf.overall(mk(public_routing="fail", tunnel="skipped")) == "disconnected"
    assert cf.overall(mk(public_routing="unknown", tunnel="ok")) == "connected"
    assert cf.overall(mk(public_routing="unknown", tunnel="fail")) == "disconnected"
    assert cf.overall(mk(public_routing="unknown", tunnel="skipped")) == "unknown"
    assert set(cf.OVERALL_STATES) == {"configured", "connected", "verified", "degraded", "disconnected", "unknown"}


# --- automated plan / apply (mocked only) ---------------------------------------------------------------------


async def test_plan_and_apply_requires_confirmation(monkeypatch):
    fake = use(monkeypatch, FakeCF(dns={WATCH: False, ADMIN: False}))
    async with client() as c:
        await configure(c, mode="automated")
        p = (await c.post("/api/admin/cloudflare/plan", headers=ADM)).json()
        kinds = [a["kind"] for a in p["actions"]]
        assert kinds == ["dns_create", "dns_create", "ingress_update"] and p["conflicts"] == []
        ing = p["actions"][2]["ingress"]
        assert ing[-1] == {"service": "http_status:404"} and {r.get("hostname") for r in ing[:-1]} == {WATCH, ADMIN}
        # planning changed nothing
        assert not [r for r in fake.requests if r.method in ("POST", "PUT")]
        assert (await c.post("/api/admin/cloudflare/apply", json={"plan_id": p["plan_id"]}, headers=ADM)).status_code == 422
        assert (await c.post("/api/admin/cloudflare/apply", json={"plan_id": "0" * 16, "confirm": True}, headers=ADM)).status_code == 409
        r = await c.post("/api/admin/cloudflare/apply", json={"plan_id": p["plan_id"], "confirm": True}, headers=ADM)
        assert r.status_code == 200 and all(x["ok"] for x in r.json()["results"]), r.text
    writes = [r for r in fake.requests if r.method in ("POST", "PUT")]
    assert len(writes) == 3
    dns_body = json.loads(writes[0].content)
    assert dns_body == {"type": "CNAME", "name": WATCH, "content": f"{TUN}.cfargotunnel.com", "proxied": True, "ttl": 1,
                        "comment": "Marquee (Cloudflare Tunnel)"}
    put_body = json.loads(writes[2].content)
    assert put_body["config"]["warp-routing"] == {"enabled": False}  # other settings preserved
    assert put_body["config"]["ingress"][-1] == {"service": "http_status:404"}


async def test_apply_refused_in_manual_mode_and_conflicts_reported(monkeypatch):
    use(monkeypatch, FakeCF(config_source="local", ingress=[]))
    async with client() as c:
        await configure(c)
        p = (await c.post("/api/admin/cloudflare/plan", headers=ADM)).json()
        assert p["actions"] == [] and any("managed locally" in x for x in p["conflicts"])
        r = await c.post("/api/admin/cloudflare/apply", json={"plan_id": p["plan_id"], "confirm": True}, headers=ADM)
    assert r.status_code == 409 and r.json()["detail"]["code"] == "MODE"


async def test_plan_never_overwrites_existing_routes(monkeypatch):
    use(monkeypatch, FakeCF(ingress=[{"hostname": WATCH, "service": "http://other:8000"}, {"service": "http_status:404"}]))
    async with client() as c:
        await configure(c, mode="automated")
        p = (await c.post("/api/admin/cloudflare/plan", headers=ADM)).json()
    assert any(WATCH in x and "won't change" in x for x in p["conflicts"])
    upd = [a for a in p["actions"] if a["kind"] == "ingress_update"][0]
    assert {"hostname": WATCH, "service": "http://other:8000"} in upd["ingress"]
