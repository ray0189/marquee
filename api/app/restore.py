"""Safe restore: the API only *stages* a validated restore; it is *applied* while Marquee is stopped.

    online (API)      stage()   validate the whole file, check compatibility and the signing-secret policy,
                                keep the derived key for the apply step, write <data>/restore/pending.json
    offline           apply()   run by the api/worker container entrypoint before the app starts
                                (`python -m app.restore boot`), or by hand:
                                `docker compose run --rm --no-deps api python -m app.restore apply`

apply():
  1. takes a PostgreSQL advisory lock (other containers starting at the same time wait) and refuses if any other
     Marquee process is connected (application_name 'marquee-app'): it never replaces data under a live API/worker;
  2. re-checks the staged file's sha256;
  3. writes a recovery backup of the current data (mandatory; the restore stops if it fails);
  4. replaces every backed-up table in ONE transaction, which also inserts a restore_journal row;
  5. after commit, writes the session secret atomically (write, fsync, rename) — the previous one is kept as
     session_secret.prev;
  6. clears the journal file.
A crash between 4 and 5 is detected on the next start (journal says "db", restore_journal has the row) and the
secret write is completed; a crash before the commit leaves the old data and the old secret untouched.

Redis and Meilisearch are caches and are not restored: per-link/device cache keys are dropped after a restore,
the library index is rebuilt by the worker's sync and the search index by its daily ingest.
"""

import os
import sys

if __name__ == "__main__":  # before app.db is imported: identify this process to the "others connected" check
    os.environ.setdefault("MARQUEE_DB_APPNAME", "marquee-restore")

import argparse
import asyncio
import fcntl
import getpass
import hashlib
import json
import logging
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy import delete, text

from .backup_crypto import BackupError, KeySpec, Writer, file_sha256, read_header
from .backup_data import BY_NAME, TABLES, PayloadWriter, Reader, reset_sequences, secret_fingerprint, validate
from .localdata import atomic_write, data_dir, read_json, secret_path, sub, write_json
from .version import APP_VERSION, SCHEMA_VERSION

log = logging.getLogger("marquee.restore")

CONFIRM_PHRASE = "REPLACE ALL DATA"
LOCK_KEY = 7240532
EXIT_OK, EXIT_NOTHING, EXIT_BUSY, EXIT_FAILED = 0, 0, 3, 1


def rdir() -> Path:
    return sub("restore")


def pending_path() -> Path:
    return data_dir() / "restore" / "pending.json"


def journal_path() -> Path:
    return data_dir() / "restore" / "journal.json"


def _secret_env_managed() -> bool:
    """SESSION_SECRET from .env/compose (not the generated file): restore can't replace it."""
    v = os.environ.get("SESSION_SECRET", "")
    return bool(v) and not (secret_path().exists() and secret_path().read_text().strip() == v)


def current_secret() -> str:
    from .config import cfg

    return cfg.session_secret


# --- staging (online) -----------------------------------------------------------------------------------------


def convert_legacy(raw: bytes, password: str, out: Path, key: KeySpec) -> None:
    """Re-seal a format v1 (PR #2 JSON/Fernet) backup as v2 so the rest of the pipeline is identical."""
    from .portable_backup import unseal

    try:
        payload = unseal(raw, password)
    except ValueError as e:
        raise BackupError("WRONG_PASSWORD", "Wrong password, or a damaged version 1 backup.") from e

    created = payload.get("created_at") or datetime.now(timezone.utc).isoformat()
    with open(out, "wb") as f:
        w = Writer(f, key, {"created_at": created, "app_version": "v1-import", "schema_version": 1, "kind": "upload"})
        pw = PayloadWriter(w, payload["secret"], "upload", schema_version=1, app_version="v1-import")
        for name, rs in payload["tables"].items():
            for r in rs:
                pw.add(BY_NAME[name], r)
        pw.finish()
        w.close()


def inspect_file(path: Path, password: str | None = None, master: bytes | None = None) -> dict:
    """Full validation (decrypts everything) and a restore preview. Raises BackupError."""
    with open(path, "rb") as f:
        summary = validate(f, password=password, master=master)
    end, secret = summary["end"], summary.pop("secret")
    try:
        cur = current_secret()
    except Exception:  # noqa: BLE001
        cur = ""
    sha, size = file_sha256(path)
    return {
        "format_version": summary["header"]["format_version"], "app_version": summary["begin"].get("app_version"),
        "schema_version": summary["begin"].get("schema_version"), "created_at": summary["begin"].get("created_at"),
        "kind": summary["begin"].get("kind"), "counts": end.get("counts", {}), "size": size, "sha256": sha,
        "payload_sha256": end.get("payload_sha256"), "plaintext_bytes": end.get("plaintext_bytes"),
        "secret_matches": bool(cur) and secret_fingerprint(secret) == secret_fingerprint(cur),
        "secret_env_managed": _secret_env_managed(),
        "this_app_version": APP_VERSION, "this_schema_version": SCHEMA_VERSION,
        "_secret": secret,
    }


def prepare(path: Path, password: str) -> tuple[Path, KeySpec, dict]:
    """Validate an uploaded/stored backup with its password. Legacy v1 files are converted first.
    Returns (v2 file, key that opens it, preview)."""
    with open(path, "rb") as f:
        try:
            header, _ = read_header(f)
        except BackupError as e:
            if e.code != "LEGACY":
                raise
            header = None
    if header is None:
        raw = path.read_bytes()
        key = KeySpec.raw(os.urandom(32), "v1-import")
        out = path.with_name(path.stem + "-v2.mqbk")
        convert_legacy(raw, password, out, key)
        return out, key, inspect_file(out, master=key.master)
    from .backup_crypto import master_for

    master = master_for(header, password=password)
    return path, KeySpec(master, header["kdf"]), inspect_file(path, master=master)


def stage(path: Path, key: KeySpec, preview: dict, recovery_password: str | None = None,
          recovery_key: KeySpec | None = None, origin: str = "upload", actor: str = "admin") -> dict:
    """Record a validated restore for the offline apply step. The recovery key seals the mandatory pre-restore
    backup of the current data (derived from the same password the admin typed, so it opens with it)."""
    if preview["secret_env_managed"] and not preview["secret_matches"]:
        raise BackupError("SECRET_ENV", "SESSION_SECRET is set in .env and differs from the backup's. Remove it from .env "
                                        "(the restored secret is then kept in the data volume) or set it to the backup's value.")
    if recovery_key is None:
        if not recovery_password:
            raise BackupError("PASSWORD", "A password for the safety backup is required.")
        recovery_key = KeySpec.from_password(recovery_password)
    rid = uuid.uuid4().hex
    d = rdir()
    staged = d / f"staged-{rid}.mqbk"
    shutil.move(path, staged)
    os.chmod(staged, 0o600)
    pending = {
        "id": rid, "staged_at": datetime.now(timezone.utc).isoformat(), "file": staged.name,
        "sha256": file_sha256(staged)[0], "key": key.to_dict(), "recovery_key": recovery_key.to_dict(),
        "origin": origin, "actor": actor, "attempts": 0,
        "preview": {k: v for k, v in preview.items() if not k.startswith("_")},
        "secret_sha256": hashlib.sha256(preview["_secret"].encode()).hexdigest(),
    }
    write_json(pending_path(), pending)
    return public_pending(pending)


def _copy(src: Path, dst: Path) -> None:
    shutil.copyfile(src, dst)
    os.chmod(dst, 0o600)


def public_pending(p: dict | None = None) -> dict | None:
    p = p if p is not None else read_json(pending_path())
    if not p:
        return None
    return {"id": p["id"], "staged_at": p["staged_at"], "origin": p.get("origin"), "preview": p.get("preview"),
            "attempts": p.get("attempts", 0), "last_error": p.get("last_error", ""), "state": p.get("state", "staged")}


def cancel() -> bool:
    p = read_json(pending_path())
    if not p:
        return False
    try:
        (rdir() / p["file"]).unlink()
    except FileNotFoundError:
        pass
    pending_path().unlink(missing_ok=True)
    return True


def last_result() -> dict | None:
    return read_json(data_dir() / "restore" / "last_result.json")


# --- apply (offline) --------------------------------------------------------------------------------------------


class Busy(Exception):
    pass


async def _others_connected(conn) -> int:
    if conn.dialect.name != "postgresql":
        return 0
    q = text("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() "
             "AND application_name = 'marquee-app'")
    return int((await conn.execute(q)).scalar_one())


def _write_secret(secret: str) -> None:
    sp = secret_path()
    if sp.exists():
        atomic_write(sp.with_name("session_secret.prev"), sp.read_bytes())
    atomic_write(sp, secret.encode())


async def _flush_caches() -> None:
    try:
        from .rds import redis

        for pattern in ("link:*", "dev:*", "devok:*", "seen:*", "streams:*", "tb:me"):
            async for k in redis.scan_iter(pattern):
                await redis.delete(k)
        await redis.incr("settings:version")
        await redis.delete("maint:mode")
    except Exception as e:  # noqa: BLE001  (Redis is a cache; entries expire on their own within minutes)
        log.warning("could not clear Redis caches after restore: %s", e)


async def _finish_secret(j: dict) -> None:
    nxt = rdir() / "secret.next"
    if nxt.exists():
        secret = nxt.read_text()
        if hashlib.sha256(secret.encode()).hexdigest() != j.get("secret_sha256"):
            raise BackupError("CORRUPT", "secret.next does not match the journal.")
        _write_secret(secret)
        nxt.unlink()
    j["phase"] = "done"
    write_json(journal_path(), j)


async def recover() -> str | None:
    """Resolve a journal left by an interrupted apply. Returns what happened, or None if there was nothing."""
    from .db import SessionLocal
    from .ops_models import RestoreJournal

    j = read_json(journal_path())
    if not j:
        return None
    if j.get("phase") in ("db", "secret"):
        async with SessionLocal() as s:
            committed = await s.get(RestoreJournal, j["id"]) is not None
        if committed:
            await _finish_secret(j)
            _done(j["id"], True, "completed after an interruption")
            p = read_json(pending_path())
            if p and p["id"] == j["id"]:  # this restore is done: never apply it a second time
                (rdir() / p["file"]).unlink(missing_ok=True)
                pending_path().unlink(missing_ok=True)
            journal_path().unlink(missing_ok=True)
            await _flush_caches()
            return "completed"
    # The data transaction never committed: nothing changed. Drop the journal; pending stays for a retry.
    (rdir() / "secret.next").unlink(missing_ok=True)
    journal_path().unlink(missing_ok=True)
    p = read_json(pending_path())
    if p and p["id"] == j["id"]:
        p["last_error"] = "A previous attempt was interrupted before it changed anything."
        write_json(pending_path(), p)
    return "rolled_back"


def _done(rid: str, ok: bool, detail: str) -> None:
    write_json(data_dir() / "restore" / "last_result.json",
               {"id": rid, "ok": ok, "detail": detail, "at": datetime.now(timezone.utc).isoformat()})


BOOT_WAIT_S = 30


async def apply(wait_s: float = 0) -> int:
    """Apply the staged restore if there is one. Exit codes: 0 done/nothing, 3 refused (app still running),
    1 failed (old data and secret kept)."""
    from .db import engine, init_db

    lock_file = open(sub("restore") / ".lock", "w")
    try:
        fcntl.flock(lock_file, fcntl.LOCK_EX)
        await init_db()
        async with engine.connect() as lockconn:
            if lockconn.dialect.name == "postgresql":
                await lockconn.execute(text("SELECT pg_advisory_lock(:k)"), {"k": LOCK_KEY})
                await lockconn.commit()
            try:
                return await _apply_locked(lockconn, wait_s)
            finally:
                if lockconn.dialect.name == "postgresql":
                    await lockconn.execute(text("SELECT pg_advisory_unlock(:k)"), {"k": LOCK_KEY})
                    await lockconn.commit()
    finally:
        fcntl.flock(lock_file, fcntl.LOCK_UN)
        lock_file.close()


async def _apply_locked(lockconn, wait_s: float) -> int:
    from .db import engine
    from .ops_models import RestoreJournal

    what = await recover()
    if what:
        log.warning("restore journal found: %s", what)
    p = read_json(pending_path())
    if not p:
        return EXIT_NOTHING
    deadline = asyncio.get_event_loop().time() + wait_s
    while (n := await _others_connected(lockconn)) > 0:
        await lockconn.rollback()
        if asyncio.get_event_loop().time() >= deadline:
            msg = (f"{n} other Marquee connection(s) are open: stop the api and worker first "
                   "(docker compose stop api worker), then start them again.")
            p["last_error"] = msg
            write_json(pending_path(), p)
            log.error("restore NOT applied: %s", msg)
            return EXIT_BUSY
        await asyncio.sleep(2)
    await lockconn.rollback()
    staged = rdir() / p["file"]
    p["attempts"] = p.get("attempts", 0) + 1
    write_json(pending_path(), p)
    try:
        if p["attempts"] > 3:
            raise BackupError("ATTEMPTS", "Gave up after 3 attempts; stage the restore again.")
        if not staged.exists() or file_sha256(staged)[0] != p["sha256"]:
            raise BackupError("CORRUPT", "The staged backup changed or disappeared since it was validated.")
        key = KeySpec.from_dict(p["key"])
        # 1. mandatory safety copy of what is about to be replaced
        j = {"id": p["id"], "phase": "recovery", "secret_sha256": p["secret_sha256"], "at": datetime.now(timezone.utc).isoformat()}
        write_json(journal_path(), j)
        from . import backup_service

        rec = backup_service.local_dir() / backup_service.new_name("pre-restore")
        await backup_service.write_backup_file(rec, KeySpec.from_dict(p["recovery_key"]), "pre-restore", secret=current_secret())
        j["recovery_backup"] = rec.name
        # 2. the new secret goes next to the journal before the data commit, so a crash after the commit can finish
        with open(staged, "rb") as f:
            reader = Reader(f, master=key.master)
            begin = reader.first()
            secret = begin["secret"]
            if hashlib.sha256(secret.encode()).hexdigest() != p["secret_sha256"]:
                raise BackupError("CORRUPT", "The staged backup does not match what was validated.")
            atomic_write(rdir() / "secret.next", secret.encode())
            j["phase"] = "db"
            write_json(journal_path(), j)
            # 3. one transaction: wipe + insert + journal row. Any error (including a failed integrity check while
            #    streaming) rolls everything back.
            async with engine.begin() as conn:
                if conn.dialect.name == "postgresql":
                    names = ", ".join(t.name for t in TABLES)
                    await conn.execute(text(f"LOCK TABLE {names} IN ACCESS EXCLUSIVE MODE"))
                for t in reversed(TABLES):
                    await conn.execute(delete(t))
                batch: dict[str, list] = {}
                for table, row in reader.rows():
                    batch.setdefault(table.name, []).append(row)
                    if len(batch[table.name]) >= 500:
                        await conn.execute(table.insert(), batch.pop(table.name))
                for name, rows in batch.items():
                    await conn.execute(BY_NAME[name].insert(), rows)
                await reset_sequences(conn)
                await conn.execute(RestoreJournal.__table__.insert().values(
                    id=p["id"], secret_sha256=p["secret_sha256"], origin=p.get("origin", "")[:80]))
        # 4. secret, atomically, after the data commit
        j["phase"] = "secret"
        write_json(journal_path(), j)
        await _finish_secret(j)
        journal_path().unlink(missing_ok=True)
        staged.unlink(missing_ok=True)
        pending_path().unlink(missing_ok=True)
        _done(p["id"], True, f"restored {sum((p['preview'].get('counts') or {}).values())} rows; safety backup {rec.name}")
        await _flush_caches()
        await backup_service.prune_recovery()
        log.warning("restore %s applied (safety backup: %s)", p["id"], rec.name)
        return EXIT_OK
    except Exception as e:  # noqa: BLE001
        # Before the commit nothing changed; after it recover() (next start) completes the secret write.
        state = await recover()
        if state == "completed":
            staged.unlink(missing_ok=True)
            pending_path().unlink(missing_ok=True)
            return EXIT_OK
        msg = str(e)[:300] if isinstance(e, (BackupError, OSError)) else f"{type(e).__name__}: {str(e)[:200]}"
        p = read_json(pending_path()) or p
        p["last_error"] = msg
        write_json(pending_path(), p)
        _done(p["id"], False, msg)
        log.error("restore NOT applied (old data and secret kept): %s", msg)
        return EXIT_FAILED


# --- CLI -------------------------------------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    ap = argparse.ArgumentParser(prog="python -m app.restore", description=__doc__.split("\n")[0])
    sp = ap.add_subparsers(dest="cmd", required=True)
    sp.add_parser("boot", help="container entrypoint: finish an interrupted restore and apply a staged one")
    a = sp.add_parser("apply", help="apply the staged restore now (stop api and worker first)")
    a.add_argument("--wait", type=float, default=0, help="seconds to wait for other Marquee processes to stop")
    sp.add_parser("status", help="show the staged restore and the last result")
    sp.add_parser("cancel", help="discard the staged restore")
    f = sp.add_parser("file", help="stage a backup file from the command line (asks for its password)")
    f.add_argument("path", type=Path)
    args = ap.parse_args(argv)
    if args.cmd == "status":
        print(json.dumps({"pending": public_pending(), "last_result": last_result(), "journal": read_json(journal_path())}, indent=1))
        return 0
    if args.cmd == "cancel":
        print("cancelled" if cancel() else "nothing staged")
        return 0
    if args.cmd == "file":
        pw = getpass.getpass("Backup password: ")
        try:
            path, key, preview = prepare(args.path, pw)
            print(json.dumps({k: v for k, v in preview.items() if not k.startswith("_")}, indent=1))
            if input(f"Type {CONFIRM_PHRASE} to stage this restore: ") != CONFIRM_PHRASE:
                print("cancelled")
                return 1
            tmp = rdir() / f"upload-{uuid.uuid4().hex}.mqbk"
            _copy(path, tmp)
            stage(tmp, key, preview, recovery_password=pw, origin="cli", actor="cli")
        except BackupError as e:
            print(e)
            return 1
        print("Staged. Run: python -m app.restore apply   (with api and worker stopped)")
        return 0
    if args.cmd == "boot":
        if not pending_path().exists() and not journal_path().exists():
            return 0
        # A plain `docker compose restart` stops the old worker in parallel with this check: give it time to go.
        rc = asyncio.run(apply(wait_s=BOOT_WAIT_S))
        return 0 if rc in (EXIT_OK, EXIT_BUSY) else rc  # the app starts either way; the panel shows the reason
    return asyncio.run(apply(wait_s=args.wait))


if __name__ == "__main__":
    sys.exit(main())
