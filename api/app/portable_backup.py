"""Password-encrypted, portable application backups (no Docker socket required)."""
import argparse
import asyncio
import base64
import getpass
import hashlib
import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken
from sqlalchemy import DateTime, func, select, text

from .config import cfg
from .db import engine, init_db
from .models import Device, History, Link, Setting

TABLES = (Link.__table__, Device.__table__, History.__table__, Setting.__table__)
MAX_BYTES = 32 * 1024 * 1024
SECRET = Path("/data/session_secret")


def _cipher(password: str, salt: bytes) -> Fernet:
    if not 12 <= len(password) <= 200 or len(salt) != 16:
        raise ValueError("Use a backup password of 12–200 characters.")
    key = hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=1,
                         dklen=32, maxmem=64 * 1024 * 1024)
    return Fernet(base64.urlsafe_b64encode(key))


def seal(payload: dict, password: str) -> dict:
    salt = os.urandom(16)
    raw = json.dumps(payload, default=lambda v: v.isoformat(), allow_nan=False).encode()
    token = _cipher(password, salt).encrypt(raw).decode()
    result = {"format": "marquee-portable", "version": 1,
              "salt": base64.urlsafe_b64encode(salt).decode(), "data": token}
    if len(json.dumps(result).encode()) > MAX_BYTES:
        raise ValueError("Backup exceeds the portable backup size limit.")
    return result


def unseal(raw: bytes, password: str) -> dict:
    if len(raw) > MAX_BYTES:
        raise ValueError("Backup exceeds the portable backup size limit.")
    try:
        envelope = json.loads(raw)
        if envelope["format"] != "marquee-portable" or envelope["version"] != 1:
            raise ValueError("Unsupported backup format.")
        salt = base64.urlsafe_b64decode(envelope["salt"])
        payload = json.loads(_cipher(password, salt).decrypt(envelope["data"].encode()))
        if payload["version"] != 1 or not isinstance(payload["secret"], str):
            raise ValueError("Unsupported backup contents.")
        if len(payload["secret"]) < 24 or "change" in payload["secret"].lower():
            raise ValueError("Invalid signing secret.")
        if set(payload["tables"]) != {t.name for t in TABLES}:
            raise ValueError("Unexpected backup tables.")
        for table in TABLES:
            rows = payload["tables"][table.name]
            if not isinstance(rows, list):
                raise ValueError("Invalid table data.")
            for row in rows:
                if set(row) != set(table.columns.keys()):
                    raise ValueError("Backup schema differs from this Marquee version.")
                for col in table.columns:
                    if isinstance(col.type, DateTime) and row[col.name] is not None:
                        row[col.name] = datetime.fromisoformat(row[col.name])
        return payload
    except (InvalidToken, KeyError, TypeError, AttributeError, ValueError) as exc:
        raise ValueError("Invalid backup, wrong password, or incompatible schema.") from exc


async def export_backup(password: str) -> dict:
    async with engine.begin() as conn:
        if conn.dialect.name == "postgresql":
            await conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
        tables = {}
        for table in TABLES:
            tables[table.name] = [dict(row) for row in (await conn.execute(select(table))).mappings()]
    payload = {"version": 1, "created_at": datetime.now(timezone.utc).isoformat(),
               "secret": cfg.session_secret, "tables": tables}
    return await asyncio.to_thread(seal, payload, password)


def _write_secret(secret: str) -> None:
    fd, name = tempfile.mkstemp(prefix=".restore-", dir=SECRET.parent)
    try:
        with os.fdopen(fd, "w") as stream:
            stream.write(secret)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, SECRET)
    finally:
        if os.path.exists(name):
            os.unlink(name)


async def restore_fresh(payload: dict) -> None:
    """Offline only. Reject nonempty destinations; never overwrite an existing installation."""
    await init_db()
    if not SECRET.is_file() or SECRET.read_text().strip() != cfg.session_secret:
        raise ValueError("Restore requires a file-managed signing secret; unset SESSION_SECRET first.")
    old = SECRET.read_text().strip()
    changed = False
    try:
        async with engine.begin() as conn:
            if conn.dialect.name != "postgresql":
                raise ValueError("Portable restore currently supports Docker/PostgreSQL only.")
            await conn.execute(text("LOCK TABLE links, devices, history, settings IN ACCESS EXCLUSIVE MODE"))
            for table in TABLES:
                if (await conn.execute(select(func.count()).select_from(table))).scalar_one():
                    raise ValueError("Destination is not empty. Restore into a fresh installation.")
            for table in TABLES:
                rows = payload["tables"][table.name]
                if rows:
                    await conn.execute(table.insert(), rows)
                if "id" in table.columns:
                    # Table names are fixed application constants, never supplied by the backup.
                    await conn.execute(text(
                        f"SELECT setval(pg_get_serial_sequence('{table.name}', 'id'), "
                        f"COALESCE((SELECT MAX(id) FROM {table.name}), 1), "
                        f"EXISTS (SELECT 1 FROM {table.name}))"))
            _write_secret(payload["secret"])
            changed = True
    except BaseException:
        if changed:
            _write_secret(old)
        raise


def main() -> None:
    parser = argparse.ArgumentParser(description="Restore a portable backup to an EMPTY, stopped Marquee installation.")
    parser.add_argument("command", choices=["restore"])
    parser.add_argument("file", type=Path)
    args = parser.parse_args()
    try:
        with args.file.open("rb") as stream:
            raw = stream.read(MAX_BYTES + 1)
        payload = unseal(raw, getpass.getpass("Backup password: "))
        if input("Confirm API, worker and backup are stopped and destination is fresh. Type RESTORE: ") != "RESTORE":
            raise ValueError("Cancelled.")
        asyncio.run(restore_fresh(payload))
        print("Restore complete. Start Marquee and sign in with the restored admin password.")
    except (ValueError, OSError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
