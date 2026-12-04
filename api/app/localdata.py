"""Files in the data volume (/data in Docker; MARQUEE_DATA_DIR overrides it for tests and bare-metal runs).

Everything here survives a restore: the restore replaces database rows and the session secret, never these
local keys, so migration state stays readable on a destination whose secret was just replaced.
"""

import base64
import json
import os
import secrets
from pathlib import Path

from cryptography.fernet import Fernet


def data_dir() -> Path:
    return Path(os.environ.get("MARQUEE_DATA_DIR", "/data"))


def sub(*parts: str) -> Path:
    p = data_dir().joinpath(*parts)
    p.mkdir(parents=True, exist_ok=True, mode=0o700)
    return p


def secret_path() -> Path:
    return data_dir() / "session_secret"


def atomic_write(path: Path, data: bytes, mode: int = 0o600) -> None:
    """Write-then-rename with fsync of the file and its directory: after a crash the file holds either the old or
    the new content, never a mix."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()
    try:
        dfd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:  # some filesystems (and Windows) can't fsync a directory
        pass


def write_json(path: Path, value: dict) -> None:
    atomic_write(path, json.dumps(value, indent=1, sort_keys=True).encode())


def read_json(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def _local_fernet() -> Fernet:
    """Instance-local key (never in a backup) for migration secrets kept in the database."""
    p = data_dir() / "instance_key"
    if not p.exists():
        try:
            atomic_write(p, base64.urlsafe_b64encode(secrets.token_bytes(32)))
        except FileExistsError:
            pass
    return Fernet(p.read_bytes().strip())


def seal_local(value: dict) -> str:
    return _local_fernet().encrypt(json.dumps(value).encode()).decode()


def open_local(blob: str | None) -> dict:
    if not blob:
        return {}
    return json.loads(_local_fernet().decrypt(blob.encode()))
