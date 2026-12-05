"""Lightweight server monitoring for the admin panel. No Docker socket, no agents, no extra services.

Reads /proc and cgroup v2 files of the API container itself (CPU, memory, network), statvfs for disks, and asks
PostgreSQL, Redis, Meilisearch, the worker heartbeat and the provider how they are. Every probe degrades to
{"status": "unavailable"} when its source isn't there (macOS, cgroup v1, a service down); nothing here raises.

Paths are injectable (function arguments, or MONITOR_PROC_ROOT / MONITOR_CGROUP_ROOT / MONITOR_DISK_PATHS) so
the parsers can be tested with fake files.
"""

import asyncio
import json
import logging
import os
import time

from . import metrics
from .config import cfg
from .http import client

log = logging.getLogger("marquee.monitor")

PROC = os.environ.get("MONITOR_PROC_ROOT", "/proc")
CGROUP = os.environ.get("MONITOR_CGROUP_ROOT", "/sys/fs/cgroup")
# The api container mounts the app volume at /data. The backup folder is mounted only in the backup sidecar; mount
# it read-only into api and list it here (e.g. MONITOR_DISK_PATHS=/data,/backups) to see its free space too.
DISK_PATHS = [p for p in os.environ.get("MONITOR_DISK_PATHS", "/data").split(",") if p.strip()]
HEARTBEAT_KEY = "worker:heartbeat"
HEARTBEAT_STALE_S = 180

UNAVAILABLE = {"status": "unavailable"}


def _read(path: str) -> str | None:
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return None


# --- raw readers (pure, testable) ---------------------------------------------------------------------------


def read_proc_cpu(proc: str = PROC) -> tuple[int, int] | None:
    """(total jiffies, idle+iowait jiffies) from /proc/stat."""
    raw = _read(os.path.join(proc, "stat"))
    if not raw:
        return None
    for line in raw.splitlines():
        if line.startswith("cpu "):
            vals = [int(x) for x in line.split()[1:]]
            idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
            return sum(vals[:8]), idle
    return None


def read_cgroup_cpu(cg: str = CGROUP) -> dict | None:
    """cgroup v2: cumulative usage_usec plus the CPU limit (cpus) from cpu.max ("max" = no limit)."""
    stat = _read(os.path.join(cg, "cpu.stat"))
    if not stat:
        return None
    usage = None
    for line in stat.splitlines():
        k, _, v = line.partition(" ")
        if k == "usage_usec":
            usage = int(v)
    if usage is None:
        return None
    limit = None
    mx = _read(os.path.join(cg, "cpu.max"))
    if mx:
        quota, _, period = mx.strip().partition(" ")
        if quota != "max" and period:
            limit = int(quota) / int(period)
    return {"usage_usec": usage, "limit_cpus": limit}


def read_meminfo(proc: str = PROC) -> dict | None:
    raw = _read(os.path.join(proc, "meminfo"))
    if not raw:
        return None
    vals = {}
    for line in raw.splitlines():
        k, _, rest = line.partition(":")
        parts = rest.split()
        if parts and parts[0].isdigit():
            vals[k] = int(parts[0]) * 1024
    if "MemTotal" not in vals:
        return None
    avail = vals.get("MemAvailable", vals.get("MemFree", 0))
    return {"total_bytes": vals["MemTotal"], "available_bytes": avail, "used_bytes": vals["MemTotal"] - avail}


def read_cgroup_memory(cg: str = CGROUP) -> dict | None:
    cur = _read(os.path.join(cg, "memory.current"))
    if cur is None or not cur.strip().isdigit():
        return None
    mx = (_read(os.path.join(cg, "memory.max")) or "max").strip()
    return {"used_bytes": int(cur.strip()), "limit_bytes": int(mx) if mx.isdigit() else None}


def read_net(proc: str = PROC) -> dict[str, tuple[int, int]] | None:
    """{iface: (rx_bytes, tx_bytes)} from /proc/net/dev, loopback excluded."""
    raw = _read(os.path.join(proc, "net", "dev"))
    if not raw:
        return None
    out = {}
    for line in raw.splitlines()[2:]:
        name, _, rest = line.partition(":")
        name, cols = name.strip(), rest.split()
        if name and name != "lo" and len(cols) >= 9:
            out[name] = (int(cols[0]), int(cols[8]))
    return out


def disk(paths: list[str] | None = None) -> list[dict]:
    out = []
    for p in paths if paths is not None else DISK_PATHS:
        try:
            st = os.statvfs(p)
        except (OSError, AttributeError):
            out.append({"path": p, "status": "unavailable"})
            continue
        total, free = st.f_blocks * st.f_frsize, st.f_bavail * st.f_frsize
        used_pct = round(100 * (total - free) / total, 1) if total else 0.0
        out.append({"path": p, "status": "ok" if used_pct < 90 else "degraded", "total_bytes": total, "free_bytes": free, "used_pct": used_pct})
    return out


# --- sampled system stats (CPU and network need two readings) ------------------------------------------------

_last: dict = {}


def _sample(proc: str, cg: str) -> dict:
    return {"t": time.monotonic(), "cpu": read_proc_cpu(proc), "cg": read_cgroup_cpu(cg), "net": read_net(proc)}


async def system(proc: str | None = None, cg: str | None = None, min_gap: float = 0.25) -> dict:
    """CPU %, memory, network rates. Uses the previous call's sample when it is recent (the panel polls), otherwise
    takes two samples min_gap apart."""
    proc, cg = proc or PROC, cg or CGROUP
    key = (proc, cg)
    prev = _last.get(key)
    if not prev or not (min_gap <= time.monotonic() - prev["t"] <= 300):
        prev = _sample(proc, cg)
        await asyncio.sleep(min_gap)
    cur = _sample(proc, cg)
    _last[key] = cur
    dt = max(cur["t"] - prev["t"], 1e-6)

    cpu: dict = {"status": "unavailable"}
    try:
        cpu["load_avg"] = [round(x, 2) for x in os.getloadavg()]
        cpu["status"] = "ok"
    except (OSError, AttributeError):
        pass
    cpu["cores"] = os.cpu_count()
    if prev["cpu"] and cur["cpu"]:
        dtot, didle = cur["cpu"][0] - prev["cpu"][0], cur["cpu"][1] - prev["cpu"][1]
        if dtot > 0:
            cpu["host_pct"] = round(100 * (1 - didle / dtot), 1)
            cpu["status"] = "ok"
    if prev["cg"] and cur["cg"]:
        limit = cur["cg"]["limit_cpus"] or (os.cpu_count() or 1)
        used = (cur["cg"]["usage_usec"] - prev["cg"]["usage_usec"]) / 1e6 / dt
        cpu["container_pct"] = round(100 * used / limit, 1)
        cpu["container_limit_cpus"] = cur["cg"]["limit_cpus"]
        cpu["status"] = "ok"

    mem: dict = {"status": "unavailable"}
    host = read_meminfo(proc)
    if host:
        mem.update(status="ok", host=host)
    cgm = read_cgroup_memory(cg)
    if cgm:
        mem.update(status="ok", container=cgm)
        if cgm["limit_bytes"] and cgm["used_bytes"] / cgm["limit_bytes"] > 0.9:
            mem["status"] = "degraded"

    net: dict = {"status": "unavailable"}
    if prev["net"] is not None and cur["net"] is not None:
        rx = sum(v[0] for v in cur["net"].values()) - sum(v[0] for v in prev["net"].values())
        tx = sum(v[1] for v in cur["net"].values()) - sum(v[1] for v in prev["net"].values())
        net = {"status": "ok", "rx_bytes_per_s": max(0, round(rx / dt)), "tx_bytes_per_s": max(0, round(tx / dt)),
               "interfaces": sorted(cur["net"])}
    return {"cpu": cpu, "memory": mem, "network": net}


# --- services ----------------------------------------------------------------------------------------------


async def postgres() -> dict:
    from sqlalchemy import text

    from .db import engine

    t0 = time.perf_counter()
    async with engine.connect() as c:
        await c.execute(text("SELECT 1"))
        out: dict = {"status": "ok", "latency_ms": round((time.perf_counter() - t0) * 1000, 1), "dialect": c.dialect.name}
        if c.dialect.name == "postgresql":
            out["connections"] = (await c.execute(text("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()"))).scalar_one()
            out["max_connections"] = int((await c.execute(text("SHOW max_connections"))).scalar_one())
            out["size_bytes"] = (await c.execute(text("SELECT pg_database_size(current_database())"))).scalar_one()
    pool = engine.pool
    if hasattr(pool, "checkedout"):
        out["pool"] = {"checked_out": pool.checkedout(), "size": pool.size() if hasattr(pool, "size") else None}
    return out


async def redis_health() -> dict:
    from . import rds

    r = rds.redis
    t0 = time.perf_counter()
    await r.ping()
    out: dict = {"status": "ok", "latency_ms": round((time.perf_counter() - t0) * 1000, 1)}
    try:
        info = await r.info()
        out["used_memory_bytes"] = int(info.get("used_memory", 0)) or None
        out["maxmemory_bytes"] = int(info.get("maxmemory", 0)) or None
        out["maxmemory_policy"] = info.get("maxmemory_policy")
        out["evicted_keys"] = int(info.get("evicted_keys", 0))
        if out["used_memory_bytes"] and out["maxmemory_bytes"] and out["used_memory_bytes"] / out["maxmemory_bytes"] > 0.95:
            out["status"] = "degraded"
    except Exception:  # noqa: BLE001  (INFO disabled or not supported)
        pass
    return out


async def meili() -> dict:
    from .search import _h

    c = client()
    t0 = time.perf_counter()
    r = await c.get(f"{cfg.meili_url}/health", timeout=3)
    latency = round((time.perf_counter() - t0) * 1000, 1)
    if r.status_code != 200 or r.json().get("status") != "available":
        return {"status": "down", "latency_ms": latency, "http_status": r.status_code}
    out: dict = {"status": "ok", "latency_ms": latency}
    s = await c.get(f"{cfg.meili_url}/stats", headers=_h(), timeout=3)
    if s.status_code == 200:
        st = s.json()
        out["database_size_bytes"] = st.get("databaseSize")
        out["documents"] = {k: v.get("numberOfDocuments") for k, v in (st.get("indexes") or {}).items()}
    return out


async def worker() -> dict:
    from . import rds

    raw = await rds.redis.get(HEARTBEAT_KEY)
    if not raw:
        return {"status": "unknown", "detail": "no heartbeat yet (worker not started, or an older worker version)"}
    hb = json.loads(raw)
    age = time.time() - float(hb.get("at", 0))
    out = {"status": "ok" if age < HEARTBEAT_STALE_S else "down", "heartbeat_age_s": round(age, 1), **{k: v for k, v in hb.items() if k != "at"}}
    if out["status"] == "ok" and any(l.get("last_error") for l in (hb.get("loops") or {}).values()):
        out["status"] = "degraded"
    return out


async def provider_health() -> dict:
    """Health of every configured provider from the provider layer's own records (circuit breaker + the last
    health check). Makes no outbound calls, so the Monitor tab's polling never spends provider quota.
    Shape: {"status": ok|degraded|down|unconfigured, "providers": [{"name", "status", ...}]}. No keys or e-mails."""
    from .providers import registry, resilience

    out = []
    for p in await registry.configured():
        br = await resilience.breaker_state(p.name)
        last = await resilience.last_health(p.name) or {}
        if br.get("open"):
            st = "down"
        elif br.get("fails") or last.get("ok") is False:
            st = "degraded"
        else:
            st = "ok" if last.get("ok") else "unknown"
        out.append({"name": p.name, "label": p.label, "status": st, "breaker": br, "last_ms": last.get("ms"),
                    "last_check": last.get("at"), "last_error": None if last.get("ok", True) else last.get("code")})
    if not out:
        return {"status": "unconfigured", "providers": []}
    sts = {x["status"] for x in out}
    overall = "ok" if sts <= {"ok", "unknown"} else ("down" if sts == {"down"} else "degraded")
    return {"status": overall, "providers": out}


async def _safe(coro, timeout: float = 5.0) -> dict:
    try:
        return await asyncio.wait_for(coro, timeout)
    except asyncio.TimeoutError:
        return {"status": "down", "error": "timeout"}
    except Exception as e:  # noqa: BLE001
        return {"status": "unavailable", "error": type(e).__name__}


async def snapshot(proc: str | None = None, cg: str | None = None, disk_paths: list[str] | None = None) -> dict:
    sysinfo, pg, rd, ms, wk, pv, counters, rt = await asyncio.gather(
        _safe(system(proc, cg)), _safe(postgres()), _safe(redis_health()), _safe(meili()), _safe(worker()),
        _safe(provider_health(), 10), metrics.counters(), metrics.response_times(),
    )
    playback = {k.removeprefix("playback."): v for k, v in counters.items() if k.startswith("playback.")}
    return {
        "at": time.time(),
        "system": {**({"cpu": UNAVAILABLE, "memory": UNAVAILABLE, "network": UNAVAILABLE} if "cpu" not in sysinfo else sysinfo),
                   "storage": disk(disk_paths)},
        "services": {"postgres": pg, "redis": rd, "meilisearch": ms, "worker": wk, "provider": pv},
        "api": {"response_times": rt},
        "playback": {"counters": playback},
        "counters": counters,
    }
