"""Playback failure handling (Phase 4): bounded exclusions with cool-down, and the recovery ladder.

Master ladder:  recover_session -> refresh_url -> reconnect -> alt_engine -> provider_transcode -> next_source
                -> next_provider -> lower_quality
Each failure kind walks its own subset, in master order, except where the failure names its cause:
throughput problems try `lower_quality` before other sources, provider faults try `next_provider` before
`next_source` (the same release elsewhere is the smallest change).

Bounds (loop prevention)
- in-source steps (recover_session, refresh_url, reconnect, alt_engine, provider_transcode): at most once per
  playback session per (hash, provider);
- switching steps (next_source, next_provider, lower_quality): at most `max_retries` per session in total;
- a session never gets more than 4 * max_retries + 6 answers; then "give_up";
- a (hash, provider) pair the session already tried is never offered again.
State lives in Redis with TTLs: per-session 6 h, per-title hash cool-downs and per-hash provider cool-downs bounded
in size, failure counters 7 days.
"""

from __future__ import annotations

import json
import time
from typing import Literal

from .rds import redis

Kind = Literal["network_interrupt", "url_expired", "upstream_failure", "unsupported_format", "decoder_error",
               "insufficient_throughput", "software_decode_overload", "missing_audio", "persistent_buffering",
               "wrong_content"]
Action = Literal["recover_session", "refresh_url", "reconnect", "alt_engine", "provider_transcode", "next_source",
                 "next_provider", "lower_quality", "choose_source", "give_up"]

MASTER: list[str] = ["recover_session", "refresh_url", "reconnect", "alt_engine", "provider_transcode",
                     "next_source", "next_provider", "lower_quality"]
# The provider's transcode comes after trying other sources: another release usually plays on the device itself
# (fast start, full quality, nothing relayed through the server), while the transcode is slow and relayed.
LADDERS: dict[str, list[str]] = {
    "network_interrupt": ["recover_session", "refresh_url", "reconnect", "next_provider", "next_source"],
    "url_expired": ["refresh_url", "next_provider", "next_source"],
    "upstream_failure": ["refresh_url", "reconnect", "next_provider", "next_source"],
    "unsupported_format": ["alt_engine", "next_source", "provider_transcode"],
    "decoder_error": ["recover_session", "alt_engine", "next_source", "lower_quality", "provider_transcode"],
    "insufficient_throughput": ["reconnect", "lower_quality", "next_provider", "next_source"],
    "software_decode_overload": ["alt_engine", "lower_quality", "next_source", "provider_transcode"],
    "missing_audio": ["alt_engine", "next_source", "provider_transcode"],
    "persistent_buffering": ["reconnect", "next_provider", "lower_quality", "next_source"],
    "wrong_content": ["next_source"],
}
IN_SOURCE = {"recover_session", "refresh_url", "reconnect", "alt_engine", "provider_transcode"}
SWITCH = {"next_source", "next_provider", "lower_quality"}

# Cool-downs (seconds). Title-scoped: the release itself is bad for this title. Provider-scoped: this provider
# failed to deliver this hash. Device-specific kinds (decoder, format, CPU, throughput) only exclude within the session.
TITLE_COOLDOWN = {"wrong_content": 7 * 86400, "upstream_failure": 1800, "missing_audio": 86400}
PROVIDER_COOLDOWN = {"upstream_failure": 1800, "persistent_buffering": 900, "url_expired": 0, "network_interrupt": 300}
SESSION_TTL = 6 * 3600
MAX_SET = 50
FAIL_TTL = 7 * 86400


def title_key(media_type: str, tmdb_id: int, season: int | None, episode: int | None) -> str:
    return f"{media_type}:{tmdb_id}:{season or 0}:{episode or 0}"


# --- exclusions ---------------------------------------------------------------------------------------------------


async def _zadd_bounded(key: str, member: str, until: float, ttl: int) -> None:
    now = time.time()
    pipe = redis.pipeline()
    pipe.zremrangebyscore(key, 0, now)
    pipe.zadd(key, {member: until})
    pipe.zremrangebyrank(key, 0, -(MAX_SET + 1))  # keep the latest MAX_SET (by expiry)
    pipe.expire(key, ttl)
    await pipe.execute()


async def excluded_hashes(tkey: str | None) -> set[str]:
    if not tkey:
        return set()
    return set(await redis.zrangebyscore(f"pb:excl:{tkey}", time.time(), "+inf"))


async def excluded_providers(info_hash: str) -> set[str]:
    return set(await redis.zrangebyscore(f"pb:exprov:{info_hash.lower()}", time.time(), "+inf"))


async def failure_counts(hashes: list[str]) -> dict[str, int]:
    if not hashes:
        return {}
    vals = await redis.mget([f"pb:fail:{h}" for h in hashes])
    return {h: int(v) for h, v in zip(hashes, vals) if v}


async def record(kind: str, tkey: str, info_hash: str, provider: str | None) -> None:
    h = info_hash.lower()
    if kind not in ("network_interrupt", "url_expired"):  # transient: don't count against the release
        await redis.incr(f"pb:fail:{h}")
        await redis.expire(f"pb:fail:{h}", FAIL_TTL)
    if (cd := TITLE_COOLDOWN.get(kind)):
        await _zadd_bounded(f"pb:excl:{tkey}", h, time.time() + cd, cd)
    if provider and (cd := PROVIDER_COOLDOWN.get(kind)):
        await _zadd_bounded(f"pb:exprov:{h}", provider, time.time() + cd, cd)


# --- session state ---------------------------------------------------------------------------------------------------


def _skey(link_id: int, session_id: str) -> str:
    return f"pb:sess:{link_id}:{session_id}"


async def session(link_id: int, session_id: str) -> dict:
    raw = await redis.get(_skey(link_id, session_id))
    return json.loads(raw) if raw else {"steps": {}, "switches": 0, "answers": 0, "tried": []}


async def save_session(link_id: int, session_id: str, s: dict) -> None:
    s["tried"] = s["tried"][-30:]
    await redis.setex(_skey(link_id, session_id), SESSION_TTL, json.dumps(s))


def tried_pair(s: dict, info_hash: str, provider: str | None) -> bool:
    return [info_hash.lower(), provider or ""] in s["tried"]


def mark_tried(s: dict, info_hash: str, provider: str | None) -> None:
    pair = [info_hash.lower(), provider or ""]
    if pair not in s["tried"]:
        s["tried"].append(pair)


# --- the ladder ------------------------------------------------------------------------------------------------------


def next_step(kind: str, s: dict, info_hash: str, provider: str | None, *, max_retries: int, auto_switch: bool,
              can_transcode: bool, on_transcode: bool, alt_engine_available: bool, other_providers: bool,
              lower_available: bool) -> str:
    """Pure: the next action for this failure given what this session already did."""
    if s["answers"] >= 4 * max_retries + 6:
        return "give_up"
    pair = f"{info_hash.lower()}:{provider or ''}"
    used = set(s["steps"].get(pair, []))
    ask = False
    for step in LADDERS.get(kind, ["next_source"]):
        if step in IN_SOURCE:
            if step in used:
                continue
            if step == "provider_transcode" and (not can_transcode or on_transcode):
                continue
            if step == "alt_engine" and not alt_engine_available:
                continue
            return step
        # switching: when no switch is possible, carry on down the ladder (the provider's transcode is the last
        # resort after the other sources), and only then give up or hand the choice to the viewer.
        if s["switches"] >= max_retries:
            continue
        if step == "next_provider" and not other_providers:
            continue
        if step == "lower_quality" and not lower_available:
            continue
        if not auto_switch:
            ask = True
            continue
        return step
    return "choose_source" if ask else "give_up"


def apply(s: dict, step: str, info_hash: str, provider: str | None) -> None:
    s["answers"] += 1
    if step in IN_SOURCE:
        s["steps"].setdefault(f"{info_hash.lower()}:{provider or ''}", []).append(step)
    elif step in SWITCH:
        s["switches"] += 1
