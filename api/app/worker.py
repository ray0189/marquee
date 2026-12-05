"""Background jobs: library index sync (every 5 min) and TMDB -> Meilisearch ingest (daily).

Intervals and ingest concurrency come from the admin "Advanced" settings (runtime.library_sync_minutes,
runtime.search_ingest_hours, runtime.worker_concurrency). The worker writes a heartbeat to Redis
(worker:heartbeat) that the admin Monitor tab reads.
"""

import asyncio
import json
import logging
import os
import time

from . import advanced, library, search, tmdb
from .providers.errors import ProviderError
from .config import cfg
from .db import init_db
from .rds import redis

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("marquee.worker")


_STARTED = time.time()
_loops: dict[str, dict] = {}


async def _runtime() -> advanced.Runtime:
    try:
        return (await advanced.get()).runtime
    except Exception:  # noqa: BLE001  (database briefly unavailable: keep going with defaults)
        return advanced.Runtime()


def _loop_done(name: str, started: float, took_ms: int, interval_s: float, error: str | None = None) -> None:
    st = _loops.setdefault(name, {"runs": 0, "failures": 0})
    st["runs"] += 1
    st["last_run_at"] = round(started)
    st["last_ms"] = took_ms
    st["interval_s"] = interval_s
    if error:
        st["failures"] += 1
        st["last_error"] = error[:120]
    else:
        st["last_ok_at"] = round(time.time())
        st.pop("last_error", None)


async def heartbeat() -> None:
    try:
        await redis.set("worker:heartbeat", json.dumps({"at": time.time(), "pid": os.getpid(), "started_at": round(_STARTED), "loops": _loops}), ex=86400)
    except Exception:  # noqa: BLE001
        log.debug("heartbeat write failed", exc_info=True)


async def heartbeat_loop() -> None:
    while True:
        await heartbeat()
        await asyncio.sleep(30)


async def library_loop() -> None:
    while True:
        if await _paused():
            await asyncio.sleep(30)
            continue
        interval = (await _runtime()).library_sync_minutes * 60
        t0, started, err = time.monotonic(), time.time(), None
        try:
            res = await library.sync()
            log.info("library sync: %s", res)
        except ProviderError as e:  # TorBoxError is a ProviderError
            log.warning("library sync skipped: %s", e)
            err = f"provider: {e.code}"
        except Exception as e:  # noqa: BLE001
            log.exception("library sync failed")
            err = type(e).__name__
        _loop_done("library_sync", started, round((time.monotonic() - t0) * 1000), interval, err)
        await heartbeat()
        await asyncio.sleep(interval)


async def ingest() -> None:
    sem = asyncio.Semaphore(max(1, _concurrency))
    total = 0

    async def page(mt: str, sort: str, n: int) -> None:
        nonlocal total
        async with sem:
            try:
                params = {"sort_by": sort, "page": n, "include_adult": "false"}
                if sort.startswith("vote_count"):
                    params["vote_count.gte"] = 500
                data = await tmdb.req(f"/discover/{mt}", params, ttl=0)
            except Exception as e:  # noqa: BLE001
                log.debug("ingest page failed %s %s %s: %s", mt, sort, n, e)
                return
        cards = tmdb.cards(data.get("results", []), mt)
        await search.upsert(cards)
        total += len(cards)

    jobs = []
    for mt in ("movie", "tv"):
        jobs += [page(mt, "popularity.desc", n) for n in range(1, cfg.ingest_pages + 1)]
        jobs += [page(mt, "vote_count.desc", n) for n in range(1, 101)]
    await asyncio.gather(*jobs)
    await redis.set("search:last_ingest", str(int(time.time())))
    log.info("search ingest finished: ~%d titles upserted", total)


async def ingest_loop() -> None:
    while True:
        if await _paused():
            await asyncio.sleep(30)
            continue
        every = (await _runtime()).search_ingest_hours * 3600
        t0, started, err, ran = time.monotonic(), time.time(), None, False
        try:
            if await search.ensure_index():
                last = await redis.get("search:last_ingest")
                empty = (await search.count() or 0) == 0
                if empty or not last or time.time() - int(last) > every:
                    log.info("starting search ingest")
                    ran = True
                    await ingest()
            else:
                log.warning("meilisearch not reachable, retrying")
                err = "meilisearch unreachable"
        except Exception as e:  # noqa: BLE001
            log.exception("ingest failed")
            err = type(e).__name__
        if ran or err:
            _loop_done("search_ingest", started, round((time.monotonic() - t0) * 1000), every, err)
        await heartbeat()
        await asyncio.sleep(3600)  # checks hourly whether the refresh interval has passed


_concurrency = advanced.Runtime().worker_concurrency


async def backup_loop() -> None:
    """Scheduled encrypted backups (Admin -> Backup & Restore). Checks once a minute whether one is due."""
    from . import backup_service

    while True:
        if await _paused():
            await asyncio.sleep(30)
            continue
        try:
            run = await backup_service.scheduled_tick()
            if run:
                log.info("scheduled backup: %s %s", run["status"], run["filename"])
        except Exception:  # noqa: BLE001
            log.exception("scheduled backup check failed")
        await asyncio.sleep(60)


async def _paused() -> bool:
    """Frozen, standby or deactivated (migration): background jobs stop writing. Checked before every run."""
    from . import maintenance

    try:
        return await maintenance.worker_paused()
    except Exception:  # noqa: BLE001  (database briefly away: the jobs below fail and retry on their own)
        return False


async def migration_loop() -> None:
    """Drives the source side of a migration (transfer, handover, acknowledgements). Runs in every mode."""
    from . import migration

    while True:
        try:
            await migration.tick_all()
        except Exception:  # noqa: BLE001
            log.exception("migration step failed")
        await asyncio.sleep(5)


async def main() -> None:
    global _concurrency
    await init_db()
    _concurrency = (await _runtime()).worker_concurrency  # read once at start (listed in advanced.RESTART_REQUIRED)
    log.info("worker started: ingest concurrency %d", _concurrency)
    await asyncio.gather(library_loop(), ingest_loop(), heartbeat_loop(), backup_loop(), migration_loop())


if __name__ == "__main__":
    asyncio.run(main())
