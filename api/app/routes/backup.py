"""Admin API: Backup & Restore (Phase 9). Mounted at /api/admin/backup; every route requires the admin."""

import asyncio
import re
import uuid
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import select

from .. import audit, backup_service as svc, limiter, restore, settings_store as store
from ..backup_crypto import BackupError, file_sha256
from ..db import SessionLocal
from ..deps import require_admin
from ..localdata import sub
from ..ops_models import BackupRun
from ..rds import redis
from ..security import client_ip

router = APIRouter(dependencies=[Depends(require_admin)])

MAX_UPLOAD = 2 * 1024**3
_ID = re.compile(r"^[0-9a-f]{32}$")


def _err(e: Exception, status: int = 422) -> HTTPException:
    if isinstance(e, BackupError):
        return HTTPException(status, {"code": e.code, "message": str(e)})
    return HTTPException(status, {"code": "BACKUP_ERROR", "message": str(e)[:300]})


async def _slow(request: Request, name: str, n: int) -> None:
    try:
        await limiter.acquire(redis, f"backup:{name}:{client_ip(request)}", n, 60_000)
    except limiter.RateLimited:
        raise HTTPException(429, {"code": "SLOW_DOWN", "message": "Try again in a minute."})


def uploads() -> Path:
    return sub("restore", "uploads")


@router.get("/status")
async def status():
    conf = await svc.get_config()
    return {
        "config": conf.model_dump(),
        "password_set": bool(await store.get("backup_password")),
        "s3_secret_set": bool(await store.get("backup_s3_secret")),
        "history": await svc.history(),
        "alert": await svc.get_state("backup_alert"),
        "pending_restore": restore.public_pending(),
        "last_restore": restore.last_result(),
        "disk": svc.disk_free(),
        "nas_roots": list(svc.NAS_ROOTS),
        "next_due": await svc.due(),
        "confirm_phrase": restore.CONFIRM_PHRASE,
    }


class ConfigBody(BaseModel):
    config: svc.BackupConfig
    password: str | None = Field(None, min_length=12, max_length=200)  # scheduled-backup password; None = keep
    s3_secret: str | None = Field(None, min_length=1, max_length=400)  # None = keep


@router.put("/config")
async def put_config(body: ConfigBody, request: Request):
    c = body.config
    if c.schedule.enabled and not (body.password or await store.get("backup_password")):
        raise HTTPException(422, {"code": "PASSWORD", "message": "Set a backup password for scheduled backups."})
    if c.s3.endpoint and not c.s3.endpoint.startswith(("https://", "http://")):
        raise HTTPException(422, {"code": "S3_CONFIG", "message": "The S3 endpoint must start with https://"})
    if c.nas_path:
        try:
            svc.nas_dir(c.nas_path)
        except BackupError as e:
            raise _err(e)
    await store.put("backup_config", c.model_dump())
    if body.password:
        await store.put("backup_password", body.password, secret=True)
    if body.s3_secret:
        await store.put("backup_s3_secret", body.s3_secret, secret=True)
    await audit.record("backup_config_set", ip=client_ip(request),
                       detail=f"schedule={'on' if c.schedule.enabled else 'off'} target={c.schedule.target} every={c.schedule.interval_hours}h keep={c.schedule.retention}")
    return {"ok": True}


class TargetBody(BaseModel):
    target: Literal["local", "nas", "s3"]


@router.post("/test-target")
async def test_target(body: TargetBody, request: Request):
    await _slow(request, "test", 6)
    try:
        items = await svc.list_target(body.target)
        return {"ok": True, "backups": len(items)}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)[:300]}


class RunBody(BaseModel):
    password: str | None = Field(None, min_length=12, max_length=200)  # None = use the scheduled-backup password
    targets: list[Literal["local", "nas", "s3"]] = ["local"]


@router.post("/run")
async def run_backup(body: RunBody, request: Request):
    await _slow(request, "run", 3)
    password = body.password or await store.get("backup_password")
    if not password:
        raise HTTPException(422, {"code": "PASSWORD", "message": "Enter a password for this backup."})
    try:
        return await svc.create_backup("manual", password=password, actor="admin", targets=body.targets)
    except Exception as e:  # noqa: BLE001
        raise _err(e, 500)


async def _run(run_id: int) -> BackupRun:
    async with SessionLocal() as s:
        r = await s.get(BackupRun, run_id)
    if not r or not r.filename or not (svc.local_dir() / r.filename).exists():
        raise HTTPException(404, {"code": "NOT_FOUND", "message": "That backup file is not on this server."})
    return r


@router.get("/runs/{run_id}/download")
async def download(run_id: int, request: Request):
    r = await _run(run_id)
    await audit.record("backup_downloaded", target=r.filename, ip=client_ip(request))
    return FileResponse(svc.local_dir() / r.filename, media_type="application/octet-stream", filename=r.filename)


@router.delete("/runs/{run_id}")
async def delete_run(run_id: int, request: Request):
    r = await _run(run_id)
    await svc.delete_from("local", r.filename, svc.BackupConfig())
    await audit.record("backup_deleted", target=r.filename, ip=client_ip(request))
    return {"ok": True}


@router.delete("/alert")
async def dismiss_alert():
    await svc.set_state("backup_alert", None)
    return {"ok": True}


@router.post("/upload")
async def upload(request: Request):
    """Raw body (application/octet-stream): the browser sends the file as-is, no multipart parser needed."""
    await _slow(request, "upload", 6)
    uid = uuid.uuid4().hex
    path = uploads() / f"{uid}.mqbk"
    n = 0
    try:
        with open(path, "wb") as f:
            async for chunk in request.stream():
                n += len(chunk)
                if n > MAX_UPLOAD:
                    raise HTTPException(413, {"code": "TOO_LARGE", "message": "Backup file too large."})
                f.write(chunk)
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    if n == 0:
        path.unlink(missing_ok=True)
        raise HTTPException(422, {"code": "EMPTY", "message": "The file is empty."})
    sha, size = await asyncio.to_thread(file_sha256, path)
    return {"upload_id": uid, "size": size, "sha256": sha}


@router.get("/remote/{target}")
async def remote_list(target: Literal["local", "nas", "s3"]):
    try:
        return await svc.list_target(target)
    except Exception as e:  # noqa: BLE001
        raise _err(e, 502)


class FetchBody(BaseModel):
    target: Literal["nas", "s3", "local"]
    name: str = Field(max_length=200)


@router.post("/remote/fetch")
async def remote_fetch(body: FetchBody):
    uid = uuid.uuid4().hex
    try:
        await svc.fetch_from(body.target, body.name, uploads() / f"{uid}.mqbk")
    except Exception as e:  # noqa: BLE001
        (uploads() / f"{uid}.mqbk").unlink(missing_ok=True)
        raise _err(e, 502)
    sha, size = await asyncio.to_thread(file_sha256, uploads() / f"{uid}.mqbk")
    return {"upload_id": uid, "size": size, "sha256": sha}


class Source(BaseModel):
    upload_id: str | None = None
    run_id: int | None = None


async def _source(src: Source) -> Path:
    if src.upload_id:
        if not _ID.match(src.upload_id) or not (uploads() / f"{src.upload_id}.mqbk").exists():
            raise HTTPException(404, {"code": "NOT_FOUND", "message": "Upload not found; upload the file again."})
        return uploads() / f"{src.upload_id}.mqbk"
    if src.run_id:
        r = await _run(src.run_id)
        return svc.local_dir() / r.filename
    raise HTTPException(422, {"code": "SOURCE", "message": "Choose a backup."})


class InspectBody(BaseModel):
    source: Source
    password: str = Field(min_length=12, max_length=200)


@router.post("/inspect")
async def inspect(body: InspectBody, request: Request):
    await _slow(request, "inspect", 10)
    path = await _source(body.source)
    try:
        _, _, preview = await asyncio.to_thread(restore.prepare, path, body.password)
    except BackupError as e:
        raise _err(e)
    return {k: v for k, v in preview.items() if not k.startswith("_")}


class StageBody(InspectBody):
    confirm: str


@router.post("/restore/stage")
async def stage(body: StageBody, request: Request):
    await _slow(request, "stage", 5)
    if body.confirm.strip() != restore.CONFIRM_PHRASE:
        raise HTTPException(422, {"code": "CONFIRM", "message": f"Type {restore.CONFIRM_PHRASE} to confirm."})
    path = await _source(body.source)
    try:
        if body.source.run_id:  # keep the stored backup; stage a copy
            tmp = uploads() / f"{uuid.uuid4().hex}.mqbk"
            await asyncio.to_thread(restore._copy, path, tmp)
            path = tmp
        v2, key, preview = await asyncio.to_thread(restore.prepare, path, body.password)
        if v2 != path:  # a version 1 file was converted; the converted copy is what gets staged
            path.unlink(missing_ok=True)
        pending = await asyncio.to_thread(restore.stage, v2, key, preview, body.password, None, "admin-upload", "admin")
    except BackupError as e:
        raise _err(e)
    await audit.record("restore_staged", target=pending["id"], ip=client_ip(request),
                       detail=f"backup from {preview.get('created_at')} counts={preview.get('counts')}")
    return pending


@router.delete("/restore/pending")
async def cancel_restore(request: Request):
    ok = await asyncio.to_thread(restore.cancel)
    if ok:
        await audit.record("restore_cancelled", ip=client_ip(request))
    return {"ok": ok}
