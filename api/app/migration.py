"""Automated server migration with a secure handover (Phase 10). See docs/MIGRATION.md for the operator view.

Only the source talks to the destination (source -> destination admin API over HTTPS), so a source behind NAT
(a home NAS) can move to a VPS. Nothing here runs commands: no shell, no Docker socket.

Pairing (one-time code shown on the destination, typed on the source):
  code  = 20 base32 chars (100 bits), valid 30 min, single use, 5 wrong proofs burn it
  kc    = HKDF(code)                      lookup = HMAC(kc, "lookup")  (finds the pending migration)
  X25519 key agreement; each side proves knowledge of the code with an HMAC over both public keys, so a
  man-in-the-middle without the code can neither complete pairing nor learn the key.
  K     = HKDF(X25519 shared secret, salt=kc, info=migration id | both public keys)
  K -> s2d / d2s MAC keys (per direction), enc key (AES-GCM for the handover token), pkg key (the package)

Every later source->destination request carries timestamp, nonce and HMAC(s2d) over method, path, body hash;
the destination refuses stale timestamps (5 min) and any nonce it has seen (persisted table), and signs its
response with d2s bound to the request nonce.

Handover: the source admin approves in advance (single-use token, 24 h, delivered encrypted). After the
destination verified the restored data, its admin requests the handover; the destination publishes a signed
envelope (token, package hash, fingerprint hash, its identity, nonce, time). The source fetches it, checks all of
that, deactivates itself (DB + /data flag, worker paused) and returns a signed acknowledgement. Only on that
acknowledgement does the destination leave standby. Lost acknowledgements are resent idempotently.
"""

import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError

from . import audit, maintenance
from .backup_crypto import BackupError, KeySpec, file_sha256
from .config import cfg
from .db import SessionLocal, engine
from .localdata import open_local, seal_local, sub
from .models import Link, iso, utcnow
from .ops_models import Migration, MigrationNonce, RestoreJournal
from .version import APP_VERSION, SCHEMA_VERSION

log = logging.getLogger("marquee.migration")

CODE_TTL = timedelta(minutes=30)
TOKEN_TTL = timedelta(hours=24)
TS_WINDOW = 300
ENVELOPE_WINDOW = 600
CHUNK = 1024 * 1024
MAX_PAIR_FAILURES = 5
PEER_PREFIX = "/api/admin/migration/peer"

SOURCE_FLOW = ["paired", "frozen", "transferring", "transferred", "restoring", "verified", "handover_requested",
               "source_deactivated", "destination_active", "completed"]
DEST_FLOW = ["draft", "paired", "transferring", "transferred", "restoring", "verified", "handover_requested",
             "source_deactivated", "destination_active", "completed"]
TERMINAL = {"completed", "failed", "rolled_back"}
# Once the source is deactivated, nothing may roll either side back automatically (that could make two writers).
NO_ROLLBACK = {"source_deactivated", "destination_active", "completed"}


class MigrationError(Exception):
    def __init__(self, code: str, message: str, status: int = 409):
        super().__init__(message)
        self.code, self.status = code, status


# --- crypto ------------------------------------------------------------------------------------------------------


def _hkdf(ikm: bytes, info: bytes, salt: bytes | None = None, n: int = 32) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=n, salt=salt, info=info).derive(ikm)


def b64(b: bytes) -> str:
    return base64.b64encode(b).decode()


def unb64(s: str) -> bytes:
    return base64.b64decode(s)


def new_code() -> str:
    raw = base64.b32encode(secrets.token_bytes(15)).decode()[:20]  # 100 bits
    return "-".join(raw[i:i + 5] for i in range(0, 20, 5))


def norm_code(code: str) -> str:
    c = "".join(ch for ch in code.upper() if ch.isalnum())
    if len(c) != 20:
        raise MigrationError("CODE", "The pairing code has 20 letters and digits.", 422)
    return c


def code_key(code: str) -> bytes:
    return _hkdf(norm_code(code).encode(), b"marquee-pair-v1 code")


def lookup_of(kc: bytes) -> str:
    return hmac.new(kc, b"lookup", hashlib.sha256).hexdigest()


def mac(key: bytes, *parts: str) -> str:
    return hmac.new(key, "\n".join(parts).encode(), hashlib.sha256).hexdigest()


def derive(shared: bytes, kc: bytes, mid: str, src_pub: str, dst_pub: str) -> bytes:
    return _hkdf(shared, f"marquee-migration-v1|{mid}|{src_pub}|{dst_pub}".encode(), salt=kc)


def subkeys(K: bytes) -> dict[str, bytes]:
    return {n: _hkdf(K, f"marquee-migration-v1 {n}".encode()) for n in ("s2d", "d2s", "enc", "pkg")}


def pub_raw(priv: X25519PrivateKey) -> str:
    return b64(priv.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw))


def priv_raw(priv: X25519PrivateKey) -> str:
    return b64(priv.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw, serialization.NoEncryption()))


def box(key: bytes, mid: str, value: dict) -> str:
    n = os.urandom(12)
    return b64(n + AESGCM(key).encrypt(n, json.dumps(value).encode(), mid.encode()))


def unbox(key: bytes, mid: str, blob: str) -> dict:
    raw = unb64(blob)
    return json.loads(AESGCM(key).decrypt(raw[:12], raw[12:], mid.encode()))


def canon(d: dict) -> str:
    return json.dumps(d, sort_keys=True, separators=(",", ":"))


def sign_envelope(key: bytes, env: dict) -> dict:
    body = {k: v for k, v in env.items() if k != "mac"}
    return {**body, "mac": mac(key, canon(body))}


def check_envelope(key: bytes, env: dict) -> bool:
    return isinstance(env, dict) and hmac.compare_digest(str(env.get("mac", "")), mac(key, canon({k: v for k, v in env.items() if k != "mac"})))


def body_hash(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def fp_hash(fingerprint: dict) -> str:
    return hashlib.sha256(canon(fingerprint).encode()).hexdigest()


# --- rows ---------------------------------------------------------------------------------------------------------


async def get(mid: str) -> Migration | None:
    async with SessionLocal() as s:
        return await s.get(Migration, mid)


def keys_of(row: Migration) -> dict:
    return open_local(row.keys)


async def save(mid: str, **fields) -> Migration:
    async with SessionLocal() as s:
        row = await s.get(Migration, mid)
        for k, v in fields.items():
            setattr(row, k, v)
        await s.commit()
        return row


async def set_keys(mid: str, **values) -> None:
    async with SessionLocal() as s:
        row = await s.get(Migration, mid)
        k = open_local(row.keys)
        k.update(values)
        row.keys = seal_local(k)
        await s.commit()


async def transition(mid: str, to: str, note: str = "", allowed_from: tuple[str, ...] | None = None, actor: str = "migration") -> bool:
    """Compare-and-set state change (atomic: concurrent callers can't both make the same move). Returns False
    if the row is not in an allowed state."""
    async with SessionLocal() as s:
        row = await s.get(Migration, mid)
        if row is None:
            raise MigrationError("NOT_FOUND", "No such migration.", 404)
        frm = row.state
        if frm == to:
            return True
        flow = SOURCE_FLOW if row.role == "source" else DEST_FLOW
        if allowed_from is None:
            ok = to in ("failed", "rolled_back") or (frm in flow and to in flow and flow.index(to) > flow.index(frm))
            allowed_from = (frm,) if ok else ()
        if frm not in allowed_from or frm in TERMINAL:
            return False
        events = json.loads(row.events or "[]")[-60:]
        events.append({"at": utcnow().isoformat(), "from": frm, "to": to, "note": note[:300]})
        res = await s.execute(update(Migration).where(Migration.id == mid, Migration.state == frm)
                              .values(state=to, events=json.dumps(events), updated_at=utcnow()))
        await s.commit()
        if res.rowcount != 1:
            return False
    await audit.record("migration_state", target=f"migration:{mid}", actor=actor, detail=f"{row.role}: {frm} -> {to} {note}"[:2000])
    return True


def public(row: Migration) -> dict:
    v = json.loads(row.verification or "{}")
    return {
        "id": row.id, "role": row.role, "state": row.state, "created_at": iso(row.created_at), "updated_at": iso(row.updated_at),
        "peer_url": row.peer_url, "peer_instance": row.peer_instance[:16], "peer_version": row.peer_version,
        "peer_key_fp": row.peer_key_fp[:16], "package_size": row.package_size, "package_sha256": row.package_sha256,
        "transferred": row.transferred, "verification": v, "approved_at": iso(row.approved_at),
        "handover_expires_at": iso(row.handover_expires_at), "handover_used_at": iso(row.handover_used_at),
        "code_expires_at": iso(row.code_expires_at), "events": json.loads(row.events or "[]")[-30:], "error": row.error,
    }


async def listing() -> list[dict]:
    async with SessionLocal() as s:
        rows = (await s.execute(select(Migration).order_by(Migration.created_at.desc()).limit(10))).scalars().all()
    return [public(r) for r in rows]


def pkg_dir(mid: str) -> Path:
    if not all(c in "0123456789abcdef" for c in mid) or len(mid) != 32:
        raise MigrationError("NOT_FOUND", "No such migration.", 404)
    return sub("migration", mid)


def free_bytes() -> int:
    from .backup_service import disk_free

    return disk_free()["free"]


async def db_counts() -> dict:
    from .backup_data import TABLES

    async with SessionLocal() as s:
        return {t.name: (await s.execute(select(func.count()).select_from(t))).scalar_one() for t in TABLES}


async def _active(role: str) -> Migration | None:
    async with SessionLocal() as s:
        return (await s.execute(select(Migration).where(Migration.role == role, Migration.state.not_in(TERMINAL))
                                .order_by(Migration.created_at.desc()).limit(1))).scalar_one_or_none()


# =================================================================================================================
# Destination side
# =================================================================================================================


async def dest_start(recovery_password: str) -> dict:
    if await _active("destination") or await _active("source"):
        raise MigrationError("BUSY", "Another migration is in progress on this server. Finish or cancel it first.")
    import asyncio

    recovery = await asyncio.to_thread(KeySpec.from_password, recovery_password)
    code = new_code()
    kc = code_key(code)
    priv = X25519PrivateKey.generate()
    mid = uuid.uuid4().hex
    async with SessionLocal() as s:
        s.add(Migration(id=mid, role="destination", state="draft", lookup=lookup_of(kc), code_expires_at=utcnow() + CODE_TTL,
                        keys=seal_local({"kc": b64(kc), "priv": priv_raw(priv), "recovery": recovery.to_dict()})))
        await s.commit()
    await audit.record("migration_started", target=f"migration:{mid}", detail="destination; pairing code issued")
    return {"id": mid, "code": code, "expires_at": (utcnow() + CODE_TTL).isoformat()}


async def dest_pair(body: dict) -> dict:
    lookup = str(body.get("lookup", ""))
    async with SessionLocal() as s:
        row = (await s.execute(select(Migration).where(Migration.lookup == lookup, Migration.role == "destination"))).scalar_one_or_none()
    if row is None or row.state != "draft":
        raise MigrationError("PAIRING", "Pairing code not recognised. Check it, or create a new one on the destination.", 403)
    exp = row.code_expires_at if row.code_expires_at.tzinfo else row.code_expires_at.replace(tzinfo=timezone.utc)
    if exp < utcnow():
        await save(row.id, lookup=None)
        await transition(row.id, "failed", "pairing code expired")
        raise MigrationError("PAIRING", "This pairing code expired. Create a new one on the destination.", 403)
    k = keys_of(row)
    kc = unb64(k["kc"])
    src_pub, src_inst = str(body.get("src_pub", "")), str(body.get("src_instance", ""))
    if not hmac.compare_digest(str(body.get("proof", "")), mac(kc, "src", lookup, src_pub, src_inst)):
        fails = row.pair_failures + 1
        await save(row.id, pair_failures=fails)
        if fails >= MAX_PAIR_FAILURES:
            await save(row.id, lookup=None)
            await transition(row.id, "failed", "too many wrong pairing attempts")
        raise MigrationError("PAIRING", "Pairing failed.", 403)
    if src_inst == await maintenance.instance_id():
        raise MigrationError("SAME_SERVER", "Source and destination are the same installation.", 422)
    if int(body.get("src_schema", 0)) > SCHEMA_VERSION:
        raise MigrationError("VERSION", f"The source runs a newer Marquee (schema {body.get('src_schema')}). Update the destination first.", 422)
    priv = X25519PrivateKey.from_private_bytes(unb64(k["priv"]))
    dst_pub = pub_raw(priv)
    K = derive(priv.exchange(X25519PublicKey.from_public_bytes(unb64(src_pub))), kc, row.id, src_pub, dst_pub)
    async with SessionLocal() as s:  # single use: clear the lookup in the same compare-and-set as the state change
        res = await s.execute(update(Migration).where(Migration.id == row.id, Migration.state == "draft", Migration.lookup == lookup)
                              .values(lookup=None, peer_instance=src_inst[:64], peer_version=str(body.get("src_version", ""))[:40],
                                      peer_key_fp=hashlib.sha256(src_pub.encode()).hexdigest()))
        await s.commit()
        if res.rowcount != 1:
            raise MigrationError("PAIRING", "Pairing code already used.", 403)
    await set_keys(row.id, K=b64(K), priv=None, src_pub=src_pub, dst_pub=dst_pub)
    await transition(row.id, "paired", f"source {src_inst[:12]} ({body.get('src_version')})")
    await maintenance.set_mode("standby", "destination of a migration", row.id, actor="migration")
    return {"id": row.id, "dst_pub": dst_pub, "dst_instance": await maintenance.instance_id(), "dst_version": APP_VERSION,
            "dst_schema": SCHEMA_VERSION, "free_bytes": free_bytes(), "counts": await db_counts(),
            "proof": mac(kc, "dst", row.id, src_pub, dst_pub)}


async def verify_request(mid: str, method: str, path: str, ts: str, nonce: str, sig: str, body: bytes) -> tuple[Migration, dict]:
    """Authenticate a signed source->destination request. Raises MigrationError (401/409)."""
    row = await get(mid)
    if row is None or row.role != "destination" or row.state in ("draft",):
        raise MigrationError("AUTH", "Not authorised.", 401)
    k = keys_of(row)
    if "K" not in k:
        raise MigrationError("AUTH", "Not authorised.", 401)
    sk = subkeys(unb64(k["K"]))
    if not hmac.compare_digest(sig or "", mac(sk["s2d"], method.upper(), path, ts, nonce, body_hash(body))):
        raise MigrationError("AUTH", "Bad signature.", 401)
    try:
        age = abs(datetime.now(timezone.utc).timestamp() - float(ts))
    except ValueError:
        raise MigrationError("AUTH", "Bad timestamp.", 401)
    if age > TS_WINDOW:
        raise MigrationError("STALE", "Request too old (check both servers' clocks).", 401)
    await use_nonce(mid, nonce)
    return row, sk


async def use_nonce(mid: str, nonce: str) -> None:
    if not (16 <= len(nonce) <= 64):
        raise MigrationError("AUTH", "Bad nonce.", 401)
    try:
        async with SessionLocal() as s:
            s.add(MigrationNonce(nonce=f"{mid[:8]}:{nonce}"[:64], migration_id=mid))
            await s.commit()
    except IntegrityError:
        raise MigrationError("REPLAY", "Replayed request refused.", 409)


async def dest_status(row: Migration, sk: dict) -> dict:
    row = await dest_refresh(row.id)
    k = keys_of(row)
    handover = None
    if row.state == "handover_requested" and k.get("token"):
        handover = sign_envelope(sk["d2s"], {
            "type": "handover_request", "mid": row.id, "token": k["token"], "package_sha256": row.package_sha256,
            "fingerprint_sha256": fp_hash(json.loads(row.fingerprint or "{}")), "dst_instance": await maintenance.instance_id(),
            "dst_key_fp": hashlib.sha256(k["dst_pub"].encode()).hexdigest(), "nonce": secrets.token_hex(16),
            "ts": int(datetime.now(timezone.utc).timestamp()),
        })
    part = pkg_dir(row.id) / "package.part"
    return {"state": row.state, "received": part.stat().st_size if part.exists() else (row.package_size if row.state not in ("paired", "transferring") else 0),
            "package_size": row.package_size, "verification": json.loads(row.verification or "{}"), "free_bytes": free_bytes(),
            "token_received": bool(k.get("token")), "handover": handover, "mode": await maintenance.mode()}


async def dest_begin(row: Migration, size: int, sha256: str) -> dict:
    if row.state not in ("paired", "transferring"):
        if row.package_sha256 == sha256:
            return {"ok": True}
        raise MigrationError("STATE", f"Destination is {row.state}.")
    if row.package_sha256 and row.package_sha256 != sha256:
        (pkg_dir(row.id) / "package.part").unlink(missing_ok=True)  # a rebuilt package: start over
    need = size * 3 + 64 * 1024 * 1024  # package + staged copy + safety backup, plus headroom
    if free_bytes() < need:
        raise MigrationError("SPACE", f"Not enough free space on the destination: need {need // 2**20} MiB.", 507)
    await save(row.id, package_size=size, package_sha256=sha256)
    await transition(row.id, "transferring", f"{size} bytes", allowed_from=("paired", "transferring"))
    return {"ok": True}


async def dest_chunk(row: Migration, offset: int, data: bytes) -> dict:
    if row.state != "transferring":
        raise MigrationError("STATE", f"Destination is {row.state}.")
    part = pkg_dir(row.id) / "package.part"
    have = part.stat().st_size if part.exists() else 0
    if offset + len(data) <= have:
        return {"received": have}  # a retry of something already written
    if offset != have:
        raise MigrationError("OFFSET", f"Expected offset {have}.", 409)
    if have + len(data) > row.package_size:
        raise MigrationError("SIZE", "More data than announced.", 413)
    with open(part, "ab") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    await save(row.id, transferred=have + len(data))
    return {"received": have + len(data)}


async def dest_complete(row: Migration, sk: dict, body: dict) -> dict:
    """Check the package and stage it for the offline restore (Phase 9 mechanism)."""
    import asyncio

    from . import restore

    if row.state in ("transferred", "restoring", "verified", "handover_requested") or row.state in NO_ROLLBACK:
        return {"state": row.state}  # idempotent retry
    if row.state != "transferring":
        raise MigrationError("STATE", f"Destination is {row.state}.")
    d = pkg_dir(row.id)
    part = d / "package.part"
    sha, size = await asyncio.to_thread(file_sha256, part) if part.exists() else ("", 0)
    if size != row.package_size or sha != row.package_sha256:
        raise MigrationError("CHECKSUM", f"Package checksum mismatch ({size}/{row.package_size} bytes). Resend.", 422)
    expected = body.get("fingerprint") or {}
    pkg = d / "package.mqbk"
    os.replace(part, pkg)
    try:
        preview = await asyncio.to_thread(restore.inspect_file, pkg, None, sk["pkg"])
    except BackupError as e:
        pkg.unlink(missing_ok=True)
        raise MigrationError("PACKAGE", f"Package rejected: {e}", 422)
    if preview["counts"] != {n: v["count"] for n, v in expected.items()}:
        raise MigrationError("PACKAGE", "Package contents differ from what the source announced.", 422)
    await save(row.id, fingerprint=json.dumps(expected), transferred=size)
    await transition(row.id, "transferred", "checksum verified")
    k = keys_of(row)
    try:
        pending = await asyncio.to_thread(
            restore.stage, pkg, KeySpec.raw(sk["pkg"], f"migration {row.id}"), preview, None,
            KeySpec.from_dict(k["recovery"]), f"migration:{row.id}", "migration")
    except BackupError as e:
        await save(row.id, error=str(e))
        raise MigrationError("STAGE", str(e), 422)
    await set_keys(row.id, restore_id=pending["id"], secret_fp=body.get("secret_fp", ""))
    await transition(row.id, "restoring", "restore staged; restart the destination to apply it")
    return {"state": "restoring"}


async def dest_refresh(mid: str) -> Migration:
    """After the offline restore was applied (journal row present): verify the data against the source's
    fingerprint and run health checks. Idempotent; re-runnable."""
    row = await get(mid)
    if row is None or row.role != "destination" or row.state != "restoring":
        return row
    k = keys_of(row)
    async with SessionLocal() as s:
        applied = k.get("restore_id") and await s.get(RestoreJournal, k["restore_id"])
    if not applied:
        return row
    v = await verify_local(json.loads(row.fingerprint or "{}"), k.get("secret_fp", ""))
    await save(mid, verification=json.dumps(v))
    if v["ok"]:
        await transition(mid, "verified", "data verified")
    return await get(mid)


async def verify_local(expected: dict, secret_fp: str) -> dict:
    from .backup_data import compare_fingerprints, fingerprint, secret_fingerprint
    from .security import decrypt, hash_token

    problems: list[str] = []
    async with engine.connect() as conn:
        actual = await fingerprint(conn, expected)
    problems += compare_fingerprints(expected, actual)
    secret_ok = secret_fingerprint(cfg.session_secret) == secret_fp
    if not secret_ok:
        problems.append("signing secret differs from the source's (restart the destination after the restore)")
    links_ok = links_bad = 0
    async with SessionLocal() as s:
        for l in (await s.execute(select(Link).where(Link.token_enc.is_not(None), Link.revoked_at.is_(None)).limit(25))).scalars():
            try:
                links_ok += hash_token(decrypt(l.token_enc)) == l.token_hash
            except Exception:  # noqa: BLE001
                links_bad += 1
    if links_bad:
        problems.append(f"{links_bad} invite link(s) can't be decrypted with this secret")
    from . import settings_store as store

    creds = {}
    for key in ("torbox_key", "tmdb_key"):
        store._cache.pop(key, None)
        creds[key] = bool(await store.get(key))
    health = {"database": True, "disk_free": free_bytes()}
    try:
        from .rds import redis

        health["redis"] = bool(await redis.ping())
    except Exception:  # noqa: BLE001
        health["redis"] = False
        problems.append("Redis is not reachable")
    return {"ok": not problems, "problems": problems, "tables": actual, "secret_matches": secret_ok,
            "invite_links_checked": links_ok, "credentials_readable": creds, "health": health, "at": utcnow().isoformat()}


async def dest_approval(row: Migration, sk: dict, body: dict) -> dict:
    t = unbox(sk["enc"], row.id, str(body.get("token_box", "")))
    await set_keys(row.id, token=t["token"])
    await save(row.id, handover_expires_at=datetime.fromisoformat(t["expires_at"]))
    return {"ok": True}


async def dest_request_handover(mid: str) -> dict:
    row = await dest_refresh(mid)
    if row is None or row.role != "destination":
        raise MigrationError("NOT_FOUND", "No such migration.", 404)
    if row.state != "verified":
        raise MigrationError("STATE", "The restored data must be verified first.")
    k = keys_of(row)
    if not k.get("token"):
        raise MigrationError("APPROVAL", "The source admin hasn't approved the handover yet.")
    exp = row.handover_expires_at
    if exp and (exp if exp.tzinfo else exp.replace(tzinfo=timezone.utc)) < utcnow():
        raise MigrationError("EXPIRED", "The handover approval expired. Approve again on the source.")
    await transition(mid, "handover_requested", "waiting for the source to deactivate", actor="admin")
    return public(await get(mid))


async def dest_ack(row: Migration, sk: dict, body: dict) -> dict:
    env = body.get("ack") or {}
    k = keys_of(row)
    if row.state in ("source_deactivated", "destination_active", "completed"):
        return {"state": row.state}
    if row.state != "handover_requested":
        raise MigrationError("STATE", f"Destination is {row.state}.")
    if not check_envelope(sk["s2d"], env) or env.get("type") != "source_deactivated" or env.get("mid") != row.id:
        raise MigrationError("AUTH", "Acknowledgement signature invalid.", 401)
    if env.get("token_hash") != hashlib.sha256(k["token"].encode()).hexdigest() or env.get("package_sha256") != row.package_sha256:
        raise MigrationError("AUTH", "Acknowledgement does not match this handover.", 401)
    await transition(row.id, "source_deactivated", f"source {row.peer_instance[:12]} confirmed deactivation")
    await activate(row.id)
    return {"state": (await get(row.id)).state}


async def activate(mid: str) -> None:
    await maintenance.set_mode("normal", "migration handover complete", mid, actor="migration")
    await transition(mid, "destination_active", "now serving", allowed_from=("source_deactivated",))


async def public_check(mid: str) -> dict:
    """GET <public watch URL>/api/health and check that it is answered by this installation, active."""
    from . import settings_store as store

    url = ((await store.get("watch_url")) or cfg.public_watch_url).rstrip("/") + "/api/health"
    me = (await maintenance.instance_id())[:16]
    try:
        async with httpx.AsyncClient(timeout=10, follow_redirects=False) as c:
            r = await c.get(url)
        j = r.json() if r.status_code == 200 else {}
    except Exception as e:  # noqa: BLE001
        res = {"ok": False, "url": url, "error": type(e).__name__}
    else:
        if j.get("instance") == me and j.get("mode") == "normal":
            res = {"ok": True, "url": url}
        elif j.get("instance"):
            res = {"ok": False, "url": url, "error": "the public address still reaches another Marquee (the old server?). "
                   "Stop cloudflared there, or update DNS."}
        else:
            res = {"ok": False, "url": url, "error": f"HTTP {r.status_code}"}
    row = await get(mid)
    v = json.loads(row.verification or "{}")
    v["public"] = {**res, "at": utcnow().isoformat()}
    await save(mid, verification=json.dumps(v))
    if res["ok"]:
        await transition(mid, "completed", "public address verified", allowed_from=("destination_active",))
    return res


async def dest_cancel(mid: str, by: str = "admin") -> dict:
    from . import restore

    row = await get(mid)
    if row is None or row.role != "destination":
        raise MigrationError("NOT_FOUND", "No such migration.", 404)
    if row.state in NO_ROLLBACK:
        raise MigrationError("STATE", "The source is already deactivated: finish the handover, or follow the manual rollback in docs/MIGRATION.md.")
    k = keys_of(row)
    applied = False
    if k.get("restore_id"):
        async with SessionLocal() as s:
            applied = await s.get(RestoreJournal, k["restore_id"]) is not None
        p = restore.public_pending()
        if p and p["id"] == k["restore_id"]:
            restore.cancel()
    await transition(mid, "rolled_back", f"cancelled by {by}")
    if not applied:
        await maintenance.set_mode("normal", "migration cancelled before any data arrived", mid, actor=by)
    # else: this server holds a copy of the source's data; it stays in standby until an operator decides
    return public(await get(mid))


# =================================================================================================================
# Source side
# =================================================================================================================


class Peer:
    """Signed client for the destination's peer API."""

    def __init__(self, row: Migration, k: dict):
        self.mid, self.base = row.id, row.peer_url.rstrip("/") + PEER_PREFIX
        self.sk = subkeys(unb64(k["K"]))
        self.extra = {}
        if k.get("cf_id") and k.get("cf_secret"):
            # Cloudflare Access service token headers:
            # https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/
            self.extra = {"CF-Access-Client-Id": k["cf_id"], "CF-Access-Client-Secret": k["cf_secret"]}

    async def call(self, method: str, sub: str, body: bytes = b"", json_body: dict | None = None, params: dict | None = None) -> dict:
        if json_body is not None:
            body = json.dumps(json_body).encode()
        path = f"{PEER_PREFIX}/{self.mid}/{sub}"
        ts, nonce = str(int(datetime.now(timezone.utc).timestamp())), secrets.token_hex(16)
        headers = {**self.extra, "X-MQ-Mig-Ts": ts, "X-MQ-Mig-Nonce": nonce,
                   "X-MQ-Mig-Sig": mac(self.sk["s2d"], method, path, ts, nonce, body_hash(body)),
                   "Content-Type": "application/octet-stream" if json_body is None else "application/json"}
        async with httpx.AsyncClient(timeout=httpx.Timeout(60, connect=10), follow_redirects=False) as c:
            r = await c.request(method, self.base + f"/{self.mid}/{sub}", content=body, headers=headers, params=params)
        resp_sig = r.headers.get("x-mq-mig-resp", "")
        if not hmac.compare_digest(resp_sig, mac(self.sk["d2s"], nonce, body_hash(r.content))):
            raise MigrationError("PEER", f"Destination answered HTTP {r.status_code} without a valid signature "
                                         "(wrong URL, a proxy in between, or Cloudflare Access blocking).", 502)
        data = r.json()
        if r.status_code >= 400:
            d = data.get("detail") or {}
            raise MigrationError(d.get("code", "PEER"), d.get("message", f"HTTP {r.status_code}"), r.status_code)
        return data


async def source_pair(dest_url: str, code: str, cf_id: str = "", cf_secret: str = "") -> dict:
    if not dest_url.startswith(("https://", "http://")):
        raise MigrationError("URL", "The destination URL must start with https://", 422)
    if await _active("source") or await _active("destination"):
        raise MigrationError("BUSY", "Another migration is in progress on this server.")
    kc = code_key(code)
    lookup = lookup_of(kc)
    priv = X25519PrivateKey.generate()
    src_pub, me = pub_raw(priv), await maintenance.instance_id()
    body = {"lookup": lookup, "src_pub": src_pub, "src_instance": me, "src_version": APP_VERSION, "src_schema": SCHEMA_VERSION,
            "proof": mac(kc, "src", lookup, src_pub, me)}
    headers = {"CF-Access-Client-Id": cf_id, "CF-Access-Client-Secret": cf_secret} if cf_id and cf_secret else {}
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=False) as c:
            r = await c.post(dest_url.rstrip("/") + PEER_PREFIX + "/pair", json=body, headers=headers)
        data = r.json()
    except Exception as e:  # noqa: BLE001
        raise MigrationError("UNREACHABLE", f"Can't reach the destination's admin API at {dest_url} ({type(e).__name__}).", 502)
    if r.status_code != 200:
        d = data.get("detail") or {} if isinstance(data, dict) else {}
        raise MigrationError(d.get("code", "PAIRING"), d.get("message", f"HTTP {r.status_code}"), 422)
    mid, dst_pub = str(data["id"]), str(data["dst_pub"])
    if not hmac.compare_digest(str(data.get("proof", "")), mac(kc, "dst", mid, src_pub, dst_pub)):
        raise MigrationError("PAIRING", "The destination could not prove it knows the code. Not paired.", 422)
    if int(data.get("dst_schema", 0)) < SCHEMA_VERSION:
        raise MigrationError("VERSION", f"The destination runs an older Marquee (schema {data.get('dst_schema')}). Update it first.", 422)
    K = derive(priv.exchange(X25519PublicKey.from_public_bytes(unb64(dst_pub))), kc, mid, src_pub, dst_pub)
    async with SessionLocal() as s:
        s.add(Migration(id=mid, role="source", state="paired", peer_url=dest_url.rstrip("/"), peer_instance=str(data["dst_instance"])[:64],
                        peer_version=str(data.get("dst_version", ""))[:40], peer_key_fp=hashlib.sha256(dst_pub.encode()).hexdigest(),
                        keys=seal_local({"K": b64(K), "cf_id": cf_id, "cf_secret": cf_secret}),
                        verification=json.dumps({"destination_at_pairing": {"counts": data.get("counts"), "free_bytes": data.get("free_bytes")}}),
                        events=json.dumps([{"at": utcnow().isoformat(), "from": "", "to": "paired", "note": dest_url}])))
        await s.commit()
    await audit.record("migration_paired", target=f"migration:{mid}", detail=f"source -> {dest_url}")
    return public(await get(mid))


async def source_freeze(mid: str, approve: bool) -> dict:
    row = await get(mid)
    if row is None or row.role != "source":
        raise MigrationError("NOT_FOUND", "No such migration.", 404)
    if not await transition(mid, "frozen", "read-only for the final snapshot", allowed_from=("paired",), actor="admin"):
        raise MigrationError("STATE", f"Migration is {row.state}.")
    await maintenance.set_mode("frozen", "migration in progress", mid, actor="admin")
    if approve:
        await source_approve(mid)
    return public(await get(mid))


async def source_approve(mid: str) -> dict:
    """Prior admin approval of the handover: a single-use token, valid 24 h, sent encrypted to the destination."""
    row = await get(mid)
    if row is None or row.role != "source" or row.state in TERMINAL or row.state in NO_ROLLBACK:
        raise MigrationError("STATE", "Nothing to approve.")
    token = secrets.token_urlsafe(32)
    await set_keys(mid, token=token, token_delivered=False)
    await save(mid, approved_at=utcnow(), handover_expires_at=utcnow() + TOKEN_TTL,
               handover_token_hash=hashlib.sha256(token.encode()).hexdigest())
    await audit.record("migration_handover_approved", target=f"migration:{mid}")
    return public(await get(mid))


async def build_package(mid: str) -> None:
    from . import backup_service

    row = await get(mid)
    sk = subkeys(unb64(keys_of(row)["K"]))
    d = pkg_dir(mid)
    path = d / "package.mqbk"
    manifest = await backup_service.write_backup_file(path, KeySpec.raw(sk["pkg"], f"migration {mid}"), "migration")
    from .backup_data import secret_fingerprint

    await set_keys(mid, secret_fp=secret_fingerprint(cfg.session_secret))
    await save(mid, package_sha256=manifest["sha256"], package_size=manifest["size"], fingerprint=json.dumps(manifest["tables"]))


async def source_tick(mid: str) -> Migration:
    """Drive the source side one step further. Safe to call repeatedly and concurrently-guarded by the caller."""
    row = await get(mid)
    if row is None or row.role != "source" or row.state in ("completed", "failed", "rolled_back", "paired"):
        return row
    try:
        await _tick(row)
        await save(mid, error="")
    except MigrationError as e:
        await save(mid, error=f"{e.code}: {e}")
    except (httpx.HTTPError, OSError) as e:
        await save(mid, error=f"network: {type(e).__name__} (will retry)")
    return await get(mid)


async def _tick(row: Migration) -> None:
    mid = row.id
    if row.state == "frozen":
        if not row.package_sha256 or not (pkg_dir(mid) / "package.mqbk").exists():
            await build_package(mid)
        await transition(mid, "transferring", "package built", allowed_from=("frozen",))
        row = await get(mid)
    k = keys_of(row)
    peer = Peer(row, k)
    if row.state == "transferring":
        st = await peer.call("GET", "status")
        if st["state"] == "paired" or (st["state"] == "transferring" and st["package_size"] != row.package_size):
            await peer.call("POST", "begin", json_body={"size": row.package_size, "sha256": row.package_sha256})
            st = await peer.call("GET", "status")
        if st["state"] == "transferring":
            offset = int(st["received"])
            with open(pkg_dir(mid) / "package.mqbk", "rb") as f:
                f.seek(offset)
                while offset < row.package_size:
                    data = f.read(CHUNK)
                    r = await peer.call("PUT", "chunk", body=data, params={"offset": str(offset)})
                    offset = int(r["received"])
                    f.seek(offset)
                    await save(mid, transferred=offset)
            await peer.call("POST", "complete", json_body={"fingerprint": json.loads(row.fingerprint), "secret_fp": k.get("secret_fp", "")})
        await transition(mid, "transferred", "destination verified the checksum", allowed_from=("transferring",))
        row = await get(mid)
    if k.get("token") and not k.get("token_delivered") and row.state not in NO_ROLLBACK:
        await peer.call("POST", "approval", json_body={"token_box": box(peer.sk["enc"], mid, {
            "token": k["token"], "expires_at": iso(row.handover_expires_at)})})
        await set_keys(mid, token_delivered=True)
    if row.state in ("transferred", "restoring", "verified", "handover_requested"):
        st = await peer.call("GET", "status")
        if st["state"] in ("restoring", "verified", "handover_requested") and SOURCE_FLOW.index(st["state"]) > SOURCE_FLOW.index(row.state):
            if st["state"] in ("verified", "handover_requested"):
                await save(mid, verification=json.dumps({**json.loads(row.verification or "{}"), "destination": st["verification"]}))
            await transition(mid, "restoring" if st["state"] == "restoring" else "verified", f"destination is {st['state']}")
        if st.get("handover"):
            await process_handover(mid, st["handover"])
        row = await get(mid)
    if row.state in ("source_deactivated", "destination_active"):
        ack = json.loads(row.ack or "{}")
        st = await peer.call("POST", "ack", json_body={"ack": ack})  # resent until the destination has it
        if st["state"] in ("destination_active", "completed"):
            await transition(mid, "destination_active", "destination is serving", allowed_from=("source_deactivated",))
        if st["state"] == "completed":
            await transition(mid, "completed", "destination confirmed its public address", allowed_from=("destination_active",))


async def process_handover(mid: str, env: dict) -> dict:
    """Validate the destination's handover request and deactivate this (source) server. Idempotent: a repeat of
    an accepted handover returns the stored acknowledgement and changes nothing."""
    row = await get(mid)
    if row is None or row.role != "source":
        raise MigrationError("NOT_FOUND", "No such migration.", 404)
    k = keys_of(row)
    sk = subkeys(unb64(k["K"]))
    if not check_envelope(sk["d2s"], env) or env.get("type") != "handover_request" or env.get("mid") != mid:
        raise MigrationError("HANDOVER", "Handover request signature invalid.", 401)
    token = str(env.get("token", ""))
    if row.handover_used_at is not None:
        if row.state in NO_ROLLBACK and hmac.compare_digest(hashlib.sha256(token.encode()).hexdigest(), row.handover_token_hash):
            return json.loads(row.ack)  # lost acknowledgement: same answer again
        raise MigrationError("HANDOVER", "Handover token already used.", 409)
    if row.state not in ("verified", "handover_requested"):
        raise MigrationError("HANDOVER", f"Not ready for handover (state {row.state}).", 409)
    if row.approved_at is None or not row.handover_token_hash:
        raise MigrationError("HANDOVER", "The handover was not approved on this server.", 403)
    if not hmac.compare_digest(hashlib.sha256(token.encode()).hexdigest(), row.handover_token_hash):
        raise MigrationError("HANDOVER", "Wrong handover token.", 403)
    exp = row.handover_expires_at if row.handover_expires_at.tzinfo else row.handover_expires_at.replace(tzinfo=timezone.utc)
    if exp < utcnow():
        raise MigrationError("HANDOVER", "The handover approval expired. Approve again.", 403)
    if abs(datetime.now(timezone.utc).timestamp() - float(env.get("ts", 0))) > ENVELOPE_WINDOW:
        raise MigrationError("HANDOVER", "Handover request too old (check clocks).", 401)
    if env.get("package_sha256") != row.package_sha256 or env.get("fingerprint_sha256") != fp_hash(json.loads(row.fingerprint or "{}")):
        raise MigrationError("HANDOVER", "The destination's package or data fingerprint differs from what was sent.", 409)
    if env.get("dst_instance") != row.peer_instance or env.get("dst_key_fp") != row.peer_key_fp:
        raise MigrationError("HANDOVER", "The request does not come from the paired destination.", 403)
    await use_nonce(mid, str(env.get("nonce", "")))
    await transition(mid, "handover_requested", "destination asked for handover", allowed_from=("verified", "handover_requested"))
    # Compare-and-set: the token is consumed exactly once even if two ticks race.
    async with SessionLocal() as s:
        res = await s.execute(update(Migration).where(Migration.id == mid, Migration.handover_used_at.is_(None),
                                                      Migration.state == "handover_requested").values(handover_used_at=utcnow()))
        await s.commit()
    if res.rowcount != 1:
        row = await get(mid)
        if row.ack:
            return json.loads(row.ack)
        raise MigrationError("HANDOVER", "Handover already in progress.", 409)
    await maintenance.set_mode("deactivated", "migrated to another server", mid, actor="migration")
    ack = sign_envelope(sk["s2d"], {"type": "source_deactivated", "mid": mid, "token_hash": row.handover_token_hash,
                                    "package_sha256": row.package_sha256, "src_instance": await maintenance.instance_id(),
                                    "nonce": secrets.token_hex(16), "ts": int(datetime.now(timezone.utc).timestamp())})
    await save(mid, ack=json.dumps(ack))
    await transition(mid, "source_deactivated", "this server no longer serves or writes", allowed_from=("handover_requested",))
    return ack


async def source_cancel(mid: str) -> dict:
    row = await get(mid)
    if row is None or row.role != "source":
        raise MigrationError("NOT_FOUND", "No such migration.", 404)
    if row.state in NO_ROLLBACK or row.handover_used_at is not None:
        raise MigrationError("STATE", "This server already handed over. Rolling back is manual (docs/MIGRATION.md) so two servers never serve at once.")
    if not await transition(mid, "rolled_back", "cancelled on the source", actor="admin"):
        raise MigrationError("STATE", f"Migration is {row.state}.")
    if (await maintenance.get_mode(fresh=True)).get("migration_id") == mid:
        await maintenance.set_mode("normal", "migration cancelled", mid, actor="admin")
    try:
        await Peer(row, keys_of(row)).call("POST", "cancel", json_body={})
    except Exception:  # noqa: BLE001  (best effort: the destination stays in standby either way)
        pass
    return public(await get(mid))


async def tick_all() -> None:
    """Worker loop body: drive every active source-side migration."""
    from .rds import redis

    async with SessionLocal() as s:
        mids = [m for (m,) in await s.execute(select(Migration.id).where(Migration.role == "source", Migration.state.not_in(("paired", *TERMINAL))))]
    for mid in mids:
        try:
            if not await redis.set(f"mig:tick:{mid}", "1", nx=True, ex=600):
                continue
        except Exception:  # noqa: BLE001
            pass
        try:
            await source_tick(mid)
        finally:
            try:
                await redis.delete(f"mig:tick:{mid}")
            except Exception:  # noqa: BLE001
                pass
