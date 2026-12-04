"""Marquee backup file format v2: a password-sealed stream of AES-256-GCM chunks.

Why not Fernet (format v1, PR #2)? Fernet needs the whole plaintext in memory, base64-inflates it by a third and
caps practical sizes; a 2 GB VPS should be able to back up a large watch history without holding it twice in RAM.
This is the "STREAM" construction (Hoang, Reyhanitabar, Rogaway, Vizár 2015) on AES-GCM from `cryptography`:

    file   = MAGIC(8) | u32 header_len | header JSON | chunk*
    chunk  = u32 len | AES-256-GCM(key, nonce = prefix(7) | counter(u32 BE) | last(1), plaintext, AAD)
    AAD    = SHA-256(MAGIC | header)            (binds every chunk to the header: versions, KDF, created_at)

The counter stops chunks being reordered or dropped, the `last` flag stops truncation (a file without a final
chunk, or with bytes after it, is rejected), and the header can't be edited without every chunk failing.
Key: scrypt(password; N=2^15, r=8, p=1) -> 32-byte master -> HKDF-SHA256 -> AES key and a key-check value.
The key-check value only lets us say "wrong password" instead of "corrupted"; it reveals nothing that trying
the first chunk wouldn't.
"""

import base64
import hashlib
import json
import os
import struct
from collections.abc import Iterator
from typing import BinaryIO

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

MAGIC = b"MQBK\x00\x02\r\n"
FORMAT = "marquee-backup"
FORMAT_VERSION = 2
CHUNK = 256 * 1024
MAX_HEADER = 64 * 1024
SCRYPT = {"n": 2**15, "r": 8, "p": 1}


class BackupError(ValueError):
    """Raised for anything wrong with a backup file. `code` is stable for the UI and tests."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _hkdf(master: bytes, info: bytes, n: int = 32) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=n, salt=None, info=info).derive(master)


def scrypt_master(password: str, salt: bytes, n: int = SCRYPT["n"], r: int = SCRYPT["r"], p: int = SCRYPT["p"]) -> bytes:
    if not 12 <= len(password) <= 200:
        raise BackupError("PASSWORD", "Use a backup password of 12–200 characters.")
    if not (2**14 <= n <= 2**20 and r == 8 and 1 <= p <= 4):  # refuse absurd parameters from a crafted header
        raise BackupError("FORMAT", "Unsupported key derivation parameters.")
    return hashlib.scrypt(password.encode(), salt=salt, n=n, r=r, p=p, dklen=32, maxmem=256 * 1024 * 1024)


class KeySpec:
    """What a writer needs: the 32-byte master key and the KDF description that goes into the header."""

    def __init__(self, master: bytes, kdf: dict):
        self.master, self.kdf = master, kdf

    @classmethod
    def from_password(cls, password: str) -> "KeySpec":
        salt = os.urandom(16)
        return cls(scrypt_master(password, salt), {"name": "scrypt", "salt": base64.b64encode(salt).decode(), **SCRYPT})

    @classmethod
    def raw(cls, master: bytes, label: str) -> "KeySpec":
        """A key agreed some other way (migration pairing, staged restores); `label` says which, for humans."""
        return cls(master, {"name": "raw", "label": label})

    def to_dict(self) -> dict:
        return {"master": base64.b64encode(self.master).decode(), "kdf": self.kdf}

    @classmethod
    def from_dict(cls, d: dict) -> "KeySpec":
        return cls(base64.b64decode(d["master"]), d["kdf"])


def key_check(master: bytes) -> str:
    return _hkdf(master, b"marquee-backup-v2 key-check", 16).hex()


class Writer:
    """File-like sink: write() plaintext, close() seals the last chunk. Returns sha256/size of the file."""

    def __init__(self, f: BinaryIO, key: KeySpec, meta: dict):
        self.f = f
        self._sha = hashlib.sha256()
        self.size = 0
        header = {
            "format": FORMAT, "format_version": FORMAT_VERSION, "cipher": "AES-256-GCM-STREAM", "chunk": CHUNK,
            "kdf": key.kdf, "key_check": key_check(key.master), "nonce_prefix": base64.b64encode(os.urandom(7)).decode(),
            **meta,
        }
        hb = json.dumps(header, sort_keys=True).encode()
        self.header = header
        self._aad = hashlib.sha256(MAGIC + hb).digest()
        self._aes = AESGCM(_hkdf(key.master, b"marquee-backup-v2 aes-256-gcm"))
        self._prefix = base64.b64decode(header["nonce_prefix"])
        self._n = 0
        self._buf = bytearray()
        self._emit(MAGIC + struct.pack(">I", len(hb)) + hb)

    def _emit(self, b: bytes) -> None:
        self.f.write(b)
        self._sha.update(b)
        self.size += len(b)

    def _chunk(self, data: bytes, last: bool) -> None:
        if self._n >= 2**32 - 1:
            raise BackupError("TOO_LARGE", "Backup too large.")
        nonce = self._prefix + struct.pack(">I", self._n) + (b"\x01" if last else b"\x00")
        ct = self._aes.encrypt(nonce, data, self._aad)
        self._emit(struct.pack(">I", len(ct)) + ct)
        self._n += 1

    def write(self, data: bytes) -> None:
        self._buf += data
        while len(self._buf) > CHUNK:  # strictly greater: always keep something for the final chunk
            self._chunk(bytes(self._buf[:CHUNK]), False)
            del self._buf[:CHUNK]

    def close(self) -> tuple[str, int]:
        self._chunk(bytes(self._buf), True)
        self._buf.clear()
        return self._sha.hexdigest(), self.size


def read_header(f: BinaryIO) -> tuple[dict, bytes]:
    magic = f.read(len(MAGIC))
    if magic != MAGIC:
        if magic[:1] == b"{":
            raise BackupError("LEGACY", "This is a version 1 (JSON) backup.")
        raise BackupError("FORMAT", "Not a Marquee backup file.")
    raw = f.read(4)
    if len(raw) != 4:
        raise BackupError("TRUNCATED", "The backup file is truncated.")
    (n,) = struct.unpack(">I", raw)
    if n > MAX_HEADER:
        raise BackupError("FORMAT", "Not a Marquee backup file.")
    hb = f.read(n)
    if len(hb) != n:
        raise BackupError("TRUNCATED", "The backup file is truncated.")
    try:
        header = json.loads(hb)
    except ValueError as e:
        raise BackupError("FORMAT", "Damaged backup header.") from e
    if header.get("format") != FORMAT:
        raise BackupError("FORMAT", "Not a Marquee backup file.")
    if header.get("format_version") != FORMAT_VERSION:
        raise BackupError("VERSION", f"Backup format version {header.get('format_version')} is not supported by this Marquee.")
    return header, hb


def master_for(header: dict, password: str | None = None, key: bytes | None = None) -> bytes:
    kdf = header.get("kdf") or {}
    if key is not None:
        master = key
    elif kdf.get("name") == "scrypt":
        if password is None:
            raise BackupError("PASSWORD", "This backup needs its password.")
        master = scrypt_master(password, base64.b64decode(kdf["salt"]), int(kdf["n"]), int(kdf["r"]), int(kdf["p"]))
    else:
        raise BackupError("PASSWORD", "This file is sealed with a key that isn't available here.")
    if key_check(master) != header.get("key_check"):
        raise BackupError("WRONG_PASSWORD", "Wrong password for this backup.")
    return master


def decrypt_stream(f: BinaryIO, password: str | None = None, key: bytes | None = None, master: bytes | None = None) -> tuple[dict, Iterator[bytes]]:
    """Returns the header and an iterator over plaintext chunks. Authentication failures surface while iterating,
    so callers must consume it to the end before trusting anything they read (restore does this in one DB
    transaction, which a failure rolls back)."""
    header, hb = read_header(f)
    if master is None:
        master = master_for(header, password, key)
    elif key_check(master) != header.get("key_check"):
        raise BackupError("WRONG_PASSWORD", "Wrong key for this backup.")
    aes = AESGCM(_hkdf(master, b"marquee-backup-v2 aes-256-gcm"))
    aad = hashlib.sha256(MAGIC + hb).digest()
    prefix = base64.b64decode(header["nonce_prefix"])
    limit = int(header.get("chunk", CHUNK)) + 16

    def gen() -> Iterator[bytes]:
        n = 0
        while True:
            raw = f.read(4)
            if len(raw) < 4:
                raise BackupError("TRUNCATED", "The backup file is truncated (interrupted upload or copy?).")
            (size,) = struct.unpack(">I", raw)
            if size > limit:
                raise BackupError("CORRUPT", "The backup file is damaged.")
            ct = f.read(size)
            if len(ct) != size:
                raise BackupError("TRUNCATED", "The backup file is truncated (interrupted upload or copy?).")
            base = prefix + struct.pack(">I", n)
            try:
                yield aes.decrypt(base + b"\x00", ct, aad)
            except InvalidTag:
                try:
                    pt = aes.decrypt(base + b"\x01", ct, aad)
                except InvalidTag:
                    raise BackupError("CORRUPT", "The backup file was modified or is damaged (integrity check failed).") from None
                if f.read(1):
                    raise BackupError("CORRUPT", "Unexpected data after the end of the backup.")
                yield pt
                return
            n += 1

    return header, gen()


def file_sha256(path: str | os.PathLike) -> tuple[str, int]:
    h, n = hashlib.sha256(), 0
    with open(path, "rb") as f:
        while b := f.read(1 << 20):
            h.update(b)
            n += len(b)
    return h.hexdigest(), n
