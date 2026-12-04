"""Creating backups, where they go (local volume, mounted NAS path, S3-compatible), retention and the schedule.

Settings (in the settings table; secrets encrypted with settings_store secret=True and never returned):
  backup_config           JSON, see BackupConfig
  backup_password         the password scheduled backups are sealed with
  backup_s3_secret        the S3 secret access key
Every backup is first written to <data>/backups (the appdata volume); a NAS or S3 target receives a copy.
"""

import asyncio
import json
import logging
import os
import re
import shutil
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field
from sqlalchemy import select, text

from . import audit, settings_store as store
from .backup_crypto import BackupError, KeySpec, Writer, file_sha256
from .backup_data import write_payload
from .config import cfg
from .db import SessionLocal, engine
from .localdata import data_dir, sub, write_json
from .models import iso, utcnow
from .ops_models import AppState, BackupRun
from .s3sig import S3, S3Error
from .version import APP_VERSION, SCHEMA_VERSION

log = logging.getLogger("marquee.backup")

NAME_RE = re.compile(r"^marquee-\d{8}T\d{6}Z-(manual|scheduled|pre-restore|migration)-[0-9a-f]{6}\.mqbk$")
# A NAS path must be a mount inside one of these (add the mount in compose.override.yaml; see BACKUP-RESTORE.md).
NAS_ROOTS = tuple(p for p in os.environ.get("MARQUEE_BACKUP_ROOTS", "/backups:/mnt:/media:/nas").split(":") if p)
RECOVERY_KEEP = 5


class S3Config(BaseModel):
    endpoint: str = Field("", max_length=300)
    region: str = Field("auto", max_length=40)
    bucket: str = Field("", max_length=63, pattern=r"^$|^[a-z0-9][a-z0-9.\-]{1,61}[a-z0-9]$")
    prefix: str = Field("marquee/", max_length=200)
    addressing: Literal["path", "virtual"] = "path"
    access_key_id: str = Field("", max_length=200)


class Schedule(BaseModel):
    enabled: bool = False
    interval_hours: int = Field(24, ge=1, le=24 * 30)
    retention: int = Field(14, ge=1, le=365)  # scheduled backups kept per target
    target: Literal["local", "nas", "s3"] = "local"


class BackupConfig(BaseModel):
    schedule: Schedule = Schedule()
    nas_path: str = Field("", max_length=300)
    s3: S3Config = S3Config()


async def get_config() -> BackupConfig:
    try:
        return BackupConfig(**((await store.get("backup_config")) or {}))
    except Exception:  # noqa: BLE001
        return BackupConfig()


def local_dir() -> Path:
    return sub("backups")


def nas_dir(path: str) -> Path:
    p = Path(path)
    if not p.is_absolute():
        raise BackupError("NAS_PATH", "The NAS path must be absolute.")
    real = Path(os.path.realpath(p))
    if not any(real == Path(r) or Path(r) in real.parents for r in NAS_ROOTS):
        raise BackupError("NAS_PATH", f"Mount the NAS share under one of {', '.join(NAS_ROOTS)} (see docs/BACKUP-RESTORE.md).")
    if not real.is_dir() or not os.access(real, os.W_OK):
        raise BackupError("NAS_PATH", "The NAS path does not exist in the container or is not writable.")
    return real


async def s3_client(conf: BackupConfig | None = None) -> S3:
    conf = conf or await get_config()
    secret = await store.get("backup_s3_secret")
    s = conf.s3
    if not (s.endpoint and s.bucket and s.access_key_id and secret):
        raise BackupError("S3_CONFIG", "S3 target is not fully configured.")
    try:
        return S3(s.endpoint, s.region, s.bucket, s.access_key_id, secret, s.addressing, s.prefix)
    except S3Error as e:
        raise BackupError("S3_CONFIG", str(e)) from e


# --- remote targets -------------------------------------------------------------------------------------------


async def copy_to(target: str, src: Path, conf: BackupConfig) -> None:
    if target == "local":
        return
    if target == "nas":
        dst = nas_dir(conf.nas_path)
        tmp = dst / f".{src.name}.part"
        await asyncio.to_thread(shutil.copyfile, src, tmp)
        os.replace(tmp, dst / src.name)
        for side in (src.with_suffix(".json"),):
            if side.exists():
                await asyncio.to_thread(shutil.copyfile, side, dst / side.name)
        return
    if target == "s3":
        s3 = await s3_client(conf)
        await s3.put_file(src.name, src)
        side = src.with_suffix(".json")
        if side.exists():
            await s3.put_file(side.name, side)
        return
    raise BackupError("TARGET", "Unknown target.")


async def list_target(target: str, conf: BackupConfig | None = None) -> list[dict]:
    conf = conf or await get_config()
    if target == "local":
        d = local_dir()
        return [{"name": p.name, "size": p.stat().st_size, "modified": datetime.fromtimestamp(p.stat().st_mtime, timezone.utc).isoformat()}
                for p in sorted(d.iterdir()) if NAME_RE.match(p.name)]
    if target == "nas":
        d = nas_dir(conf.nas_path)
        return [{"name": p.name, "size": p.stat().st_size, "modified": datetime.fromtimestamp(p.stat().st_mtime, timezone.utc).isoformat()}
                for p in sorted(d.iterdir()) if NAME_RE.match(p.name)]
    if target == "s3":
        return [o for o in await (await s3_client(conf)).list() if NAME_RE.match(o["name"])]
    raise BackupError("TARGET", "Unknown target.")


async def delete_from(target: str, name: str, conf: BackupConfig) -> None:
    if not NAME_RE.match(name):  # only ever files this code named
        raise BackupError("NAME", "Not a Marquee backup name.")
    side = name[:-5] + ".json"
    if target in ("local", "nas"):
        d = local_dir() if target == "local" else nas_dir(conf.nas_path)
        for n in (name, side):
            try:
                (d / n).unlink()
            except FileNotFoundError:
                pass
    elif target == "s3":
        s3 = await s3_client(conf)
        await s3.delete(name)
        try:
            await s3.delete(side)
        except S3Error:
            pass


async def fetch_from(target: str, name: str, dest: Path) -> None:
    if not NAME_RE.match(name):
        raise BackupError("NAME", "Not a Marquee backup name.")
    conf = await get_config()
    if target == "nas":
        await asyncio.to_thread(shutil.copyfile, nas_dir(conf.nas_path) / name, dest)
    elif target == "s3":
        await (await s3_client(conf)).get_file(name, dest)
    elif target == "local":
        await asyncio.to_thread(shutil.copyfile, local_dir() / name, dest)
    else:
        raise BackupError("TARGET", "Unknown target.")


async def apply_retention(target: str, keep: int, kind: str, conf: BackupConfig) -> int:
    """Delete the oldest `kind` backups beyond `keep` on one target. Names sort by time (UTC timestamp)."""
    names = sorted(o["name"] for o in await list_target(target, conf) if f"-{kind}-" in o["name"])
    old = names[:-keep] if keep > 0 else names
    for n in old:
        await delete_from(target, n, conf)
    return len(old)


# --- creating a backup ----------------------------------------------------------------------------------------


def new_name(kind: str, now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    return f"marquee-{now.strftime('%Y%m%dT%H%M%SZ')}-{kind}-{uuid.uuid4().hex[:6]}.mqbk"


async def write_backup_file(path: Path, key: KeySpec, kind: str, secret: str | None = None) -> dict:
    """Snapshot the database into an encrypted file at `path` (written as .part, then renamed).
    Returns the manifest with size and sha256 of the file."""
    secret = secret if secret is not None else cfg.session_secret
    created = datetime.now(timezone.utc).isoformat()
    tmp = path.with_name(path.name + ".part")
    try:
        with open(tmp, "wb") as f:
            os.chmod(tmp, 0o600)
            w = Writer(f, key, {"created_at": created, "app_version": APP_VERSION, "schema_version": SCHEMA_VERSION, "kind": kind})
            async with engine.connect() as conn:
                if conn.dialect.name == "postgresql":
                    await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
                manifest = await write_payload(conn, w, secret, kind)
                await conn.rollback()
            sha, size = w.close()
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()
    manifest.update({"sha256": sha, "size": size, "filename": path.name})
    write_json(path.with_suffix(".json"), {k: v for k, v in manifest.items() if k != "tables"} | {"tables": manifest["tables"]})
    return manifest


async def create_backup(kind: str, password: str | None = None, key: KeySpec | None = None, actor: str = "admin",
                        targets: list[str] | None = None) -> dict:
    """Make one backup and copy it to `targets` (the local copy always exists). Records a BackupRun; a failure
    is recorded, audited and raised as an alert for the admin panel."""
    async with SessionLocal() as s:
        run = BackupRun(kind=kind, actor=actor)
        s.add(run)
        await s.commit()
        run_id = run.id
    path = local_dir() / new_name(kind)
    dests: list[dict] = []
    try:
        if key is None:
            if not password:
                raise BackupError("PASSWORD", "No backup password is set.")
            key = await asyncio.to_thread(KeySpec.from_password, password)
        manifest = await write_backup_file(path, key, kind)
        conf = await get_config()
        for t in targets or []:
            if t == "local":
                continue
            try:
                await copy_to(t, path, conf)
                dests.append({"target": t, "ok": True})
            except Exception as e:  # noqa: BLE001
                log.warning("backup copy to %s failed: %s", t, e)
                dests.append({"target": t, "ok": False, "error": _msg(e)})
        failed = [d for d in dests if not d["ok"]]
        async with SessionLocal() as s:
            run = await s.get(BackupRun, run_id)
            run.status = "failed" if failed else "ok"
            run.finished_at = utcnow()
            run.filename, run.size, run.sha256 = path.name, manifest["size"], manifest["sha256"]
            run.manifest = json.dumps({k: v for k, v in manifest.items() if k != "tables"})
            run.destinations = json.dumps([{"target": "local", "ok": True}, *dests])
            run.error = "; ".join(f"{d['target']}: {d['error']}" for d in failed)
            await s.commit()
        if failed:
            await _alert(f"Backup {path.name} was made locally but copying it failed: {run.error}")
        else:
            await audit.record("backup_created", target=path.name, actor=actor, detail=f"kind={kind} size={manifest['size']}")
        return await run_dict(run_id)
    except Exception as e:
        async with SessionLocal() as s:
            run = await s.get(BackupRun, run_id)
            run.status, run.finished_at, run.error = "failed", utcnow(), _msg(e)
            await s.commit()
        await _alert(f"{kind.capitalize()} backup failed: {_msg(e)}")
        raise


def _msg(e: Exception) -> str:
    return str(e)[:300] if isinstance(e, (BackupError, S3Error, OSError)) else type(e).__name__


async def _alert(message: str) -> None:
    log.error("%s", message)
    await audit.record("backup_failed", actor="system", detail=message)
    await set_state("backup_alert", {"message": message, "at": utcnow().isoformat()})


async def get_state(key: str) -> dict | None:
    async with SessionLocal() as s:
        row = await s.get(AppState, key)
        return json.loads(row.value) if row else None


async def set_state(key: str, value: dict | None) -> None:
    async with SessionLocal() as s:
        row = await s.get(AppState, key)
        if value is None:
            if row:
                await s.delete(row)
        elif row:
            row.value = json.dumps(value)
        else:
            s.add(AppState(key=key, value=json.dumps(value)))
        await s.commit()


async def run_dict(run_id: int) -> dict:
    async with SessionLocal() as s:
        r = await s.get(BackupRun, run_id)
    return _run(r)


def _run(r: BackupRun) -> dict:
    m = json.loads(r.manifest or "{}")
    return {"id": r.id, "kind": r.kind, "status": r.status, "started_at": iso(r.started_at), "finished_at": iso(r.finished_at),
            "filename": r.filename, "size": r.size, "sha256": r.sha256, "counts": m.get("counts", {}),
            "app_version": m.get("app_version"), "schema_version": m.get("schema_version"),
            "destinations": json.loads(r.destinations or "[]"), "error": r.error, "actor": r.actor,
            "available": bool(r.filename) and (local_dir() / r.filename).exists()}


async def history(limit: int = 50) -> list[dict]:
    async with SessionLocal() as s:
        rows = (await s.execute(select(BackupRun).order_by(BackupRun.id.desc()).limit(limit))).scalars().all()
    return [_run(r) for r in rows]


# --- schedule (runs in the worker process) ----------------------------------------------------------------------


async def due(now: datetime | None = None) -> bool:
    conf = await get_config()
    if not conf.schedule.enabled:
        return False
    now = now or datetime.now(timezone.utc)
    async with SessionLocal() as s:
        last = (await s.execute(select(BackupRun).where(BackupRun.kind == "scheduled").order_by(BackupRun.id.desc()).limit(1))).scalar_one_or_none()
    if last is None:
        return True
    started = last.started_at if last.started_at.tzinfo else last.started_at.replace(tzinfo=timezone.utc)
    # A failed run is retried after an hour rather than a whole interval.
    wait = timedelta(hours=conf.schedule.interval_hours if last.status != "failed" else min(1, conf.schedule.interval_hours))
    return now - started >= wait


async def scheduled_tick() -> dict | None:
    """Called by the worker every minute. Returns the run when one was made."""
    if not await due():
        return None
    from .rds import redis

    try:
        if not await redis.set("backup:scheduled:lock", "1", nx=True, ex=3600):
            return None
    except Exception:  # noqa: BLE001  (Redis down: the worker is a single process anyway)
        pass
    try:
        conf = await get_config()
        password = await store.get("backup_password")
        try:
            run = await create_backup("scheduled", password=password, actor="system", targets=[conf.schedule.target])
        except Exception:  # noqa: BLE001  (already recorded and alerted)
            return None
        for t in {"local", conf.schedule.target}:
            try:
                await apply_retention(t, conf.schedule.retention, "scheduled", conf)
            except Exception as e:  # noqa: BLE001
                await _alert(f"Retention on {t} failed: {_msg(e)}")
        return run
    finally:
        try:
            await redis.delete("backup:scheduled:lock")
        except Exception:  # noqa: BLE001
            pass


async def prune_recovery() -> None:
    names = sorted(p.name for p in local_dir().iterdir() if NAME_RE.match(p.name) and "-pre-restore-" in p.name)
    for n in names[:-RECOVERY_KEEP]:
        await delete_from("local", n, BackupConfig())


def disk_free(path: Path | None = None) -> dict:
    st = os.statvfs(path or data_dir())
    return {"free": st.f_bavail * st.f_frsize, "total": st.f_blocks * st.f_frsize}
