"""Migration API (Phase 10).

admin_router  /api/admin/migration/...       admin-authenticated: the wizard on both servers
peer_router   /api/admin/migration/peer/...  NOT admin-authenticated: the source server calls these on the
              destination; every call except /pair is authenticated with the paired key (HMAC, timestamp,
              single-use nonce). Under /api/admin so Caddy never exposes them on the public watch host.
There is deliberately no endpoint that runs commands or touches Docker.
"""

import json

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

from .. import limiter, maintenance, migration as mig
from ..backup_service import disk_free
from ..deps import require_admin
from ..rds import redis
from ..security import client_ip
from ..version import APP_VERSION, SCHEMA_VERSION

admin_router = APIRouter(dependencies=[Depends(require_admin)])
peer_router = APIRouter()


def _http(e: mig.MigrationError) -> HTTPException:
    return HTTPException(e.status, {"code": e.code, "message": str(e)})


async def _row(mid: str):
    row = await mig.get(mid)
    if row is None:
        raise HTTPException(404, {"code": "NOT_FOUND", "message": "No such migration."})
    return row


# --- admin --------------------------------------------------------------------------------------------------------


@admin_router.get("")
async def overview():
    for m in await mig.listing():  # let a destination notice an applied restore without waiting for the source
        if m["role"] == "destination" and m["state"] == "restoring":
            await mig.dest_refresh(m["id"])
    return {"instance": (await maintenance.instance_id())[:16], "app_version": APP_VERSION, "schema_version": SCHEMA_VERSION,
            "mode": await maintenance.get_mode(fresh=True), "disk": disk_free(), "migrations": await mig.listing()}


class StartBody(BaseModel):
    recovery_password: str = Field(min_length=12, max_length=200)


@admin_router.post("/destination/start")
async def dest_start(body: StartBody):
    try:
        return await mig.dest_start(body.recovery_password)
    except mig.MigrationError as e:
        raise _http(e)


class PairBody(BaseModel):
    dest_url: str = Field(max_length=300)
    code: str = Field(max_length=40)
    cf_access_client_id: str = Field("", max_length=200)
    cf_access_client_secret: str = Field("", max_length=400)


@admin_router.post("/source/pair")
async def source_pair(body: PairBody, request: Request):
    try:
        await limiter.acquire(redis, f"migpair:{client_ip(request)}", 10, 60_000)
    except limiter.RateLimited:
        raise HTTPException(429, {"code": "SLOW_DOWN", "message": "Try again in a minute."})
    try:
        return await mig.source_pair(body.dest_url.strip(), body.code, body.cf_access_client_id.strip(), body.cf_access_client_secret.strip())
    except mig.MigrationError as e:
        raise _http(e)


class FreezeBody(BaseModel):
    confirm: str
    approve_handover: bool = False


@admin_router.post("/{mid}/freeze")
async def freeze(mid: str, body: FreezeBody):
    if body.confirm.strip() != "FREEZE":
        raise HTTPException(422, {"code": "CONFIRM", "message": "Type FREEZE to confirm."})
    try:
        return await mig.source_freeze(mid, body.approve_handover)
    except mig.MigrationError as e:
        raise _http(e)


@admin_router.post("/{mid}/approve")
async def approve(mid: str):
    try:
        return await mig.source_approve(mid)
    except mig.MigrationError as e:
        raise _http(e)


@admin_router.post("/{mid}/sync")
async def sync(mid: str):
    """Run the next source step now (the worker also does this every few seconds)."""
    row = await _row(mid)
    if row.role == "destination":
        row = await mig.dest_refresh(mid)
        return mig.public(row)
    if not await redis.set(f"mig:tick:{mid}", "1", nx=True, ex=600):
        return mig.public(row)
    try:
        return mig.public(await mig.source_tick(mid))
    finally:
        await redis.delete(f"mig:tick:{mid}")


@admin_router.post("/{mid}/handover")
async def handover(mid: str):
    try:
        return await mig.dest_request_handover(mid)
    except mig.MigrationError as e:
        raise _http(e)


@admin_router.post("/{mid}/check-public")
async def check_public(mid: str):
    row = await _row(mid)
    if row.role != "destination" or row.state not in ("destination_active", "completed"):
        raise HTTPException(409, {"code": "STATE", "message": "Only an active destination can check its public address."})
    return await mig.public_check(mid)


@admin_router.post("/{mid}/cancel")
async def cancel(mid: str):
    row = await _row(mid)
    try:
        return await (mig.source_cancel(mid) if row.role == "source" else mig.dest_cancel(mid))
    except mig.MigrationError as e:
        raise _http(e)


# --- peer (destination side) --------------------------------------------------------------------------------------


@peer_router.post("/pair")
async def peer_pair(request: Request):
    try:
        await limiter.acquire(redis, f"migpeer:{client_ip(request)}", 10, 60_000)
    except limiter.RateLimited:
        raise HTTPException(429, {"code": "SLOW_DOWN", "message": "Too many pairing attempts."})
    try:
        body = json.loads(await request.body())
        return await mig.dest_pair(body if isinstance(body, dict) else {})
    except mig.MigrationError as e:
        raise _http(e)
    except (ValueError, KeyError) as e:
        raise HTTPException(422, {"code": "PAIRING", "message": "Malformed pairing request."}) from e


async def _peer(request: Request, mid: str, handler) -> Response:
    """Authenticate, run, and sign the response (bound to the request nonce)."""
    body = await request.body()
    nonce = request.headers.get("x-mq-mig-nonce", "")
    try:
        row, sk = await mig.verify_request(mid, request.method, request.url.path, request.headers.get("x-mq-mig-ts", ""),
                                           nonce, request.headers.get("x-mq-mig-sig", ""), body)
    except mig.MigrationError as e:
        raise _http(e)
    try:
        status, out = 200, await handler(row, sk, body)
    except mig.MigrationError as e:
        status, out = e.status, {"detail": {"code": e.code, "message": str(e)}}
    raw = json.dumps(out).encode()
    return Response(raw, status_code=status, media_type="application/json",
                    headers={"X-MQ-Mig-Resp": mig.mac(sk["d2s"], nonce, mig.body_hash(raw))})


def _json(body: bytes) -> dict:
    try:
        v = json.loads(body or b"{}")
    except ValueError:
        raise mig.MigrationError("BODY", "Malformed request.", 422)
    return v if isinstance(v, dict) else {}


@peer_router.get("/{mid}/status")
async def peer_status(mid: str, request: Request):
    return await _peer(request, mid, lambda row, sk, b: mig.dest_status(row, sk))


@peer_router.post("/{mid}/begin")
async def peer_begin(mid: str, request: Request):
    async def h(row, sk, b):
        d = _json(b)
        return await mig.dest_begin(row, int(d.get("size", 0)), str(d.get("sha256", "")))
    return await _peer(request, mid, h)


@peer_router.put("/{mid}/chunk")
async def peer_chunk(mid: str, offset: int, request: Request):
    if int(request.headers.get("content-length") or 0) > mig.CHUNK + 1024:
        raise HTTPException(413, {"code": "SIZE", "message": "Chunk too large."})
    return await _peer(request, mid, lambda row, sk, b: mig.dest_chunk(row, offset, b))


@peer_router.post("/{mid}/complete")
async def peer_complete(mid: str, request: Request):
    return await _peer(request, mid, lambda row, sk, b: mig.dest_complete(row, sk, _json(b)))


@peer_router.post("/{mid}/approval")
async def peer_approval(mid: str, request: Request):
    return await _peer(request, mid, lambda row, sk, b: mig.dest_approval(row, sk, _json(b)))


@peer_router.post("/{mid}/ack")
async def peer_ack(mid: str, request: Request):
    return await _peer(request, mid, lambda row, sk, b: mig.dest_ack(row, sk, _json(b)))


@peer_router.post("/{mid}/cancel")
async def peer_cancel(mid: str, request: Request):
    return await _peer(request, mid, lambda row, sk, b: mig.dest_cancel(row.id, by="source"))
