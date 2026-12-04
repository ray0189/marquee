"""Tiny Redis-backed metrics: named counters and per-route-group response times.

Everything here is best-effort and bounded:
* counters: at most MAX_COUNTERS distinct names (new names past the cap are dropped), each kept as a running total
  plus hourly buckets that expire after 26 h (so "last 24 h" can be summed);
* response times: one capped list of the last SAMPLES durations per route group, and route groups come from the
  FastAPI route template (a finite set), never from the raw URL, so random 404 paths can't create keys.

Nothing in here may raise into a request: Redis being down just means no metrics.

Usage from other modules (the playback layer):

    from . import metrics
    await metrics.incr("playback.failure")
    await metrics.incr("playback.recovered")
"""

import logging
import re
import time

log = logging.getLogger("marquee.metrics")

MAX_COUNTERS = 64
SAMPLES = 200
HOUR_TTL = 26 * 3600
_NAME = re.compile(r"[^a-z0-9_.-]")
TOTALS = "metrics:counters"
GROUPS = "metrics:rt:groups"
MAX_GROUPS = 40


def _r():
    # Looked up at call time so tests that swap app.rds.redis (fakeredis) are honoured.
    from . import rds

    return rds.redis


def clean(name: str) -> str:
    return _NAME.sub("_", name.lower())[:48]


async def incr(name: str, by: int = 1) -> None:
    """Count an event. Never raises."""
    n = clean(name)
    if not n:
        return
    try:
        r = _r()
        if not await r.hexists(TOTALS, n) and await r.hlen(TOTALS) >= MAX_COUNTERS:
            return
        hour = time.strftime("%Y%m%d%H", time.gmtime())
        async with r.pipeline(transaction=False) as p:
            p.hincrby(TOTALS, n, by)
            p.hincrby(f"metrics:h:{hour}", n, by)
            p.expire(f"metrics:h:{hour}", HOUR_TTL)
            await p.execute()
    except Exception:  # noqa: BLE001
        log.debug("metrics.incr failed", exc_info=True)


async def counters() -> dict:
    """{name: {"total": n, "last_24h": n}} for every counter seen."""
    try:
        r = _r()
        totals = await r.hgetall(TOTALS)
        now = time.time()
        hours = [time.strftime("%Y%m%d%H", time.gmtime(now - i * 3600)) for i in range(24)]
        day: dict[str, int] = {}
        for h in hours:
            for k, v in (await r.hgetall(f"metrics:h:{h}")).items():
                day[k] = day.get(k, 0) + int(v)
        return {k: {"total": int(v), "last_24h": day.get(k, 0)} for k, v in sorted(totals.items())}
    except Exception:  # noqa: BLE001
        return {}


_MOUNTS = {"admin", "setup", "cloudflare"}  # router prefixes (not part of a route's own template)


def route_group(path_template: str | None, path: str = "") -> str:
    """Route group for a request: '/api/meta/{media_type}/{tmdb_id}' -> 'meta', '/api/admin/links/{id}' ->
    'admin.links', '/api/admin/cloudflare/verify' -> 'admin.cloudflare'. Only computed for requests that matched a
    route; every segment used must be a router prefix or a static segment of the matched route's template, so the
    set of groups is finite whatever URLs clients send. Unmatched requests (404s) share one group."""
    if not path_template:
        return "unmatched"
    static = {p for p in path_template.split("/") if p and not p.startswith("{")}
    segs = [p for p in (path or path_template).split("/") if p]
    if segs and segs[0] == "api":
        segs = segs[1:]
    ok = lambda seg: seg in static or seg in _MOUNTS  # noqa: E731
    if not segs:
        return "root"
    if not ok(segs[0]):
        return "other"
    if segs[0] == "admin" and len(segs) > 1:
        return clean(f"admin.{segs[1]}") if ok(segs[1]) else "admin.other"
    return clean(segs[0])


async def observe(group: str, ms: float) -> None:
    try:
        r = _r()
        if not await r.sismember(GROUPS, group):
            if await r.scard(GROUPS) >= MAX_GROUPS:
                group = "other"
            await r.sadd(GROUPS, group)
        key = f"metrics:rt:{group}"
        async with r.pipeline(transaction=False) as p:
            p.lpush(key, round(ms, 1))
            p.ltrim(key, 0, SAMPLES - 1)
            p.expire(key, 7 * 86400)
            await p.execute()
    except Exception:  # noqa: BLE001
        log.debug("metrics.observe failed", exc_info=True)


def _pct(sorted_vals: list[float], q: float) -> float:
    if not sorted_vals:
        return 0.0
    i = min(len(sorted_vals) - 1, max(0, int(round(q * (len(sorted_vals) - 1)))))
    return sorted_vals[i]


async def response_times() -> dict:
    """{group: {"count": n, "p50_ms": x, "p95_ms": y, "max_ms": z}} over the last SAMPLES requests of each group."""
    out = {}
    try:
        r = _r()
        for g in sorted(await r.smembers(GROUPS)):
            vals = sorted(float(v) for v in await r.lrange(f"metrics:rt:{g}", 0, -1))
            if vals:
                out[g] = {"count": len(vals), "p50_ms": _pct(vals, 0.5), "p95_ms": _pct(vals, 0.95), "max_ms": vals[-1]}
    except Exception:  # noqa: BLE001
        return {}
    return out


# Streaming endpoints: the time to first byte is measured (call_next returns when headers are ready), which is the
# number that matters for them. Health checks are skipped: Docker polls them every 10 s and they'd drown the rest.
SKIP = ("/api/health",)


def install(app) -> None:
    @app.middleware("http")
    async def _timing(request, call_next):
        path = request.url.path
        if not path.startswith("/api/") or path in SKIP:
            return await call_next(request)
        t0 = time.perf_counter()
        resp = await call_next(request)
        route = request.scope.get("route")
        await observe(route_group(getattr(route, "path", None), path), (time.perf_counter() - t0) * 1000)
        return resp
