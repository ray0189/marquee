"""Installation mode: normal, or one of the migration modes that stop this server from serving or writing.

  frozen       source during a migration: the final snapshot is being taken/transferred. Viewers get 503,
               admin changes are refused except backup/migration actions, the worker pauses.
  standby      destination before activation: it holds (or will hold) a copy of the data but must not serve it
               while the source is still live.
  deactivated  source after handover: never serves or writes again until an operator runs
               `python -m app.cli reactivate --i-understand`. Survives reboots (database + /data file).

The mode is stored in app_state (never in a backup, so a migration package can't carry it across), mirrored to
/data/maintenance.json (fail-safe: if either says "deactivated" this server stays deactivated) and cached in Redis
and in-process for a couple of seconds.
"""

import json
import time
import uuid
from datetime import datetime, timezone

from fastapi import Request
from fastapi.responses import JSONResponse

from .db import SessionLocal
from .localdata import data_dir, read_json, write_json
from .ops_models import AppState

MODES = ("normal", "frozen", "standby", "deactivated")
MESSAGES = {
    "frozen": "This server is moving to a new home. It will be back in a few minutes.",
    "standby": "This server isn't active yet.",
    "deactivated": "This server has moved. Use your invite link again, or ask the owner for the new address.",
}
ADMIN_WRITES_ALLOWED = ("/api/admin/migration", "/api/admin/backup")
_cache: dict = {"at": 0.0, "value": None}
_TTL = 2.0


def _file():
    return data_dir() / "maintenance.json"


async def _db_get(key: str) -> str | None:
    async with SessionLocal() as s:
        row = await s.get(AppState, key)
        return row.value if row else None


async def _db_put(key: str, value: str) -> None:
    async with SessionLocal() as s:
        row = await s.get(AppState, key)
        if row:
            row.value = value
        else:
            s.add(AppState(key=key, value=value))
        await s.commit()


async def get_mode(fresh: bool = False) -> dict:
    now = time.monotonic()
    if not fresh and _cache["value"] and now - _cache["at"] < _TTL:
        return _cache["value"]
    val = None
    if not fresh:
        try:
            from .rds import redis

            raw = await redis.get("maint:mode")
            val = json.loads(raw) if raw else None
        except Exception:  # noqa: BLE001
            val = None
    if val is None:
        raw = await _db_get("mode")
        val = json.loads(raw) if raw else {"mode": "normal"}
        f = read_json(_file())
        if f and f.get("mode") == "deactivated" and val.get("mode") != "deactivated":
            val = f  # the file outlives a database restored from elsewhere: stay deactivated
        try:
            from .rds import redis

            await redis.set("maint:mode", json.dumps(val), ex=30)
        except Exception:  # noqa: BLE001
            pass
    _cache.update(at=now, value=val)
    return val


async def mode() -> str:
    return (await get_mode()).get("mode", "normal")


async def set_mode(new: str, reason: str = "", migration_id: str = "", actor: str = "system") -> dict:
    if new not in MODES:
        raise ValueError(new)
    val = {"mode": new, "reason": reason[:300], "migration_id": migration_id,
           "since": datetime.now(timezone.utc).isoformat()}
    await _db_put("mode", json.dumps(val))
    if new == "normal":
        _file().unlink(missing_ok=True)
    else:
        write_json(_file(), val)
    try:
        from .rds import redis

        await redis.set("maint:mode", json.dumps(val), ex=30)
    except Exception:  # noqa: BLE001
        pass
    _cache.update(at=time.monotonic(), value=val)
    from . import audit

    await audit.record("maintenance_mode", target=new, actor=actor, detail=f"{reason} {migration_id}".strip())
    return val


async def worker_paused() -> bool:
    return await mode() != "normal"


async def instance_id() -> str:
    """Random per-installation id (not in backups), so two servers can tell each other apart."""
    v = await _db_get("instance_id")
    if v:
        return json.loads(v)
    new = uuid.uuid4().hex
    await _db_put("instance_id", json.dumps(new))
    return new


async def health_info() -> dict:
    try:
        return {"mode": await mode(), "instance": (await instance_id())[:16]}
    except Exception:  # noqa: BLE001  (health must still answer when the database is briefly away)
        return {}


async def middleware(request: Request, call_next):
    path = request.url.path
    if not path.startswith("/api/") or path == "/api/health" or path.startswith("/api/admin/migration/peer/"):
        return await call_next(request)
    try:
        m = await get_mode()
    except Exception:  # noqa: BLE001  (database down: let the route report its own error)
        return await call_next(request)
    if m.get("mode", "normal") == "normal":
        return await call_next(request)
    if path.startswith("/api/admin"):
        if request.method in ("GET", "HEAD", "OPTIONS") or path.startswith(ADMIN_WRITES_ALLOWED):
            return await call_next(request)
        return JSONResponse(status_code=503, content={"detail": {
            "code": "MAINTENANCE", "mode": m["mode"],
            "message": f"This server is in {m['mode']} mode (migration). Only backup and migration actions are allowed."}})
    return JSONResponse(status_code=503, headers={"Retry-After": "120"}, content={"detail": {
        "code": "MAINTENANCE", "mode": m["mode"], "message": MESSAGES[m["mode"]]}})
