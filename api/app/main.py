import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from . import http, torbox
from .providers.errors import ProviderError
from .db import init_db
from .rds import redis
from .security import COOKIE, MAX_AGE, is_https
from . import logsafe

logsafe.install()
from .routes import admin, backup, migration as migration_routes, playback_api, providers_admin, setup, watch
from .routes import cloudflare as cloudflare_routes, ops
from . import maintenance, metrics

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    _warn_weak_defaults()
    yield
    await http.close()
    await redis.aclose()


def _warn_weak_defaults() -> None:
    import os

    log = logging.getLogger("marquee")
    if "marquee:marquee@" in os.environ.get("DATABASE_URL", ""):
        log.warning("POSTGRES_PASSWORD is the built-in default. The database is only reachable on the internal Docker "
                    "network, but set your own value on a real server (see docs/SECURITY.md).")
    if os.environ.get("MEILI_MASTER_KEY", "") == "marquee-internal-meili-key":
        log.warning("MEILI_MASTER_KEY is the built-in default; set your own (see docs/SECURITY.md).")


app = FastAPI(title="Marquee", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
app.include_router(watch.router, prefix="/api")
app.include_router(playback_api.router, prefix="/api")
app.include_router(setup.router, prefix="/api/admin/setup")
app.include_router(providers_admin.router, prefix="/api/admin/providers")
app.include_router(admin.router, prefix="/api/admin")
app.include_router(ops.router, prefix="/api/admin")
app.include_router(cloudflare_routes.router, prefix="/api/admin/cloudflare")
app.include_router(ops.viewer, prefix="/api")
app.include_router(backup.router, prefix="/api/admin/backup")
app.include_router(migration_routes.peer_router, prefix="/api/admin/migration/peer")
app.include_router(migration_routes.admin_router, prefix="/api/admin/migration")
# Migration modes (frozen / standby / deactivated) refuse viewer traffic and admin writes with a clear 503.
app.middleware("http")(maintenance.middleware)


@app.get("/api/health")
async def health():
    await redis.ping()
    # mode + instance let a migration check that the public address reaches the new server, not the old one.
    return {"ok": True, **await maintenance.health_info()}


@app.middleware("http")
async def headers(request: Request, call_next):
    resp = await call_next(request)
    resp.headers["X-Robots-Tag"] = "noindex, nofollow"
    resp.headers.setdefault("Cache-Control", "no-store")
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    renewed = getattr(request.state, "mq_renewed", None)
    if renewed:
        # Session renewal: the browser gets the fresh token as a cookie and (for devices that drop cookies) in a
        # header the app stores in place of the old one.
        resp.set_cookie(COOKIE, renewed, max_age=MAX_AGE, httponly=True, samesite="lax", secure=is_https(request), path="/")
        resp.headers["X-MQ-Session-Renewed"] = renewed
    return resp


@app.exception_handler(torbox.TorBoxError)
async def torbox_error(request: Request, exc: torbox.TorBoxError):
    if isinstance(exc, torbox.TorBoxRateLimited):
        return JSONResponse(status_code=429, content={"detail": {"code": exc.code, "message": "Busy right now, try again in a moment."}})
    if isinstance(exc, torbox.TorBoxAuthError):
        return JSONResponse(status_code=503, content={"detail": {"code": exc.code, "message": "The server's TorBox key isn't working. Tell the owner."}})
    return JSONResponse(status_code=502, content={"detail": {"code": exc.code, "message": exc.detail or "TorBox returned an error."}})


@app.exception_handler(ProviderError)
async def provider_error(request: Request, exc: ProviderError):
    """Every other provider (TorBox keeps its handler above: the more specific class wins)."""
    label = _provider_label(exc.provider)
    if exc.kind == "rate_limited":
        return JSONResponse(status_code=429, content={"detail": {"code": exc.code, "message": "Busy right now, try again in a moment."}})
    if exc.kind == "auth":
        return JSONResponse(status_code=503, content={"detail": {"code": exc.code, "message": f"The server's {label} key isn't working. Tell the owner."}})
    if exc.kind == "not_cached":
        return JSONResponse(status_code=409, content={"detail": {"code": "NOT_CACHED", "message": f"This source isn't cached on {label}. Pick another one."}})
    if exc.kind == "quota":
        return JSONResponse(status_code=503, content={"detail": {"code": exc.code, "message": f"The {label} account has hit a limit. Try another source or later."}})
    if exc.kind == "not_found":
        return JSONResponse(status_code=404, content={"detail": {"code": exc.code, "message": exc.detail or f"{label} doesn't have that file."}})
    if exc.kind == "unsupported":
        return JSONResponse(status_code=409, content={"detail": {"code": exc.code, "message": f"{label} can't do that. Try another source."}})
    return JSONResponse(status_code=502, content={"detail": {"code": exc.code, "message": exc.detail or f"{label} returned an error."}})


def _provider_label(name: str) -> str:
    from .providers import registry

    try:
        return registry.get(name).label
    except KeyError:
        return "provider"


metrics.install(app)  # per-route-group response times for the admin Monitor tab (bounded keys)
