"""Keeping one slow or broken provider from hurting the rest.

- Circuit breaker (Redis, shared by every API worker): after `FAILS_TO_OPEN` health failures in a row the provider
  is skipped for an exponentially growing cool-down (15 s, 30 s, ... capped at 5 min). A success closes it.
- Hard per-call timeout (asyncio.wait_for) on top of the HTTP client's own timeouts.
- Concurrency limit per provider per process (asyncio.Semaphore sized from advanced.Runtime.api_concurrency).
- Single-flight: identical concurrent calls (same provider, operation and arguments) share one upstream request.
- Retry with exponential backoff + jitter, only for idempotent reads and only for outage-type errors.
"""

from __future__ import annotations

import asyncio
import json
import random
import time
from collections.abc import Awaitable, Callable
from typing import Any, TypeVar

from ..rds import redis
from .errors import HEALTH_KINDS, ProviderError, ProviderUnavailable

T = TypeVar("T")

FAILS_TO_OPEN = 3
BASE_COOLDOWN_S = 15.0
MAX_COOLDOWN_S = 300.0


# --- circuit breaker -------------------------------------------------------------------------------------------


def _cb_key(name: str) -> str:
    return f"pv:cb:{name}"


async def breaker_state(name: str) -> dict:
    raw = await redis.hgetall(_cb_key(name))
    fails = int(raw.get("fails", 0) or 0)
    open_until = float(raw.get("open_until", 0) or 0)
    now = time.time()
    return {"fails": fails, "open": open_until > now, "open_until": open_until if open_until > now else None}


async def is_open(name: str) -> bool:
    return (await breaker_state(name))["open"]


async def record_success(name: str, ms: int) -> None:
    pipe = redis.pipeline()
    pipe.delete(_cb_key(name))
    pipe.setex(f"pv:health:{name}", 3600, json.dumps({"ok": True, "ms": ms, "at": int(time.time())}))
    await pipe.execute()


async def record_failure(name: str, err: BaseException, ms: int) -> None:
    kind = getattr(err, "kind", "upstream")
    code = getattr(err, "code", type(err).__name__)
    await redis.setex(f"pv:health:{name}", 3600, json.dumps({"ok": False, "ms": ms, "at": int(time.time()), "kind": kind, "code": code}))
    if kind not in HEALTH_KINDS:
        return
    fails = await redis.hincrby(_cb_key(name), "fails", 1)
    await redis.expire(_cb_key(name), int(MAX_COOLDOWN_S * 4))
    if fails >= FAILS_TO_OPEN:
        retry_after = getattr(err, "retry_after", None)
        cool = min(MAX_COOLDOWN_S, BASE_COOLDOWN_S * (2 ** (fails - FAILS_TO_OPEN)))
        if retry_after:
            cool = max(cool, min(float(retry_after), MAX_COOLDOWN_S))
        await redis.hset(_cb_key(name), "open_until", str(time.time() + cool))


async def last_health(name: str) -> dict | None:
    raw = await redis.get(f"pv:health:{name}")
    return json.loads(raw) if raw else None


# --- concurrency ---------------------------------------------------------------------------------------------------

_sems: dict[str, tuple[int, asyncio.Semaphore]] = {}
_limit_cache: tuple[float, int] = (0.0, 16)


async def _limit() -> int:
    global _limit_cache
    at, n = _limit_cache
    if time.monotonic() - at > 30:
        try:
            from .. import advanced

            n = (await advanced.get()).runtime.api_concurrency
        except Exception:  # noqa: BLE001
            n = 16
        _limit_cache = (time.monotonic(), n)
    return n


async def semaphore(name: str) -> asyncio.Semaphore:
    n = await _limit()
    cur = _sems.get(name)
    if cur is None or cur[0] != n:
        cur = (n, asyncio.Semaphore(n))
        _sems[name] = cur
    return cur[1]


# --- single flight -------------------------------------------------------------------------------------------------

_inflight: dict[str, asyncio.Future] = {}


async def single_flight(key: str, factory: Callable[[], Awaitable[T]]) -> T:
    fut = _inflight.get(key)
    if fut is not None:
        return await asyncio.shield(fut)
    loop = asyncio.get_running_loop()
    fut = loop.create_future()
    _inflight[key] = fut
    try:
        res = await factory()
    except BaseException as e:
        if not fut.done():
            fut.set_exception(e)
            fut.exception()  # mark retrieved: nobody else may be waiting
        raise
    else:
        if not fut.done():
            fut.set_result(res)
        return res
    finally:
        _inflight.pop(key, None)


# --- the guarded call ----------------------------------------------------------------------------------------------


async def guarded(
    name: str,
    op: str,
    factory: Callable[[], Awaitable[T]],
    *,
    timeout: float,
    flight_key: str | None = None,
    retries: int = 0,
    skip_if_open: bool = True,
) -> T:
    """Run one provider operation with every protection. `retries` > 0 only for idempotent reads."""
    if skip_if_open and await is_open(name):
        raise ProviderUnavailable("CIRCUIT_OPEN", "Temporarily skipped after repeated failures", provider=name)

    async def attempt() -> T:
        sem = await semaphore(name)
        delay = 0.25
        for i in range(retries + 1):
            t0 = time.monotonic()
            try:
                async with sem:
                    res = await asyncio.wait_for(factory(), timeout=timeout)
            except asyncio.TimeoutError:
                err: ProviderError = ProviderUnavailable("TIMEOUT", f"No answer within {timeout:.0f}s", provider=name)
                await record_failure(name, err, int((time.monotonic() - t0) * 1000))
                if i < retries:
                    await asyncio.sleep(delay + random.uniform(0, delay))
                    delay *= 2
                    continue
                raise err from None
            except ProviderError as e:
                await record_failure(name, e, int((time.monotonic() - t0) * 1000))
                if i < retries and e.kind in ("unavailable", "upstream"):
                    await asyncio.sleep(delay + random.uniform(0, delay))
                    delay *= 2
                    continue
                raise
            await record_success(name, int((time.monotonic() - t0) * 1000))
            return res
        raise AssertionError("unreachable")  # pragma: no cover

    if flight_key:
        return await single_flight(f"{name}:{op}:{flight_key}", attempt)
    return await attempt()
