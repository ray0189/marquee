"""Optional Cloudflare integration: configuration, real verification checks and (opt-in) automated setup.

Cloudflare is never required. With nothing configured every function here is inert and Marquee works on a LAN or
behind any other reverse proxy exactly as before.

What this module does NOT do: start/stop containers (there is no Docker socket), write .env (the operator pastes
the lines the wizard generates), accept a Global API Key, or return/log the API token.

API endpoints used (checked against the official docs, see docs/CLOUDFLARE.md for the URLs):
  GET  /user/tokens/verify                                   token check (user-owned tokens)
  GET  /accounts/{account_id}/tokens/verify                  token check (account-owned tokens)
  GET  /accounts/{account_id}/cfd_tunnel/{tunnel_id}         tunnel status: inactive | degraded | healthy | down
  GET  /accounts/{account_id}/cfd_tunnel/{tunnel_id}/connections   connectors (each with conns[])
  GET  /accounts/{account_id}/cfd_tunnel/{tunnel_id}/configurations  remotely-managed ingress
  PUT  /accounts/{account_id}/cfd_tunnel/{tunnel_id}/configurations  (apply only, after explicit confirmation)
  GET  /zones/{zone_id}/dns_records?name.exact=<host>
  POST /zones/{zone_id}/dns_records                          (apply only, after explicit confirmation)
  GET  /accounts/{account_id}/access/apps
  DNS-over-HTTPS JSON: https://cloudflare-dns.com/dns-query?name=<host>&type=A  (fallback without a token)
"""

import asyncio
import fnmatch
import hashlib
import json
import re
import time
from typing import Literal

import httpx
from pydantic import BaseModel, Field, field_validator

from . import settings_store as store
from .http import client as _shared_client

API = "https://api.cloudflare.com/client/v4"
DOH = "https://cloudflare-dns.com/dns-query"
KEY, TOKEN_KEY, LAST_KEY = "cloudflare", "cloudflare_token", "cf:last_verify"

OVERALL_STATES = ("configured", "connected", "verified", "degraded", "disconnected", "unknown")
CHECK_STATES = ("ok", "warn", "fail", "skipped", "unknown")
CACHEABLE = {"HIT", "MISS", "EXPIRED", "REVALIDATED", "UPDATING", "STALE"}

_HOST = re.compile(r"^(?=.{1,253}$)(?!-)([a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$")
_HEX32 = re.compile(r"^[0-9a-f]{32}$")
_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_GLOBAL_KEY = re.compile(r"^[0-9a-f]{37}$")  # the legacy Global API Key format


def _client() -> httpx.AsyncClient:
    """Patched in tests with a mocked transport. Never follows redirects (the admin check depends on that)."""
    return _shared_client()


class CfConfig(BaseModel):
    enabled: bool = False
    mode: Literal["manual", "automated"] = "manual"
    watch_hostname: str = Field("", max_length=253)
    admin_hostname: str = Field("", max_length=253)
    account_id: str = Field("", max_length=32)
    tunnel_id: str = Field("", max_length=36)
    zone_id: str = Field("", max_length=32)
    origin_url: str = Field("http://web:80", max_length=200)  # how the tunnel reaches Caddy on the Docker network
    access_expected: bool = True  # the admin hostname should sit behind Cloudflare Access
    doh_fallback: bool = True  # without an API token, check DNS through Cloudflare's public DoH resolver

    @field_validator("watch_hostname", "admin_hostname")
    @classmethod
    def _host(cls, v: str) -> str:
        v = v.strip().lower().removeprefix("https://").removeprefix("http://").rstrip("/")
        if v and not _HOST.match(v):
            raise ValueError("must be a hostname such as watch.example.com")
        return v

    @field_validator("account_id", "zone_id")
    @classmethod
    def _hex(cls, v: str) -> str:
        v = v.strip().lower()
        if v and not _HEX32.match(v):
            raise ValueError("must be a 32-character Cloudflare ID")
        return v

    @field_validator("tunnel_id")
    @classmethod
    def _uuid(cls, v: str) -> str:
        v = v.strip().lower()
        if v and not _UUID.match(v):
            raise ValueError("must be the tunnel's UUID")
        return v

    @field_validator("origin_url")
    @classmethod
    def _origin(cls, v: str) -> str:
        v = v.strip().rstrip("/")
        if not re.match(r"^https?://[A-Za-z0-9.-]+(:\d{1,5})?$", v):
            raise ValueError("must look like http://web:80")
        return v


async def get_config() -> CfConfig:
    try:
        return CfConfig(**((await store.get(KEY)) or {}))
    except Exception:  # noqa: BLE001
        return CfConfig()


async def put_config(c: CfConfig) -> None:
    await store.put(KEY, c.model_dump())


async def get_token() -> str:
    return (await store.get(TOKEN_KEY)) or ""


def token_info(tok: str) -> dict:
    return {"set": bool(tok), "last4": tok[-4:] if tok else ""}


class TokenRejected(ValueError):
    pass


def check_token_format(tok: str) -> str:
    tok = tok.strip()
    if _GLOBAL_KEY.match(tok):
        raise TokenRejected("That looks like a Global API Key. Marquee never accepts one: create a scoped API token instead.")
    if not (20 <= len(tok) <= 200) or re.search(r"\s", tok):
        raise TokenRejected("That doesn't look like a Cloudflare API token.")
    return tok


def _check(id_: str, label: str, state: str, detail: str = "", **extra) -> dict:
    assert state in CHECK_STATES
    return {"id": id_, "label": label, "state": state, "detail": detail[:300], **extra}


def _cf_errors(data: dict) -> str:
    errs = data.get("errors") or []
    return "; ".join(f"{e.get('code')}: {str(e.get('message', ''))[:120]}" for e in errs[:3] if isinstance(e, dict))


async def _api(method: str, path: str, token: str, **kw) -> tuple[int, dict]:
    r = await _client().request(method, API + path, headers={"Authorization": f"Bearer {token}"}, timeout=10, **kw)
    try:
        data = r.json()
    except ValueError:
        data = {}
    return r.status_code, data if isinstance(data, dict) else {}


# --- individual checks ---------------------------------------------------------------------------------------


async def verify_token(token: str, account_id: str = "") -> dict:
    label = "API token"
    if not token:
        return _check("api_auth", label, "skipped", "No API token (manual mode). Tunnel, DNS and Access checks via the API are skipped.")
    try:
        st, data = await _api("GET", "/user/tokens/verify", token)
        if not (st == 200 and data.get("success") and (data.get("result") or {}).get("status") == "active") and account_id:
            st, data = await _api("GET", f"/accounts/{account_id}/tokens/verify", token)  # account-owned tokens
    except httpx.HTTPError as e:
        return _check("api_auth", label, "unknown", f"Couldn't reach the Cloudflare API ({type(e).__name__}).")
    status = (data.get("result") or {}).get("status")
    if st == 200 and data.get("success") and status == "active":
        exp = (data.get("result") or {}).get("expires_on")
        return _check("api_auth", label, "ok", "Token is active" + (f", expires {exp}" if exp else ""))
    return _check("api_auth", label, "fail", f"Token not accepted (HTTP {st}{', status ' + status if status else ''}). {_cf_errors(data)}".strip())


async def tunnel_status(token: str, c: CfConfig) -> dict:
    label = "Tunnel"
    if not (token and c.account_id and c.tunnel_id):
        return _check("tunnel", label, "skipped", "Needs an API token, account ID and tunnel ID. Public routing checks below still show whether the tunnel works.")
    base = f"/accounts/{c.account_id}/cfd_tunnel/{c.tunnel_id}"
    try:
        st, data = await _api("GET", base, token)
        if st != 200 or not data.get("success"):
            return _check("tunnel", label, "fail" if st in (403, 404) else "unknown", f"Couldn't read the tunnel (HTTP {st}). {_cf_errors(data)}".strip())
        t = data.get("result") or {}
        st2, conns = await _api("GET", base + "/connections", token)
    except httpx.HTTPError as e:
        return _check("tunnel", label, "unknown", f"Couldn't reach the Cloudflare API ({type(e).__name__}).")
    clients = (conns.get("result") or []) if st2 == 200 else []
    n_conns = sum(len(cl.get("conns") or []) for cl in clients)
    colos = sorted({cn.get("colo_name") for cl in clients for cn in (cl.get("conns") or []) if cn.get("colo_name")})
    status = t.get("status", "unknown")
    detail = f"Status {status}; {len(clients)} connector(s), {n_conns} connection(s)" + (f" via {', '.join(colos[:4])}" if colos else "")
    if status == "healthy" and clients:
        state = "ok"
    elif status in ("healthy", "degraded"):
        state = "warn"
    elif status in ("down", "inactive"):
        state = "fail"
    else:
        state = "unknown"
    return _check("tunnel", label, state, detail, status=status, connectors=len(clients), connections=n_conns,
                  config_src=t.get("config_src"))


async def _doh(host: str) -> dict:
    r = await _client().get(DOH, params={"name": host, "type": "A"}, headers={"accept": "application/dns-json"}, timeout=6)
    return r.json() if r.status_code == 200 else {"Status": -1}


async def dns_record(token: str, c: CfConfig, host: str, which: str) -> dict:
    id_, label = f"dns_{which}", f"DNS · {which} hostname"
    if not host:
        return _check(id_, label, "skipped", f"No {which} hostname set.")
    if token and c.zone_id:
        try:
            st, data = await _api("GET", f"/zones/{c.zone_id}/dns_records", token, params={"name.exact": host})
        except httpx.HTTPError as e:
            return _check(id_, label, "unknown", f"Couldn't reach the Cloudflare API ({type(e).__name__}).")
        if st != 200 or not data.get("success"):
            return _check(id_, label, "unknown", f"Couldn't list DNS records (HTTP {st}). {_cf_errors(data)}".strip())
        recs = [r for r in data.get("result") or [] if str(r.get("name", "")).lower() == host]
        if not recs:
            return _check(id_, label, "fail", f"No DNS record for {host}.")
        r = recs[0]
        target = f"{c.tunnel_id}.cfargotunnel.com" if c.tunnel_id else ""
        if not r.get("proxied"):
            return _check(id_, label, "fail", f"{r.get('type')} record is DNS-only (grey cloud): traffic would bypass Cloudflare.")
        if target and not (r.get("type") == "CNAME" and str(r.get("content", "")).lower() == target):
            return _check(id_, label, "warn", f"Proxied {r.get('type')} record, but it doesn't point at this tunnel ({target}).")
        return _check(id_, label, "ok", f"Proxied {r.get('type')} record" + (" → this tunnel" if target else ""))
    if not c.doh_fallback:
        return _check(id_, label, "skipped", "No API token and DNS-over-HTTPS fallback is off.")
    try:
        d = await _doh(host)
    except (httpx.HTTPError, ValueError) as e:
        return _check(id_, label, "unknown", f"DNS-over-HTTPS lookup failed ({type(e).__name__}).")
    if d.get("Status") == 3:
        return _check(id_, label, "fail", f"{host} does not exist in DNS (NXDOMAIN).")
    if d.get("Status") == 0 and d.get("Answer"):
        return _check(id_, label, "ok", "Resolves (checked over DNS-over-HTTPS; proxy status is confirmed by the routing check's cf-ray header).")
    return _check(id_, label, "unknown", "No usable DNS answer.")


async def access_app(token: str, c: CfConfig) -> dict:
    label = "Cloudflare Access app"
    if not c.admin_hostname:
        return _check("access_app", label, "skipped", "No admin hostname set.")
    if not c.access_expected:
        return _check("access_app", label, "skipped", "Access isn't expected for the admin hostname (setting).")
    if not (token and c.account_id):
        return _check("access_app", label, "skipped", "Needs an API token with Access: Apps and Policies Read. The admin routing check still tests protection.")
    try:
        st, data = await _api("GET", f"/accounts/{c.account_id}/access/apps", token, params={"per_page": 100})
    except httpx.HTTPError as e:
        return _check("access_app", label, "unknown", f"Couldn't reach the Cloudflare API ({type(e).__name__}).")
    if st != 200 or not data.get("success"):
        return _check("access_app", label, "unknown", f"Couldn't list Access applications (HTTP {st}). {_cf_errors(data)}".strip())
    host = c.admin_hostname
    for app in data.get("result") or []:
        domains = [app.get("domain") or ""] + list(app.get("self_hosted_domains") or [])
        domains += [d.get("uri", "") for d in app.get("destinations") or [] if isinstance(d, dict) and d.get("type", "public") == "public"]
        for d in domains:
            d_host = str(d).lower().split("/", 1)[0]
            if d_host and (d_host == host or fnmatch.fnmatch(host, d_host)):
                return _check("access_app", label, "ok", f"Protected by Access application “{str(app.get('name', ''))[:60]}”.")
    return _check("access_app", label, "fail", f"No Access application covers {host}.")


def _ssl_error(e: Exception) -> bool:
    s = repr(e).upper()
    return "SSL" in s or "CERTIFICATE" in s or "TLS" in s


async def public_routing(c: CfConfig) -> tuple[dict, dict, dict]:
    """GET https://<watch>/api/health through Cloudflare. Returns (routing, https, api-cache) checks."""
    lr, lh, lc = "Public hostname routing", "HTTPS", "API responses not cached"
    if not c.watch_hostname:
        s = _check("public_routing", lr, "skipped", "No watch hostname set.")
        return s, _check("https", lh, "skipped"), _check("cache_api", lc, "skipped")
    try:
        r = await _client().get(f"https://{c.watch_hostname}/api/health", timeout=10)
    except httpx.HTTPError as e:
        if _ssl_error(e):
            return (_check("public_routing", lr, "fail", "TLS handshake failed."),
                    _check("https", lh, "fail", "Certificate or TLS error on the public hostname."), _check("cache_api", lc, "unknown"))
        # No answer at all: could be the hostname, or just this server's own outbound network/DNS. Not proof
        # either way, so "unknown" (the tunnel check decides between connected and disconnected).
        why = "Timed out" if isinstance(e, httpx.TimeoutException) else f"Couldn't connect ({type(e).__name__})"
        return (_check("public_routing", lr, "unknown", f"{why} from this server."), _check("https", lh, "unknown"), _check("cache_api", lc, "unknown"))
    https = _check("https", lh, "ok", "Valid certificate.")
    ray, cache, cc = r.headers.get("cf-ray"), (r.headers.get("cf-cache-status") or "").upper(), r.headers.get("cache-control", "")
    ours = False
    try:
        ours = r.status_code == 200 and r.json().get("ok") is True
    except ValueError:
        pass
    if not ours and ray and r.status_code in (502, 503, 504, 521, 522, 523, 524, 530):
        routing = _check("public_routing", lr, "fail", f"Cloudflare answered HTTP {r.status_code}: it can't reach the tunnel or the origin.")
    elif not ours:
        routing = _check("public_routing", lr, "fail", f"Reached something, but not Marquee's API (HTTP {r.status_code})" + (" via Cloudflare." if ray else "."))
    elif not ray:
        routing = _check("public_routing", lr, "warn", "Reached Marquee, but not through Cloudflare (no cf-ray header).")
    else:
        routing = _check("public_routing", lr, "ok", "Marquee answers through Cloudflare.")
    if not ours:
        cache_api = _check("cache_api", lc, "unknown")
    elif cache == "HIT" or "no-store" not in cc:
        cache_api = _check("cache_api", lc, "fail", f"API response cacheable (cf-cache-status {cache or 'none'}, Cache-Control '{cc[:60]}').")
    else:
        cache_api = _check("cache_api", lc, "ok", f"no-store; cf-cache-status {cache or 'absent'}.")
    return routing, https, cache_api


async def admin_routing(c: CfConfig) -> dict:
    label = "Admin hostname protection"
    if not c.admin_hostname:
        return _check("admin_routing", label, "skipped", "No admin hostname set (admin stays on the local port).")
    try:
        r = await _client().get(f"https://{c.admin_hostname}/admin", timeout=10)
    except httpx.HTTPError as e:
        return _check("admin_routing", label, "fail" if not isinstance(e, httpx.TimeoutException) else "unknown", f"Couldn't connect ({type(e).__name__}).")
    loc = r.headers.get("location", "")
    if r.status_code in (301, 302, 303, 307, 308) and "cloudflareaccess.com" in loc:
        return _check("admin_routing", label, "ok", "Redirects to the Cloudflare Access sign-in.")
    if r.status_code in (401, 403) and r.headers.get("cf-ray"):
        return _check("admin_routing", label, "ok", f"Blocked at Cloudflare (HTTP {r.status_code}).")
    if r.status_code == 200:
        if c.access_expected:
            return _check("admin_routing", label, "fail", "The admin page is reachable without Cloudflare Access. Add an Access application for this hostname.")
        return _check("admin_routing", label, "warn", "Admin page reachable; protected only by the admin password.")
    return _check("admin_routing", label, "unknown", f"Unexpected answer HTTP {r.status_code}.")


async def watch_hides_admin(c: CfConfig) -> dict:
    label = "Admin API hidden on the watch hostname"
    if not c.watch_hostname:
        return _check("watch_admin_hidden", label, "skipped")
    try:
        r = await _client().get(f"https://{c.watch_hostname}/api/admin/ping", timeout=10)
    except httpx.HTTPError as e:
        return _check("watch_admin_hidden", label, "unknown", f"Couldn't connect ({type(e).__name__}).")
    if r.status_code == 404:
        return _check("watch_admin_hidden", label, "ok", "404 as expected.")
    return _check("watch_admin_hidden", label, "fail", f"Admin API answered HTTP {r.status_code} on the watch hostname. Check WATCH_HOST / ADMIN_HOST and the tunnel's ingress.")


async def origin(c: CfConfig) -> dict:
    label = "Origin connectivity"
    try:
        headers = {"Host": c.watch_hostname} if c.watch_hostname else {}
        r = await _client().get(f"{c.origin_url}/api/health", headers=headers, timeout=5)
        ok = r.status_code == 200 and r.json().get("ok") is True
    except (httpx.HTTPError, ValueError) as e:
        return _check("origin", label, "fail", f"{c.origin_url} unreachable from the API container ({type(e).__name__}).")
    return _check("origin", label, "ok" if ok else "fail", f"{c.origin_url} answered HTTP {r.status_code}.")


async def app_health() -> dict:
    from sqlalchemy import text

    from . import rds
    from .db import engine

    try:
        await rds.redis.ping()
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
    except Exception as e:  # noqa: BLE001
        return _check("app_health", "Application health", "fail", f"{type(e).__name__}")
    return _check("app_health", "Application health", "ok", "Database and Redis answer.")


async def cache_static(c: CfConfig) -> dict:
    label = "Static asset caching"
    if not c.watch_hostname:
        return _check("cache_static", label, "skipped")
    try:
        page = await _client().get(f"https://{c.watch_hostname}/", timeout=10)
        m = re.search(r'(/assets/[A-Za-z0-9._-]+\.(?:js|css))', page.text)
        if not m:
            return _check("cache_static", label, "unknown", "No hashed /assets file found in the page.")
        r = await _client().head(f"https://{c.watch_hostname}{m.group(1)}", timeout=10)
    except httpx.HTTPError as e:
        return _check("cache_static", label, "unknown", f"Couldn't fetch ({type(e).__name__}).")
    cc, cache = r.headers.get("cache-control", ""), (r.headers.get("cf-cache-status") or "").upper()
    if r.status_code != 200:
        return _check("cache_static", label, "warn", f"Asset answered HTTP {r.status_code}.")
    if "immutable" not in cc:
        return _check("cache_static", label, "warn", f"Missing immutable Cache-Control (got '{cc[:60]}').")
    if not cache:
        return _check("cache_static", label, "warn", "No cf-cache-status header: not served through Cloudflare's cache.")
    if cache not in CACHEABLE:
        return _check("cache_static", label, "warn", f"cf-cache-status {cache}: Cloudflare isn't caching static assets (check Cache Rules).")
    return _check("cache_static", label, "ok", f"immutable; cf-cache-status {cache}.")


# --- overall ---------------------------------------------------------------------------------------------------


def overall(checks: list[dict]) -> str:
    """configured / connected / verified / degraded / disconnected / unknown. Never reports healthy on missing
    evidence: 'verified' needs the public hostname to answer through Cloudflare and nothing else failing."""
    by = {ch["id"]: ch["state"] for ch in checks}
    route, tunnel = by.get("public_routing", "skipped"), by.get("tunnel", "skipped")
    if route == "ok":
        return "degraded" if any(s in ("fail", "warn") for s in by.values()) else "verified"
    if route in ("fail", "warn"):
        return "degraded" if tunnel == "ok" or route == "warn" else "disconnected"
    if tunnel == "ok":
        return "connected"
    if tunnel == "fail":
        return "disconnected"
    return "unknown"


async def verify() -> dict:
    c, token = await get_config(), await get_token()
    if not c.watch_hostname and not c.admin_hostname:
        return {"state": "unknown", "configured": False, "checks": [], "at": time.time()}
    (routing, https, cache_api), auth, tunnel, dns_w, dns_a, adm, hidden, acc, org, app, cache_st = await asyncio.gather(
        public_routing(c), verify_token(token, c.account_id), tunnel_status(token, c), dns_record(token, c, c.watch_hostname, "watch"),
        dns_record(token, c, c.admin_hostname, "admin"), admin_routing(c), watch_hides_admin(c), access_app(token, c),
        origin(c), app_health(), cache_static(c),
    )
    checks = [auth, tunnel, dns_w, dns_a, routing, https, adm, hidden, acc, org, app, cache_api, cache_st]
    out = {"state": overall(checks), "configured": True, "checks": checks, "at": time.time()}
    from . import rds

    try:
        await rds.redis.set(LAST_KEY, json.dumps(out), ex=7 * 86400)
    except Exception:  # noqa: BLE001
        pass
    return out


async def last_verify() -> dict | None:
    from . import rds

    try:
        raw = await rds.redis.get(LAST_KEY)
    except Exception:  # noqa: BLE001
        return None
    return json.loads(raw) if raw else None


def env_lines(c: CfConfig) -> str:
    """The .env lines and commands the operator runs. The API never writes .env and never sees the tunnel token."""
    w, a = c.watch_hostname or "watch.example.com", c.admin_hostname or "admin.example.com"
    lines = [
        "# --- Cloudflare Tunnel (add to .env next to compose.yaml) ---",
        "# Tunnel token: Cloudflare dashboard > Zero Trust > Networks > Tunnels > your tunnel > the eyJ... token in the install command.",
        "CLOUDFLARE_TUNNEL_TOKEN=<paste the tunnel token here>",
        "COMPOSE_PROFILES=tunnel",
        f"WATCH_HOST={w}",
        f"ADMIN_HOST={a}" if c.admin_hostname else "# ADMIN_HOST=<only if you also publish the admin panel>",
        f"PUBLIC_WATCH_URL=https://{w}",
    ]
    if c.access_expected and c.admin_hostname:
        lines += [
            "# Cloudflare Access for the admin hostname: your team name (<team>.cloudflareaccess.com) and the",
            "# application's AUD tag (Zero Trust > Access > Applications > your app > Overview).",
            "CF_ACCESS_TEAM=<your-team-name>",
            "CF_ACCESS_AUD=<application AUD tag>",
            "# ADMIN_EMAIL=<only this Access identity may use the admin panel (optional)>",
        ]
    lines += [
        "",
        "# Then, in the same folder:",
        "#   docker compose up -d",
        "#   docker compose logs cloudflared --tail 20   # look for \"Registered tunnel connection\"",
        f"# Tunnel public hostnames (dashboard, or the automated Apply): {w} -> {c.origin_url}"
        + (f", {a} -> {c.origin_url}" if c.admin_hostname else ""),
        "# Admin > Keys > Address friends use: " + f"https://{w}",
    ]
    return "\n".join(lines) + "\n"


# --- automated setup (explicit plan -> confirm -> apply) --------------------------------------------------------


class PlanError(Exception):
    pass


async def plan() -> dict:
    c, token = await get_config(), await get_token()
    if not (token and c.account_id and c.tunnel_id and c.zone_id):
        raise PlanError("Automated setup needs an API token, account ID, zone ID and tunnel ID.")
    hosts = [h for h in (c.watch_hostname, c.admin_hostname) if h]
    if not hosts:
        raise PlanError("Set the watch (and optionally admin) hostname first.")
    target = f"{c.tunnel_id}.cfargotunnel.com"
    actions, conflicts = [], []
    for h in hosts:
        st, data = await _api("GET", f"/zones/{c.zone_id}/dns_records", token, params={"name.exact": h})
        if st != 200 or not data.get("success"):
            raise PlanError(f"Couldn't list DNS records for {h} (HTTP {st}). {_cf_errors(data)}".strip())
        recs = [r for r in data.get("result") or [] if str(r.get("name", "")).lower() == h]
        if not recs:
            actions.append({"kind": "dns_create", "name": h, "type": "CNAME", "content": target, "proxied": True})
        elif not (recs[0].get("type") == "CNAME" and str(recs[0].get("content", "")).lower() == target and recs[0].get("proxied")):
            conflicts.append(f"{h}: an existing {recs[0].get('type')} record points elsewhere; Marquee won't overwrite it.")
    st, data = await _api("GET", f"/accounts/{c.account_id}/cfd_tunnel/{c.tunnel_id}/configurations", token)
    if st != 200 or not data.get("success"):
        raise PlanError(f"Couldn't read the tunnel configuration (HTTP {st}). {_cf_errors(data)}".strip())
    res = data.get("result") or {}
    if res.get("source") == "local":
        conflicts.append("This tunnel is managed locally (config.yml), so its routes can't be changed through the API. Add the hostnames to its config file.")
    else:
        config = res.get("config") or {}
        ingress = list(config.get("ingress") or [])
        rules = [r for r in ingress if r.get("hostname")]
        catch_all = [r for r in ingress if not r.get("hostname")] or [{"service": "http_status:404"}]
        have = {str(r.get("hostname")).lower(): r for r in rules}
        changed = False
        for h in hosts:
            if h not in have:
                rules.append({"hostname": h, "service": c.origin_url})
                changed = True
            elif have[h].get("service") != c.origin_url:
                conflicts.append(f"{h}: the tunnel already routes it to {str(have[h].get('service'))[:60]}; Marquee won't change it.")
        if changed:
            actions.append({"kind": "ingress_update", "ingress": rules + catch_all[-1:], "keep": {k: v for k, v in config.items() if k != "ingress"}})
    pid = hashlib.sha256(json.dumps(actions, sort_keys=True).encode()).hexdigest()[:16]
    return {"plan_id": pid, "actions": actions, "conflicts": conflicts}


async def apply(plan_id: str) -> dict:
    p = await plan()
    if p["plan_id"] != plan_id:
        raise PlanError("The Cloudflare configuration changed since you reviewed the plan. Review it again.")
    c, token = await get_config(), await get_token()
    results = []
    for a in p["actions"]:
        if a["kind"] == "dns_create":
            st, data = await _api("POST", f"/zones/{c.zone_id}/dns_records", token, json={
                "type": "CNAME", "name": a["name"], "content": a["content"], "proxied": True, "ttl": 1, "comment": "Marquee (Cloudflare Tunnel)",
            })
            results.append({"action": f"DNS {a['name']}", "ok": st == 200 and bool(data.get("success")), "detail": _cf_errors(data) or f"HTTP {st}"})
        elif a["kind"] == "ingress_update":
            st, data = await _api("PUT", f"/accounts/{c.account_id}/cfd_tunnel/{c.tunnel_id}/configurations", token,
                                  json={"config": {**a["keep"], "ingress": a["ingress"]}})
            results.append({"action": "Tunnel routes", "ok": st == 200 and bool(data.get("success")), "detail": _cf_errors(data) or f"HTTP {st}"})
    return {"results": results, "conflicts": p["conflicts"]}
