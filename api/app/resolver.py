"""Title -> ranked, playable sources. Yields events for Server-Sent Events:
start, indexer, streams (interim/final), warning, error, done."""

import asyncio
import json
import logging
import re
import time
from collections.abc import AsyncIterator

from .adult import is_adult
from .language import is_english
from . import advanced, indexers as ix_mod, library, settings_store as store, smart
from .providers import registry
from .providers.errors import ProviderError
from .indexers import Candidate
from .rds import redis
from .release import browser_friendly, is_blocked, parse, passes, pick_file, score

log = logging.getLogger("marquee.resolver")
CACHE_VERSION = "v8"  # v7: English-only option; v6: adult releases filtered (v3: releases that say they are a different film)

# Same-name releases that announce they aren't the film the IMDb id points at, e.g. "(NOT The Chris Nolan FILM)".
_NOT_THIS = re.compile(r"\bnot[\s._-]+the[\s._-]+[\w'.-]+(?:[\s._-]+[\w'.-]+){0,3}?[\s._-]+(?:film|movie)\b", re.I)


def to_item(c: Candidate, q: dict) -> dict:
    rel = parse(c.title, c.filename)
    item = {
        "hash": c.hash,
        "title": c.title or c.filename,
        "size": c.size,
        "seeders": c.seeders,
        "cached": bool(c.cached),
        "owned": c.owned,
        "indexers": sorted(c.indexers),
        "release": rel.to_dict(),
        "score": score(rel, seeders=c.seeders, cached=bool(c.cached), owned=c.owned, q=q),
    }
    if getattr(c, "providers", None):
        item["providers"] = list(c.providers)  # type: ignore[attr-defined]
    if not c.cached and getattr(c, "maybe", None):
        item["cache"] = "unknown"  # may be cached on a provider that can only tell when the torrent is added
        item["providers"] = list(c.maybe)  # type: ignore[attr-defined]
        item["score"] += 400  # below every confirmed-cached source (+1000), above plainly uncached ones
    return item


def _trusted(pool: dict[str, Candidate], media_type: str, imdb_answered: bool) -> list[Candidate]:
    """Library matches are by name and year only, so a same-named film (a mockbuster, a remake) can slip in.
    Indexers are queried by IMDb id: once one has answered for a film, drop library hits none of them confirm."""
    if media_type != "movie" or not imdb_answered:
        return list(pool.values())
    return [c for c in pool.values() if c.indexers - {"library"}]


def rank(pool: dict[str, Candidate], q: dict, media_type: str = "tv", imdb_answered: bool = False, title: str = "") -> tuple[list[dict], int]:
    """Rank the whole set first, then filter. Returns (items, hidden_uncached_count)."""
    items, relaxed, hidden = [], [], 0
    if q.get("english_only"):
        # English releases only, unless a title has none at all (a film not made in English): then its
        # original-language releases are better than an empty list.
        eng = {h for h, c in pool.items() if is_english(c.title, c.filename, title=title)}
        if any(pool[h].cached for h in eng):
            pool = {h: c for h, c in pool.items() if h in eng}
    for c in _trusted(pool, media_type, imdb_answered):
        if _NOT_THIS.search(c.title) or _NOT_THIS.search(c.filename):
            continue
        rel = parse(c.title, c.filename)
        if is_blocked(rel, q):
            continue
        if not c.cached and not (q["allow_uncached_add"] and not q["cached_only"]) and not getattr(c, "maybe", None):
            hidden += 1
            continue
        it = to_item(c, q)
        (items if passes(rel, q) else relaxed).append(it)
    items.sort(key=lambda i: i["score"], reverse=True)
    if not items:  # nothing at the requested quality: show the best of what exists
        relaxed.sort(key=lambda i: i["score"], reverse=True)
        items = relaxed[:20]
    # The list is capped, and for big films the top by quality is all 50-65 GB 4K remuxes (TrueHD, Dolby Vision)
    # that most devices must transcode. Keep room for the best light releases that play without TorBox.
    cap = q["max_results"]
    friendly = [i for i in items if i["cached"] and browser_friendly(parse(i["title"], ""))][:20]
    keep = items[: cap - len([f for f in friendly if f not in items[: cap - 20]])] if len(items) > cap else items
    out = keep + [f for f in friendly if f not in keep]
    out.sort(key=lambda i: i["score"], reverse=True)
    return out[:cap], hidden


async def _mark_cached(pool: dict[str, Candidate]) -> None:
    unknown = [c for c in pool.values() if c.cached is None]
    if not unknown:
        return
    # Cap what we ask providers about: best-looking 300 by a cheap pre-score (3 parallel calls per provider).
    unknown.sort(key=lambda c: score(parse(c.title, c.filename), seeders=c.seeders, cached=False, owned=False, q=_PRE_Q), reverse=True)
    hashes = [c.hash for c in unknown[:300]]
    status, where, maybe = await _cache_across_providers(hashes)
    for c in unknown:
        if c.hash in status:
            c.cached = status[c.hash]
        if where.get(c.hash):
            c.providers = where[c.hash]  # type: ignore[attr-defined]
        if maybe and not c.cached:
            # A configured provider can't be asked in advance (no cache-check API): it may still have it.
            c.maybe = maybe  # type: ignore[attr-defined]
    lib_hits = await redis.hmget("lib:hashes", [c.hash for c in unknown])
    for c, tid in zip(unknown, lib_hits):
        if tid:
            c.owned, c.cached = True, True


async def _cache_across_providers(hashes: list[str]) -> tuple[dict[str, bool], dict[str, list[str]], list[str]]:
    """(hash -> cached anywhere, hash -> providers that have it, providers that can only tell at add time).
    Providers are asked in parallel with hard timeouts; one failing provider never sinks the rest. With a single
    provider its error propagates exactly as before."""
    ps = await registry.ordered()
    if not ps:
        ps = [registry.get("torbox")]  # unconfigured: TorBox raises its usual NO_KEY error
    askable = [p for p in ps if p.supports("cache_check")]
    maybe = [p.name for p in ps if not p.supports("cache_check")]
    if not askable:
        return {}, {}, maybe
    if len(askable) == 1 and not maybe:
        st = await registry.call(askable[0], "cached_status", hashes, flight=False)
        return st, {h: [askable[0].name] for h, v in st.items() if v}, []
    outcomes = await asyncio.gather(*(registry.call(p, "cached_status", hashes, flight=False) for p in askable), return_exceptions=True)
    status: dict[str, bool] = {}
    where: dict[str, list[str]] = {}
    errors = []
    for p, res in zip(askable, outcomes):
        if isinstance(res, BaseException):
            errors.append(res)
            log.info("cache check skipped for %s: %s", p.name, getattr(res, "code", type(res).__name__))
            continue
        for h, v in res.items():
            status[h] = status.get(h, False) or v
            if v:
                where.setdefault(h, []).append(p.name)
    if errors and len(errors) == len(askable) and not maybe:
        raise errors[0]
    return status, where, maybe


_PRE_Q = {"prefer_hdr": False, "browser_bias": 50}


def _ready(items: list[dict], reason: str, t0: float) -> dict:
    """The player may start now: `best` is the top source so far (the list may still improve)."""
    return {"type": "ready", "reason": reason, "best": items[0]["hash"] if items else None,
            "ms": int((time.monotonic() - t0) * 1000), "items": items[:10]}


def _label(e: ProviderError) -> str:
    try:
        return registry.get(e.provider).label
    except KeyError:
        return "The provider"


async def resolve(meta: dict, season: int | None, episode: int | None, ip: str) -> AsyncIterator[dict]:
    q = await store.quality()
    imdb, mt = meta["imdb_id"], meta["type"]
    ck = f"streams:{CACHE_VERSION}:{imdb}:{season or 0}:{episode or 0}"

    yield {"type": "start", "title": meta["title"]}
    hit = await redis.get(ck)
    if hit:
        data = json.loads(hit)
        yield {"type": "streams", "final": True, "items": data["items"], "hidden": data["hidden"], "from_cache": True}
        yield {"type": "done"}
        return

    # While this discovery runs, other requests for the same title (the player's /api/playback/plan) read the
    # list found so far instead of starting a second discovery against the same indexers and providers.
    await redis.setex(f"{ck}:busy", 90, "1")
    pool: dict[str, Candidate] = {}
    for c in await library.match(meta["title"], meta.get("year"), mt, season, episode):
        pool[c.hash] = c
    title = meta["title"]
    if pool and mt != "movie":  # a film's name-only library hits wait for an indexer to confirm them
        items, hidden = rank(pool, q, title=title)
        yield {"type": "streams", "final": False, "items": items, "hidden": hidden}

    indexers = [i for i in await store.indexers() if i.get("enabled")]

    async def run(ix: dict):
        t0 = time.monotonic()
        try:
            res = await ix_mod.fetch(ix, mt, imdb, season, episode)
            return ix["name"], res, None, int((time.monotonic() - t0) * 1000)
        except Exception as e:  # noqa: BLE001
            return ix["name"], [], type(e).__name__, int((time.monotonic() - t0) * 1000)

    tasks = {asyncio.create_task(run(ix)): ix["name"] for ix in indexers}
    failed_all = True
    answered = False  # has any indexer returned results for this IMDb id?
    # Progressive discovery: once a good-enough source is listed, wait at most good_enough_wait_s more before telling
    # the player it can start ("ready"); later indexers still stream in. Nothing waits past discovery_timeout_s.
    rt = (await advanced.get()).runtime
    t0 = time.monotonic()
    deadline = t0 + rt.discovery_timeout_s
    good_at: float | None = None
    ready_sent = False
    items: list[dict] = []
    pending = set(tasks)
    skipped: list[str] = []
    try:
        while pending:
            now = time.monotonic()
            until = deadline if good_at is None or ready_sent else min(deadline, good_at + rt.good_enough_wait_s)
            if until - now <= 0:
                if not ready_sent and good_at is not None:
                    ready_sent = True
                    yield _ready(items, "good_enough", t0)
                    continue
                break
            done, pending = await asyncio.wait(pending, timeout=until - now, return_when=asyncio.FIRST_COMPLETED)
            for fut in done:
                name, res, err, ms = fut.result()
                failed_all = failed_all and err is not None
                answered = answered or bool(res)
                for c in res:
                    if is_adult(f"{c.title} {c.filename}", title):  # never list adult releases
                        continue
                    if c.hash in pool:
                        pool[c.hash].merge(c)
                    else:
                        pool[c.hash] = c
                yield {"type": "indexer", "name": name, "count": len(res), "ms": ms, "error": err}
                try:
                    await _mark_cached(pool)
                except ProviderError as e:
                    yield {"type": "error", "code": e.code, "message": e.detail or f"{_label(e)} is unavailable"}
                    return
                items, hidden = rank(pool, q, mt, answered, title)
                await redis.setex(f"{ck}:partial", 90, json.dumps({"items": items}))
                yield {"type": "streams", "final": False, "items": items, "hidden": hidden}
                if good_at is None and smart.good_enough(items, min(1080, max(720, q["min_resolution"]))):
                    good_at = time.monotonic()
        skipped = sorted(tasks[t] for t in pending)
    finally:
        for t in tasks:
            t.cancel()
        await redis.delete(f"{ck}:busy")

    items, hidden = rank(pool, q, mt, answered, title)
    if skipped:
        yield {"type": "warning", "message": "Some indexers were too slow and were skipped", "skipped": skipped}
    if indexers and failed_all and not pool:
        yield {"type": "warning", "message": "All indexers failed to respond"}
    else:
        await redis.setex(ck, (min(600, rt.stream_cache_minutes * 60) if skipped else rt.stream_cache_minutes * 60) if items else 120, json.dumps({"items": items, "hidden": hidden}))
    if not ready_sent and items:
        yield _ready(items, "timeout" if skipped else "complete", t0)
    yield {"type": "streams", "final": True, "items": items, "hidden": hidden}
    yield {"type": "done"}

    if items:
        film = (meta.get("title") or "", meta.get("year")) if mt == "movie" else None
        asyncio.create_task(_prewarm(items[0], season, episode, ip, film))


async def _prewarm(top: dict, season: int | None, episode: int | None, ip: str, film: tuple[str, int | None] | None = None) -> None:
    """If the best source is already in the library, have its direct link ready before Play."""
    try:
        item = await library.item_by_hash(top["hash"])
        if not item:
            return
        f = pick_file(item["files"], season, episode, *(film or (None, None)))
        if not f:
            return
        ck = f"play:{top['hash']}:{f['id']}:{ip}"
        if await redis.exists(ck):
            return
        lp = registry.get(await library.provider_name())
        if lp.name != "torbox":
            return  # only TorBox links were ever pre-warmed (other providers' links are fetched on Play)
        url = await lp.download_url(item["id"], f["id"], ip or None)
        await redis.setex(ck, 480, url)
    except Exception as e:  # noqa: BLE001
        log.debug("prewarm skipped: %s", e)


# --- source authorisation ----------------------------------------------------------------------------------
# /play only accepts a hash the resolver listed for that same title (or a library item matching it), so a viewer
# can't make the server add or stream arbitrary torrents on the owner's account.

OFFERED_TTL = 24 * 3600


def _offered_key(meta: dict, season: int | None, episode: int | None) -> str:
    return f"offered:{meta.get('imdb_id') or meta.get('id')}:{season or 0}:{episode or 0}"


async def remember_offered(meta: dict, season: int | None, episode: int | None, hashes: list[str]) -> None:
    if not hashes:
        return
    key = _offered_key(meta, season, episode)
    await redis.sadd(key, *[h.lower() for h in hashes])
    await redis.expire(key, OFFERED_TTL)


async def was_offered(meta: dict, season: int | None, episode: int | None, info_hash: str, wait: float = 12.0) -> bool:
    key = _offered_key(meta, season, episode)
    if await redis.sismember(key, info_hash):
        return True
    try:
        lib = await library.match(meta.get("title") or "", meta.get("year"), meta.get("type") or ("tv" if season is not None else "movie"), season, episode)
        if any(c.hash.lower() == info_hash for c in lib):
            return True
    except Exception:  # noqa: BLE001
        pass
    # The watch page opens the source list and may press Play before the list has arrived (a shared or reloaded
    # watch URL): give the running resolver a moment to list it.
    deadline = time.monotonic() + wait
    while time.monotonic() < deadline:
        await asyncio.sleep(0.4)
        if await redis.sismember(key, info_hash):
            return True
    return False
