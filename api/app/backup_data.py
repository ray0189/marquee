"""What goes into a backup, how it is serialised, and how it is read back and checked.

Included (PostgreSQL is the only source of truth):
  links (+ encrypted invite tokens), devices (+ session hashes), history, settings (admin password hash, encrypted
  provider/TMDB keys, playback and advanced settings, backup and Cloudflare settings), audit_log,
  and the session signing secret (it signs invite sessions and derives the key that encrypts stored credentials).
Excluded on purpose: Redis (rate limits, caches, the library index — rebuilt by the worker's sync) and Meilisearch
(the title index — rebuilt by the daily ingest), plus this installation's own operational tables (backup history,
maintenance mode, migration state), which describe the machine rather than the service.

Plaintext layout (gzip-compressed newline-delimited JSON, then sealed by backup_crypto):
  {"k": "begin", ...versions, "secret": ...}
  {"k": "row", "t": table, "r": {column: value}}      ... ordered by primary key
  {"k": "end", "counts": {...}, "tables": {table: {"count", "sha256", "max_id"}}, "payload_sha256": ...}
`payload_sha256` covers every byte before the end record; the per-table hashes use the canonical row encoding in
`canon()` so that a destination can recompute them from its own database after a restore (migration check).
"""

import hashlib
import hmac
import json
import zlib
from collections.abc import AsyncIterator, Iterator
from datetime import datetime, timezone

from sqlalchemy import DateTime, Table, select, text
from sqlalchemy.ext.asyncio import AsyncConnection

from .backup_crypto import BackupError, Writer, decrypt_stream
from .models import AuditEvent, Device, History, Link, Setting
from .version import APP_VERSION, SCHEMA_VERSION

# Insert order (parents first is not required: there are no foreign keys, but keep it stable).
TABLES: list[Table] = [Link.__table__, Device.__table__, History.__table__, Setting.__table__, AuditEvent.__table__]
BY_NAME = {t.name: t for t in TABLES}
# Rows appended after a snapshot that a destination may legitimately have more of (its own audit events).
APPEND_ONLY = {"audit_log"}


def secret_fingerprint(secret: str) -> str:
    """Identifies a signing secret without revealing anything usable about it."""
    return hmac.new(secret.encode(), b"marquee-secret-fingerprint", hashlib.sha256).hexdigest()[:32]


def _pk(table: Table):
    return list(table.primary_key.columns)


def _jsonable(v):
    if isinstance(v, datetime):
        if v.tzinfo is None:  # sqlite drops tzinfo; everything is stored as UTC
            v = v.replace(tzinfo=timezone.utc)
        return v.astimezone(timezone.utc).isoformat()
    return v


def canon(table: Table, row: dict) -> bytes:
    """Stable encoding of one row, identical on PostgreSQL and SQLite."""
    out = {}
    for c in table.columns:
        v = _jsonable(row.get(c.name))
        if isinstance(v, float) and v.is_integer():
            v = int(v)
        out[c.name] = v
    return json.dumps(out, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


class _Hasher:
    def __init__(self):
        self.counts: dict[str, int] = {}
        self.sha: dict[str, "hashlib._Hash"] = {}
        self.max_id: dict[str, int] = {}

    def add(self, table: Table, row: dict) -> None:
        n = table.name
        self.counts[n] = self.counts.get(n, 0) + 1
        self.sha.setdefault(n, hashlib.sha256()).update(canon(table, row) + b"\n")
        if "id" in table.columns and isinstance(row.get("id"), int):
            self.max_id[n] = max(self.max_id.get(n, 0), row["id"])

    def result(self, names) -> dict:
        return {n: {"count": self.counts.get(n, 0), "sha256": self.sha.get(n, hashlib.sha256()).hexdigest(),
                    "max_id": self.max_id.get(n, 0)} for n in names}


async def _rows(conn: AsyncConnection, table: Table, max_id: int | None = None) -> AsyncIterator[dict]:
    q = select(table).order_by(*_pk(table))
    if max_id is not None and "id" in table.columns:
        q = q.where(table.c.id <= max_id)
    res = await conn.stream(q.execution_options(yield_per=500))
    async for row in res.mappings():
        yield dict(row)


async def _db_rows(conn: AsyncConnection) -> AsyncIterator[tuple[Table, dict]]:
    for table in TABLES:
        async for row in _rows(conn, table):
            yield table, row


async def write_payload(conn: AsyncConnection, writer: Writer, secret: str, kind: str) -> dict:
    """Stream every included table into `writer`. Run inside one read-only (REPEATABLE READ on PostgreSQL)
    transaction so the snapshot is consistent. Returns the manifest (also written as the end record)."""
    return await write_rows(_db_rows(conn), writer, secret, kind)


class PayloadWriter:
    """Synchronous core of write_rows (also used to re-seal version 1 backups)."""

    def __init__(self, writer: Writer, secret: str, kind: str, schema_version: int = SCHEMA_VERSION, app_version: str = APP_VERSION):
        self.w, self.secret, self.kind, self.sv, self.av = writer, secret, kind, schema_version, app_version
        self.comp = zlib.compressobj(6, zlib.DEFLATED, 31)
        self.payload = hashlib.sha256()
        self.plain = 0
        self.hasher = _Hasher()
        self.created = writer.header["created_at"]
        self._put({"k": "begin", "format_version": 2, "app_version": app_version, "schema_version": schema_version,
                   "created_at": self.created, "kind": kind, "tables": [t.name for t in TABLES], "secret": secret,
                   "secret_fingerprint": secret_fingerprint(secret)})

    def _put(self, rec: dict) -> None:
        line = json.dumps(rec, separators=(",", ":"), ensure_ascii=False, default=_jsonable).encode() + b"\n"
        if rec["k"] != "end":
            self.payload.update(line)
        self.plain += len(line)
        self.w.write(self.comp.compress(line))

    def add(self, table: Table, row: dict) -> None:
        row = {**{c: None for c in table.columns.keys()}, **row}
        self.hasher.add(table, row)
        self._put({"k": "row", "t": table.name, "r": row})

    def finish(self) -> dict:
        tables = self.hasher.result(BY_NAME)
        manifest = {
            "format": "marquee-backup", "format_version": 2, "app_version": self.av, "schema_version": self.sv,
            "created_at": self.created, "kind": self.kind, "counts": {n: v["count"] for n, v in tables.items()},
            "tables": tables, "payload_sha256": self.payload.hexdigest(), "secret_fingerprint": secret_fingerprint(self.secret),
        }
        self._put({"k": "end", **manifest, "plaintext_bytes": self.plain})
        self.w.write(self.comp.flush())
        manifest["plaintext_bytes"] = self.plain
        return manifest


async def write_rows(source: AsyncIterator[tuple[Table, dict]], writer: Writer, secret: str, kind: str,
                     schema_version: int = SCHEMA_VERSION, app_version: str = APP_VERSION) -> dict:
    pw = PayloadWriter(writer, secret, kind, schema_version, app_version)
    async for table, row in source:
        pw.add(table, row)
    return pw.finish()


def _lines(chunks: Iterator[bytes]) -> Iterator[bytes]:
    d = zlib.decompressobj(31)
    buf = b""
    for c in chunks:
        try:
            buf += d.decompress(c, 64 * 1024 * 1024)
        except zlib.error as e:
            raise BackupError("CORRUPT", "The backup's contents are damaged.") from e
        if d.unconsumed_tail:
            raise BackupError("CORRUPT", "The backup's contents are damaged.")
        *lines, buf = buf.split(b"\n")
        yield from lines
        if len(buf) > 16 * 1024 * 1024:
            raise BackupError("CORRUPT", "The backup's contents are damaged.")
    if buf or not d.eof:
        raise BackupError("TRUNCATED", "The backup's contents end unexpectedly.")


def check_compatible(begin: dict) -> None:
    sv = begin.get("schema_version")
    if not isinstance(sv, int) or sv > SCHEMA_VERSION:
        raise BackupError("INCOMPATIBLE", f"This backup comes from a newer Marquee (schema {sv}; this one is {SCHEMA_VERSION}). "
                                          "Update this installation first, then restore.")
    unknown = set(begin.get("tables") or []) - set(BY_NAME)
    if unknown:
        raise BackupError("INCOMPATIBLE", f"This backup has tables this Marquee doesn't know: {', '.join(sorted(unknown))}.")
    secret = begin.get("secret")
    if not isinstance(secret, str) or len(secret) < 24:
        raise BackupError("CORRUPT", "The backup has no valid signing secret.")


def _decode_row(table: Table, row: dict) -> dict:
    if not isinstance(row, dict):
        raise BackupError("CORRUPT", "The backup's contents are damaged.")
    extra = set(row) - set(table.columns.keys())
    if extra:
        raise BackupError("INCOMPATIBLE", f"Backup column(s) {', '.join(sorted(extra))} in {table.name} are unknown here.")
    out = {}
    for c in table.columns:  # columns this backup predates are nullable (db.ADDED_COLUMNS): leave them empty
        v = row.get(c.name)
        if v is not None and isinstance(c.type, DateTime):
            v = datetime.fromisoformat(v)
        out[c.name] = v
    return out


class Reader:
    """Iterates the records of a v2 backup, checking order, counts, per-table hashes and the payload hash.
    `begin` is available after the first record; `end` only once iteration finished cleanly."""

    def __init__(self, f, password: str | None = None, key: bytes | None = None, master: bytes | None = None):
        self.header, chunks = decrypt_stream(f, password=password, key=key, master=master)
        self._lines = _lines(chunks)
        self.begin: dict | None = None
        self.end: dict | None = None

    def first(self) -> dict:
        line = next(self._lines, None)
        if line is None:
            raise BackupError("TRUNCATED", "The backup is empty.")
        rec = json.loads(line)
        if rec.get("k") != "begin":
            raise BackupError("CORRUPT", "The backup's contents are damaged.")
        check_compatible(rec)
        self.begin = rec
        self._payload = hashlib.sha256(line + b"\n")
        return rec

    def rows(self) -> Iterator[tuple[Table, dict]]:
        if self.begin is None:
            self.first()
        hasher = _Hasher()
        for line in self._lines:
            try:
                rec = json.loads(line)
            except ValueError as e:
                raise BackupError("CORRUPT", "The backup's contents are damaged.") from e
            if rec.get("k") == "row":
                table = BY_NAME.get(rec.get("t"))
                if table is None or table.name not in self.begin["tables"]:
                    raise BackupError("CORRUPT", "The backup's contents are damaged.")
                self._payload.update(line + b"\n")
                raw = rec["r"]
                hasher.add(table, {**{c: None for c in table.columns.keys()}, **raw})
                yield table, _decode_row(table, raw)
            elif rec.get("k") == "end":
                if next(self._lines, None) is not None:
                    raise BackupError("CORRUPT", "Unexpected data after the end record.")
                got = hasher.result(self.begin["tables"])
                if rec.get("payload_sha256") != self._payload.hexdigest():
                    raise BackupError("CORRUPT", "The backup's payload checksum does not match.")
                for n in self.begin["tables"]:
                    exp = (rec.get("tables") or {}).get(n, {})
                    # Backups made before a column existed hash without it; compare counts in that case.
                    if exp.get("count") != got[n]["count"] or (self.begin.get("schema_version") == SCHEMA_VERSION and exp.get("sha256") != got[n]["sha256"]):
                        raise BackupError("CORRUPT", f"The backup's {n} data does not match its manifest.")
                self.end = rec
                return
            else:
                raise BackupError("CORRUPT", "The backup's contents are damaged.")
        raise BackupError("TRUNCATED", "The backup ends before its end record (interrupted?).")


def validate(f, password: str | None = None, key: bytes | None = None, master: bytes | None = None) -> dict:
    """Read a whole backup and return its summary (no rows kept in memory)."""
    r = Reader(f, password=password, key=key, master=master)
    r.first()
    for _ in r.rows():
        pass
    assert r.begin and r.end
    return {"header": r.header, "begin": {k: v for k, v in r.begin.items() if k != "secret"}, "end": r.end,
            "secret": r.begin["secret"]}


# --- database fingerprint (migration verification) -----------------------------------------------------------


async def fingerprint(conn: AsyncConnection, expected: dict | None = None) -> dict:
    """Per-table count + sha256 of canonical rows, recomputed from a live database. For append-only tables, only
    rows up to the snapshot's max id are hashed when `expected` is given."""
    out = {}
    for table in TABLES:
        cap = None
        if expected and table.name in APPEND_ONLY:
            cap = (expected.get(table.name) or {}).get("max_id", 0)
        h = _Hasher()
        async for row in _rows(conn, table, cap):
            h.add(table, row)
        out[table.name] = h.result([table.name])[table.name]
    return out


def compare_fingerprints(expected: dict, actual: dict) -> list[str]:
    problems = []
    for name, exp in expected.items():
        got = actual.get(name)
        if not got:
            problems.append(f"{name}: missing")
        elif got["count"] != exp["count"]:
            problems.append(f"{name}: {got['count']} rows, expected {exp['count']}")
        elif got["sha256"] != exp["sha256"]:
            problems.append(f"{name}: content differs")
    return problems


async def reset_sequences(conn: AsyncConnection) -> None:
    if conn.dialect.name != "postgresql":
        return
    for table in TABLES:
        if "id" in table.columns and table.c.id.autoincrement is not False and str(table.c.id.type) == "INTEGER":
            # Table names are application constants, never taken from a backup.
            await conn.execute(text(
                f"SELECT setval(pg_get_serial_sequence('{table.name}', 'id'), "
                f"COALESCE((SELECT MAX(id) FROM {table.name}), 1), EXISTS (SELECT 1 FROM {table.name}))"))
