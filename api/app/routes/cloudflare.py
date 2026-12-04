"""Admin API for the optional Cloudflare integration (mounted at /api/admin/cloudflare)."""

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, ValidationError

from .. import audit, cloudflare as cf, limiter, settings_store as store
from ..deps import require_admin
from ..rds import redis

router = APIRouter(dependencies=[Depends(require_admin)])

# Every endpoint that calls out to Cloudflare or the public hostnames shares one small budget, so the panel can't be
# used to hammer either (or to burn the token's API rate limit).
VERIFY_LIMIT, VERIFY_WINDOW_MS = 6, 60_000

PERMISSIONS = [
    {"scope": "Account", "permission": "Cloudflare Tunnel Read", "why": "tunnel status and connectors (verification)", "automated_only": False},
    {"scope": "Zone", "permission": "DNS Read", "why": "check the watch/admin DNS records (verification)", "automated_only": False},
    {"scope": "Account", "permission": "Access: Apps and Policies Read", "why": "check that the admin hostname is behind Access", "automated_only": False},
    {"scope": "Account", "permission": "Cloudflare Tunnel Edit", "why": "add the public hostnames to the tunnel (Apply)", "automated_only": True},
    {"scope": "Zone", "permission": "DNS Edit", "why": "create the proxied CNAME records (Apply)", "automated_only": True},
]


async def _budget() -> None:
    try:
        await limiter.acquire(redis, "cfverify", VERIFY_LIMIT, VERIFY_WINDOW_MS)
    except limiter.RateLimited as e:
        raise HTTPException(429, {"code": "SLOW_DOWN", "message": "Too many Cloudflare checks. Wait a minute.", "retry_after_ms": e.retry_after_ms})


async def _state() -> dict:
    c, tok, last = await cf.get_config(), await cf.get_token(), await cf.last_verify()
    configured = bool(c.watch_hostname or c.admin_hostname)
    state = (last or {}).get("state") if last else ("configured" if configured else "unknown")
    return {
        "config": c.model_dump(), "token": cf.token_info(tok), "configured": configured, "state": state,
        "last_verify": last, "env": cf.env_lines(c), "permissions": PERMISSIONS, "states": list(cf.OVERALL_STATES),
    }


@router.get("")
async def get_cloudflare():
    return await _state()


@router.put("/config")
async def put_config(body: dict):
    try:
        c = cf.CfConfig(**{k: v for k, v in body.items() if k in cf.CfConfig.model_fields})
    except ValidationError as e:
        raise HTTPException(422, {"code": "INVALID", "message": "; ".join(f"{'.'.join(map(str, x['loc']))}: {x['msg']}" for x in e.errors())})
    if c.watch_hostname and c.watch_hostname == c.admin_hostname:
        raise HTTPException(422, {"code": "SAME_HOST", "message": "The watch and admin hostnames must differ (the admin panel is hidden on the watch host)."})
    await cf.put_config(c)
    await redis.delete(cf.LAST_KEY)  # an old verification result would describe a different setup
    await audit.record("cloudflare_config_set", detail=f"mode={c.mode} watch={c.watch_hostname} admin={c.admin_hostname}")
    return await _state()


class TokenBody(BaseModel):
    token: str = Field(min_length=1, max_length=400)


@router.put("/token")
async def put_token(body: TokenBody):
    try:
        tok = cf.check_token_format(body.token)
    except cf.TokenRejected as e:
        raise HTTPException(422, {"code": "TOKEN_REJECTED", "message": str(e)})
    await _budget()
    c = await cf.get_config()
    chk = await cf.verify_token(tok, c.account_id)
    if chk["state"] != "ok":
        raise HTTPException(422, {"code": "TOKEN_INVALID", "message": chk["detail"]})
    await store.put(cf.TOKEN_KEY, tok, secret=True)
    await audit.record("cloudflare_token_set")
    return {"ok": True, "token": cf.token_info(tok), "detail": chk["detail"]}


@router.delete("/token")
async def delete_token():
    await store.remove(cf.TOKEN_KEY)
    await audit.record("cloudflare_token_removed")
    return {"ok": True, "token": cf.token_info("")}


@router.delete("")
async def reset_cloudflare():
    """Forget the Cloudflare settings and token. Doesn't touch the Cloudflare account or .env."""
    await store.remove(cf.KEY)
    await store.remove(cf.TOKEN_KEY)
    await redis.delete(cf.LAST_KEY)
    await audit.record("cloudflare_reset")
    return await _state()


@router.post("/verify")
async def verify():
    await _budget()
    return await cf.verify()


@router.post("/plan")
async def plan():
    await _budget()
    try:
        return await cf.plan()
    except cf.PlanError as e:
        raise HTTPException(409, {"code": "PLAN", "message": str(e)})
    except httpx.HTTPError as e:
        raise HTTPException(502, {"code": "CF_UNREACHABLE", "message": f"Couldn't reach Cloudflare ({type(e).__name__})."})


class ApplyBody(BaseModel):
    plan_id: str = Field(min_length=8, max_length=64)
    confirm: bool = False


@router.post("/apply")
async def apply(body: ApplyBody):
    if not body.confirm:
        raise HTTPException(422, {"code": "CONFIRM", "message": "Confirm the plan to apply it."})
    c = await cf.get_config()
    if c.mode != "automated":
        raise HTTPException(409, {"code": "MODE", "message": "Switch to automated mode first."})
    await _budget()
    try:
        res = await cf.apply(body.plan_id)
    except cf.PlanError as e:
        raise HTTPException(409, {"code": "PLAN", "message": str(e)})
    except httpx.HTTPError as e:
        raise HTTPException(502, {"code": "CF_UNREACHABLE", "message": f"Couldn't reach Cloudflare ({type(e).__name__})."})
    await audit.record("cloudflare_applied", detail="; ".join(f"{r['action']}={'ok' if r['ok'] else 'failed'}" for r in res["results"]))
    return res
