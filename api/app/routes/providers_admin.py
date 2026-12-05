"""Admin: debrid/cloud providers (/api/admin/providers).

Keys are verified with the provider before they are saved, stored encrypted, and never returned (only last4).
TorBox's key keeps its historical storage ("torbox_key"; env TORBOX_API_KEY as fallback), so the older
PUT /api/admin/settings/torbox and this API change the same value.
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from .. import audit, library, settings_store as store
from ..deps import require_admin
from ..providers import registry, resilience
from ..providers.base import SECRET_PREFIX
from ..providers.errors import ProviderError
from ..rds import redis

router = APIRouter(dependencies=[Depends(require_admin)])

_tasks: set[asyncio.Task] = set()


def _provider(name: str):
    try:
        return registry.get(name)
    except KeyError:
        raise HTTPException(404, {"code": "UNKNOWN_PROVIDER", "message": "No such provider"}) from None


async def _overview() -> dict:
    c = await registry.config()
    ps = await asyncio.gather(*(registry.status(p) for p in registry.all_providers().values()))
    return {**c.model_dump(), "order": [p.name for p in await registry.ordered()], "providers": list(ps)}


@router.get("")
async def list_providers():
    return await _overview()


class ConfigBody(BaseModel):
    strategy: registry.Strategy = "priority"
    priority: list[str] = Field(default_factory=list, max_length=20)
    preferred: str | None = None
    manual: str | None = None


@router.put("/config")
async def set_config(body: ConfigBody):
    names = list(registry.all_providers())
    for n in [*body.priority, body.preferred, body.manual]:
        if n is not None and n not in names:
            raise HTTPException(422, {"code": "UNKNOWN_PROVIDER", "message": f"Unknown provider: {n}"})
    if body.strategy == "manual" and not body.manual:
        raise HTTPException(422, {"code": "MANUAL_NEEDS_PROVIDER", "message": "Pick the provider to use"})
    if body.strategy == "preferred" and not body.preferred:
        raise HTTPException(422, {"code": "PREFERRED_NEEDS_PROVIDER", "message": "Pick the preferred provider"})
    c = await registry.config()
    prio = list(dict.fromkeys(body.priority)) or c.priority
    c = c.model_copy(update={"strategy": body.strategy, "priority": prio, "preferred": body.preferred, "manual": body.manual})
    await registry.save_config(c)
    await audit.record("providers_config", target=body.strategy)
    return await _overview()


class EnableBody(BaseModel):
    enabled: bool


@router.put("/{name}")
async def set_enabled(name: str, body: EnableBody):
    p = _provider(name)
    c = await registry.config()
    c.enabled[p.name] = body.enabled
    await registry.save_config(c)
    await audit.record("provider_enabled" if body.enabled else "provider_disabled", target=p.name)
    return await registry.status(p)


class KeyBody(BaseModel):
    key: str = Field(min_length=8, max_length=400)


@router.put("/{name}/credentials")
async def set_credentials(name: str, body: KeyBody):
    p = _provider(name)
    key = body.key.strip()
    try:
        account = await p.verify(key)  # verify before saving
    except ProviderError as e:
        raise HTTPException(422, {"code": e.code, "kind": e.kind, "message": e.detail or f"{p.label} rejected this key"})
    was_library = (await registry.library_provider()) is p
    await store.put("torbox_key" if p.name == "torbox" else SECRET_PREFIX + p.name, key, secret=True)
    await audit.record("provider_key_set", target=p.name)
    await redis.delete(f"pv:cb:{p.name}")
    if p.name == "torbox":
        await redis.delete("tb:me")
    if was_library or (await registry.library_provider()) is p:
        await library.clear()
        _spawn(_resync())
    return {**(await registry.status(p)), "account": _public_account(account)}


@router.delete("/{name}/credentials")
async def remove_credentials(name: str):
    p = _provider(name)
    was_library = (await registry.library_provider()) is p
    await store.remove("torbox_key" if p.name == "torbox" else SECRET_PREFIX + p.name)
    await audit.record("provider_key_removed", target=p.name)
    if p.name == "torbox":
        await redis.delete("tb:me")
    if was_library:
        await library.clear()
        _spawn(_resync())
    return await registry.status(p)


@router.post("/{name}/verify")
async def verify_now(name: str):
    p = _provider(name)
    await redis.delete(f"pv:cb:{p.name}")  # an explicit check is also a manual "try again"
    if p.name == "torbox":
        await redis.delete("tb:me")
    return await registry.status(p, check=True)


@router.post("/{name}/reset")
async def reset_breaker(name: str):
    p = _provider(name)
    await redis.delete(f"pv:cb:{p.name}", f"pv:health:{p.name}")
    return {"ok": True, "breaker": await resilience.breaker_state(p.name)}


def _public_account(a: dict | None) -> dict:
    a = a or {}
    return {k: a.get(k) for k in ("premium", "expires_at", "plan", "quota_used")}


def _spawn(coro) -> None:
    t = asyncio.create_task(coro)
    _tasks.add(t)
    t.add_done_callback(_tasks.discard)


async def _resync() -> None:
    try:
        await library.sync()
    except Exception:  # noqa: BLE001
        pass
