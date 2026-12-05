"""Which providers exist, which are configured, and in what order to use them.

Settings key "providers" (plain JSON, no secrets):
    {"strategy": "auto" | "preferred" | "priority" | "manual",
     "priority": ["torbox", "realdebrid", ...],   # used by every strategy as the tie-break order
     "preferred": "torbox",                        # strategy "preferred": this one first, then priority order
     "manual": "torbox",                           # strategy "manual": only this one
     "enabled": {"realdebrid": true, ...}}         # a configured provider can be switched off without losing its key
Credentials live under "provider_key:<name>" (encrypted); TorBox keeps "torbox_key" / env TORBOX_API_KEY.

With no "providers" key and only a TorBox key configured, `ordered()` is just [TorBox]: existing installs behave
exactly as before.
"""

from __future__ import annotations

import asyncio
import time
from typing import Literal

from pydantic import BaseModel, Field

from .. import settings_store as store
from .base import Provider
from .errors import ProviderError
from . import resilience

Strategy = Literal["auto", "preferred", "priority", "manual"]
KEY = "providers"


class ProvidersConfig(BaseModel):
    strategy: Strategy = "priority"
    priority: list[str] = Field(default_factory=lambda: ["torbox"])
    preferred: str | None = None
    manual: str | None = None
    enabled: dict[str, bool] = Field(default_factory=dict)


_instances: dict[str, Provider] = {}


def _build() -> dict[str, Provider]:
    if not _instances:
        import importlib

        for mod, cls in ADAPTERS:
            p = getattr(importlib.import_module(f"{__package__}.{mod}"), cls)()
            _instances[p.name] = p
    return _instances


ADAPTERS = [
    ("torbox", "TorBox"),
    ("realdebrid", "RealDebrid"),
    ("alldebrid", "AllDebrid"),
    ("premiumize", "Premiumize"),
    ("debridlink", "DebridLink"),
    ("offcloud", "Offcloud"),
]


def all_providers() -> dict[str, Provider]:
    return _build()


def get(name: str) -> Provider:
    p = _build().get(name)
    if p is None:
        raise KeyError(name)
    return p


def known(name: str) -> bool:
    return name in _build()


async def config() -> ProvidersConfig:
    raw = await store.get(KEY)
    try:
        return ProvidersConfig(**(raw or {}))
    except Exception:  # noqa: BLE001
        return ProvidersConfig()


async def save_config(c: ProvidersConfig) -> None:
    await store.put(KEY, c.model_dump())


async def configured() -> list[Provider]:
    """Providers with a key that are not switched off, in priority order (unknown names dropped)."""
    c = await config()
    names = [n for n in c.priority if known(n)] + [n for n in _build() if n not in c.priority]
    out = []
    for n in names:
        p = get(n)
        if c.enabled.get(n, True) and await p.configured():
            out.append(p)
    return out


async def _health_rank(p: Provider) -> tuple[int, int]:
    st = await resilience.breaker_state(p.name)
    h = await resilience.last_health(p.name) or {}
    bad = 2 if st["open"] else (1 if h and not h.get("ok", True) else 0)
    return bad, int(h.get("ms") or 0)


async def ordered(strategy: Strategy | None = None) -> list[Provider]:
    """The providers to try, best first, for the configured (or given) strategy."""
    c = await config()
    strategy = strategy or c.strategy
    ps = await configured()
    if strategy == "manual":
        return [p for p in ps if p.name == (c.manual or (ps[0].name if ps else ""))]
    if strategy == "preferred" and c.preferred:
        return sorted(ps, key=lambda p: 0 if p.name == c.preferred else 1)  # stable: rest stay in priority order
    if strategy == "auto" and len(ps) > 1:
        ranks = await asyncio.gather(*(_health_rank(p) for p in ps))
        # Healthy first; among equally healthy ones keep the priority order, then faster first.
        idx = {p.name: i for i, p in enumerate(ps)}
        return [p for _, p in sorted(zip(ranks, ps), key=lambda t: (t[0][0], idx[t[1].name]))]
    return ps


async def primary() -> Provider | None:
    ps = await ordered()
    return ps[0] if ps else None


async def library_provider() -> Provider | None:
    """The provider whose account backs the library index: TorBox when configured (as before), else the first
    configured provider that can list its library."""
    for p in await configured():
        if p.supports("library"):
            return p
    return None


async def call(p: Provider, op: str, *args, timeout: float | None = None, flight: bool = True, retries: int = 0,
               skip_if_open: bool | None = None, **kwargs):
    """Call `p.<op>(*args, **kwargs)` through the circuit breaker / timeout / semaphore / single-flight guard."""
    fn = getattr(p, op)
    key = f"{args!r}:{sorted(kwargs.items())!r}" if flight else None
    if skip_if_open is None:
        # Never skip the only provider: failing fast there would just change the error the viewer sees.
        skip_if_open = len(await configured()) > 1
    return await resilience.guarded(p.name, op, lambda: fn(*args, **kwargs), timeout=timeout or p.timeout_s,
                                    flight_key=key, retries=retries, skip_if_open=skip_if_open)


async def status(p: Provider, check: bool = False) -> dict:
    """Admin view of one provider. Never includes the key (only its last 4 characters)."""
    key = await p.key()
    c = await config()
    out = {
        "name": p.name, "label": p.label, "docs": p.docs_url,
        "configured": bool(key), "last4": key[-4:] if key else "",
        "enabled": c.enabled.get(p.name, True),
        "capabilities": p.caps(),
        "breaker": await resilience.breaker_state(p.name),
        "health": await resilience.last_health(p.name),
    }
    if p.name == "torbox":
        out["source"] = "admin" if await store.get("torbox_key") else ("env" if key else "")
    if check and key:
        t0 = time.monotonic()
        try:
            out["account"] = await call(p, "health", flight=True, skip_if_open=False)
            out["ok"] = True
            if isinstance(out["account"].get("quota_used"), (int, float)):
                from ..rds import redis

                await redis.setex(f"pv:quota:{p.name}", 6 * 3600, str(out["account"]["quota_used"]))
        except ProviderError as e:
            out["ok"], out["error"] = False, {"kind": e.kind, "code": e.code, "message": e.detail}
        out["checked_ms"] = int((time.monotonic() - t0) * 1000)
    return out
