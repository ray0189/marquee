"""Phase 9: backup format, integrity, restore staging/apply/recovery, scheduling, retention, S3 SigV4."""

import asyncio
import hashlib
import io
import json
import os
import struct
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from sqlalchemy import func, select

from app import backup_service as svc, rds, restore, settings_store as store
from app.backup_crypto import CHUNK, MAGIC, BackupError, KeySpec, Writer, decrypt_stream
from app.backup_data import TABLES, Reader, fingerprint, write_rows
from app.config import cfg
from app.db import SessionLocal, engine, init_db
from app.localdata import data_dir, secret_path
from app.main import app
from app.models import AuditEvent, Device, History, Link, Setting
from app.ops_models import BackupRun, RestoreJournal
from app.security import encrypt, hash_token, new_token
from app.version import SCHEMA_VERSION

PW = "correct horse battery"


@pytest.fixture(scope="module", autouse=True)
async def _db():
    await init_db()


@pytest.fixture(autouse=True)
async def _clean(monkeypatch):
    await rds.redis.flushall()
    restore.cancel()
    restore.journal_path().unlink(missing_ok=True)
    # The test secret comes from the environment; make it "file-managed" like a default Docker install.
    monkeypatch.delenv("SESSION_SECRET", raising=False)
    secret_path().parent.mkdir(parents=True, exist_ok=True)
    secret_path().write_text(cfg.session_secret)
    yield


def client():
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


# --- format -----------------------------------------------------------------------------------------------------


def seal_bytes(data: bytes, key: KeySpec, meta=None) -> bytes:
    buf = io.BytesIO()
    w = Writer(buf, key, meta or {"created_at": "2026-01-01T00:00:00+00:00"})
    w.write(data)
    w.close()
    return buf.getvalue()


def open_bytes(raw: bytes, password=None, key=None) -> bytes:
    _, it = decrypt_stream(io.BytesIO(raw), password=password, key=key)
    return b"".join(it)


def test_stream_roundtrip_wrong_password_and_tamper():
    key = KeySpec.from_password(PW)
    data = os.urandom(CHUNK * 2 + 1234)  # three chunks
    raw = seal_bytes(data, key)
    assert open_bytes(raw, password=PW) == data
    with pytest.raises(BackupError) as e:
        open_bytes(raw, password="wrong password here")
    assert e.value.code == "WRONG_PASSWORD"
    bad = bytearray(raw)
    bad[-40] ^= 1  # inside the last chunk
    with pytest.raises(BackupError) as e:
        open_bytes(bytes(bad), password=PW)
    assert e.value.code == "CORRUPT"


def _chunks(raw: bytes):
    (hl,) = struct.unpack(">I", raw[len(MAGIC):len(MAGIC) + 4])
    pos = len(MAGIC) + 4 + hl
    head, out = raw[:pos], []
    while pos < len(raw):
        (n,) = struct.unpack(">I", raw[pos:pos + 4])
        out.append(raw[pos:pos + 4 + n])
        pos += 4 + n
    return head, out


def test_truncation_reorder_and_header_edit_are_detected():
    key = KeySpec.raw(os.urandom(32), "test")
    raw = seal_bytes(os.urandom(CHUNK * 3 + 10), key)
    head, chunks = _chunks(raw)
    assert len(chunks) == 4
    # dropping the final chunk (an interrupted copy that happens to end on a boundary)
    with pytest.raises(BackupError) as e:
        open_bytes(head + b"".join(chunks[:3]), key=key.master)
    assert e.value.code == "TRUNCATED"
    # cut mid-chunk
    with pytest.raises(BackupError) as e:
        open_bytes(raw[:-7], key=key.master)
    assert e.value.code == "TRUNCATED"
    # swapping two chunks
    with pytest.raises(BackupError) as e:
        open_bytes(head + chunks[1] + chunks[0] + chunks[2] + chunks[3], key=key.master)
    assert e.value.code == "CORRUPT"
    # extra bytes after the end
    with pytest.raises(BackupError) as e:
        open_bytes(raw + b"x", key=key.master)
    assert e.value.code == "CORRUPT"
    # an edited header (same length) fails every chunk: it is bound as associated data
    edited = raw.replace(b"2026-01-01", b"2027-01-01", 1)
    with pytest.raises(BackupError) as e:
        open_bytes(edited, key=key.master)
    assert e.value.code == "CORRUPT"


def test_unsupported_format_version():
    key = KeySpec.raw(os.urandom(32), "test")
    raw = seal_bytes(b"x", key)
    edited = raw.replace(b'"format_version": 2', b'"format_version": 9', 1)
    with pytest.raises(BackupError) as e:
        open_bytes(edited, key=key.master)
    assert e.value.code == "VERSION"
    with pytest.raises(BackupError) as e:
        open_bytes(b"not a backup at all", key=key.master)
    assert e.value.code == "FORMAT"


# --- database round trip ----------------------------------------------------------------------------------------


async def seed() -> dict:
    token = new_token()
    async with SessionLocal() as s:
        link = Link(label="Sami", token_hash=hash_token(token), token_enc=encrypt(token), play_count=3)
        s.add(link)
        await s.flush()
        s.add(Device(link_id=link.id, session_hash=hashlib.sha256(os.urandom(8)).hexdigest(), user_agent="UA", ip="10.0.0.1",
                     prev_session_hash="ab" * 32, rotated_at=datetime.now(timezone.utc)))
        s.add(History(link_id=link.id, media_type="tv", tmdb_id=1399, season=1, episode=2, position=12.5, duration=3600, title="T"))
        s.add(AuditEvent(action="seed", target="x"))
        await s.commit()
        lid = link.id
    await store.put("torbox_key", "tb-secret-key-123", secret=True)
    await store.put("advanced", {"playback": {"quality_mode": "max"}})
    return {"token": token, "link_id": lid}


async def counts() -> dict:
    async with SessionLocal() as s:
        return {t.name: (await s.execute(select(func.count()).select_from(t))).scalar_one() for t in TABLES}


async def stage_run(run: dict, password=PW) -> dict:
    src = svc.local_dir() / run["filename"]
    tmp = restore.rdir() / "copy.mqbk"
    restore._copy(src, tmp)
    path, key, preview = restore.prepare(tmp, password)
    return restore.stage(path, key, preview, recovery_password=password)


async def test_backup_restore_roundtrip_keeps_invites_and_credentials():
    s0 = await seed()
    before = await counts()
    async with engine.connect() as conn:
        fp_before = await fingerprint(conn)
    run = await svc.create_backup("manual", password=PW)
    assert run["status"] == "ok" and run["counts"]["links"] == before["links"] and run["size"] > 0
    side = json.loads((svc.local_dir() / run["filename"]).with_suffix(".json").read_text())
    assert side["sha256"] == run["sha256"] and side["schema_version"] == SCHEMA_VERSION and "secret" not in side

    # Damage the live data after the backup.
    async with SessionLocal() as s:
        await s.execute(Link.__table__.delete())
        s.add(Link(label="intruder", token_hash="f" * 64))
        await s.commit()
    await store.put("torbox_key", "other-key-xxxx", secret=True)

    pending = await stage_run(run)
    assert pending["preview"]["secret_matches"] is True
    assert pending["preview"]["counts"]["links"] == before["links"]
    assert await restore.apply() == restore.EXIT_OK
    assert restore.public_pending() is None and restore.last_result()["ok"]

    async with engine.connect() as conn:
        fp_after = await fingerprint(conn, fp_before)
    for name in ("links", "devices", "history", "settings"):
        assert fp_after[name] == fp_before[name], name
    store._cache.clear()
    assert await store.get("torbox_key") == "tb-secret-key-123"
    # The invite link still works: same signing secret, same token hash.
    async with client() as c:
        r = await c.post("/api/join", json={"token": s0["token"]})
        assert r.status_code == 200, r.text
    # A safety backup of the replaced state exists and opens with the same password.
    rec = [p for p in svc.local_dir().iterdir() if "-pre-restore-" in p.name and p.suffix == ".mqbk"]
    assert rec
    with open(sorted(rec)[-1], "rb") as f:
        r = Reader(f, password=PW)
        r.first()
        labels = [row["label"] for t, row in r.rows() if t.name == "links"]
    assert "intruder" in labels


async def test_wrong_password_and_tampered_file_are_refused_at_staging():
    await seed()
    run = await svc.create_backup("manual", password=PW)
    src = svc.local_dir() / run["filename"]
    with pytest.raises(BackupError) as e:
        restore.prepare(src, "not the password!")
    assert e.value.code == "WRONG_PASSWORD"
    raw = bytearray(src.read_bytes())
    raw[len(raw) // 2] ^= 0x40
    bad = restore.rdir() / "bad.mqbk"
    bad.write_bytes(bytes(raw))
    with pytest.raises(BackupError) as e:
        restore.prepare(bad, PW)
    assert e.value.code in ("CORRUPT", "TRUNCATED")
    trunc = restore.rdir() / "trunc.mqbk"
    trunc.write_bytes(src.read_bytes()[: len(raw) - 100])
    with pytest.raises(BackupError) as e:
        restore.prepare(trunc, PW)
    assert e.value.code == "TRUNCATED"
    assert restore.public_pending() is None


async def _crafted(path, secret: str, schema_version: int = SCHEMA_VERSION, extra_rows=()) -> KeySpec:
    key = KeySpec.from_password(PW)

    async def rows():
        async with engine.connect() as conn:
            from app.backup_data import _db_rows

            async for t, r in _db_rows(conn):
                yield t, r
        for t, r in extra_rows:
            yield t, r

    with open(path, "wb") as f:
        w = Writer(f, key, {"created_at": datetime.now(timezone.utc).isoformat(), "schema_version": schema_version})
        await write_rows(rows(), w, secret, "manual", schema_version=schema_version)
        w.close()
    return key


async def test_incompatible_newer_schema_is_refused():
    p = restore.rdir() / "newer.mqbk"
    await _crafted(p, cfg.session_secret, schema_version=SCHEMA_VERSION + 1)
    with pytest.raises(BackupError) as e:
        restore.prepare(p, PW)
    assert e.value.code == "INCOMPATIBLE"


async def test_env_managed_secret_blocks_a_different_secret(monkeypatch):
    p = restore.rdir() / "other-secret.mqbk"
    await _crafted(p, "z" * 48)
    path, key, preview = restore.prepare(p, PW)
    assert preview["secret_matches"] is False
    monkeypatch.setenv("SESSION_SECRET", "y" * 48)  # set in .env, differs from the file and the backup
    preview = restore.inspect_file(path, master=key.master)
    with pytest.raises(BackupError) as e:
        restore.stage(path, key, preview, recovery_password=PW)
    assert e.value.code == "SECRET_ENV"


class Crash(BaseException):
    """Stands in for the process dying (not caught by `except Exception`)."""


async def test_crash_after_commit_before_secret_is_completed_on_next_start(monkeypatch):
    await seed()
    new_secret = "n" * 48
    p = restore.rdir() / "secret-change.mqbk"
    await _crafted(p, new_secret)
    path, key, preview = restore.prepare(p, PW)
    restore.stage(path, key, preview, recovery_password=PW)
    real = restore._finish_secret
    monkeypatch.setattr(restore, "_finish_secret", lambda j: (_ for _ in ()).throw(Crash()))
    with pytest.raises(Crash):
        await restore.apply()
    j = json.loads(restore.journal_path().read_text())
    assert j["phase"] == "secret"
    assert secret_path().read_text() == cfg.session_secret  # not yet switched
    async with SessionLocal() as s:
        assert await s.get(RestoreJournal, j["id"]) is not None  # data committed
    monkeypatch.setattr(restore, "_finish_secret", real)
    assert await restore.apply() == restore.EXIT_OK  # next container start
    assert secret_path().read_text() == new_secret
    assert (secret_path().parent / "session_secret.prev").read_text() == cfg.session_secret
    assert not restore.journal_path().exists()


async def test_crash_mid_transaction_changes_nothing_and_retries(monkeypatch):
    await seed()
    before = await counts()
    run = await svc.create_backup("manual", password=PW)
    async with SessionLocal() as s:
        s.add(Link(label="after-backup", token_hash=os.urandom(32).hex()))
        await s.commit()
    await stage_run(run)
    real_rows = Reader.rows

    def dying(self):
        for i, item in enumerate(real_rows(self)):
            if i == 2:
                raise Crash()
            yield item

    monkeypatch.setattr(Reader, "rows", dying)
    with pytest.raises(Crash):
        await restore.apply()
    assert (await counts())["links"] == before["links"] + 1  # rolled back: untouched
    assert json.loads(restore.journal_path().read_text())["phase"] == "db"
    monkeypatch.setattr(Reader, "rows", real_rows)
    assert await restore.apply() == restore.EXIT_OK
    assert (await counts())["links"] == before["links"]


async def test_apply_refuses_while_other_marquee_processes_are_connected(monkeypatch):
    await seed()
    run = await svc.create_backup("manual", password=PW)
    await stage_run(run)

    async def one(conn):
        return 1

    monkeypatch.setattr(restore, "_others_connected", one)
    assert await restore.apply() == restore.EXIT_BUSY
    p = restore.public_pending()
    assert p and "stop the api and worker" in p["last_error"]


async def test_legacy_v1_portable_backup_still_restores():
    from app.portable_backup import TABLES as V1, seal

    s0 = await seed()
    async with engine.connect() as conn:
        tables = {}
        for t in V1:
            rows = [dict(r) for r in (await conn.execute(select(t))).mappings()]
            for r in rows:
                for k, v in r.items():
                    if isinstance(v, datetime):
                        r[k] = v.replace(tzinfo=timezone.utc).isoformat() if v.tzinfo is None else v.isoformat()
            tables[t.name] = rows
    env = seal({"version": 1, "secret": cfg.session_secret, "tables": tables}, PW)
    p = restore.rdir() / "v1.json"
    p.write_text(json.dumps(env))
    path, key, preview = restore.prepare(p, PW)
    assert preview["schema_version"] == 1 and preview["secret_matches"]
    restore.stage(path, key, preview, recovery_password=PW)
    assert await restore.apply() == restore.EXIT_OK
    async with SessionLocal() as s:
        assert (await s.execute(select(Link).where(Link.token_hash == hash_token(s0["token"])))).scalar_one()


# --- PostgreSQL-only statements (exercised with a stand-in connection) ------------------------------------------


class FakePg:
    class dialect:
        name = "postgresql"

    def __init__(self, scalar=0):
        self.sql, self._scalar = [], scalar

    async def execute(self, stmt, params=None):
        self.sql.append(str(stmt))
        outer = self

        class R:
            def scalar_one(self):
                return outer._scalar

        return R()


async def test_pg_only_statements():
    from app.backup_data import reset_sequences

    c = FakePg(scalar=2)
    assert await restore._others_connected(c) == 2
    assert "pg_stat_activity" in c.sql[0] and "marquee-app" in c.sql[0] and "pg_backend_pid" in c.sql[0]
    c = FakePg()
    await reset_sequences(c)
    assert any("pg_get_serial_sequence('links'" in s for s in c.sql)
    assert any("pg_get_serial_sequence('audit_log'" in s for s in c.sql)


# --- schedule and retention -------------------------------------------------------------------------------------


async def test_scheduler_runs_when_due_and_applies_retention():
    for p in svc.local_dir().iterdir():
        if "-scheduled-" in p.name:
            p.unlink()
    async with SessionLocal() as s:
        await s.execute(BackupRun.__table__.delete())
        await s.commit()
    assert await svc.scheduled_tick() is None  # disabled by default
    await store.put("backup_config", {"schedule": {"enabled": True, "interval_hours": 6, "retention": 2, "target": "local"}})
    await store.put("backup_password", PW, secret=True)
    assert await svc.due()
    for _ in range(3):
        run = await svc.scheduled_tick()
        assert run and run["status"] == "ok"
        await asyncio.sleep(1.05)  # names carry the second
        async with SessionLocal() as s:  # pretend the interval passed
            last = (await s.execute(select(BackupRun).order_by(BackupRun.id.desc()))).scalars().first()
            last.started_at = datetime.now(timezone.utc) - timedelta(hours=7)
            await s.commit()
    kept = [o["name"] for o in await svc.list_target("local") if "-scheduled-" in o["name"]]
    assert len(kept) == 2
    # Not due right after a run.
    async with SessionLocal() as s:
        last = (await s.execute(select(BackupRun).order_by(BackupRun.id.desc()))).scalars().first()
        last.started_at = datetime.now(timezone.utc)
        await s.commit()
    assert not await svc.due()
    await store.put("backup_config", {})
    await store.remove("backup_password")


async def test_failed_backup_raises_alert():
    await store.put("backup_config", {"schedule": {"enabled": True, "interval_hours": 1, "retention": 2, "target": "s3"}})
    await store.remove("backup_s3_secret")
    await store.put("backup_password", PW, secret=True)
    async with SessionLocal() as s:
        await s.execute(BackupRun.__table__.delete())
        await s.commit()
    run = await svc.scheduled_tick()
    assert run is None or run["status"] == "failed"
    h = await svc.history()
    assert h[0]["status"] == "failed" and "S3" in h[0]["error"]
    alert = await svc.get_state("backup_alert")
    assert alert and "S3" in alert["message"]
    await store.put("backup_config", {})
    await store.remove("backup_password")
    await svc.set_state("backup_alert", None)


def test_nas_path_must_be_under_allowed_roots(tmp_path):
    with pytest.raises(BackupError):
        svc.nas_dir("/etc")
    with pytest.raises(BackupError):
        svc.nas_dir("relative/path")


# --- S3 SigV4 ---------------------------------------------------------------------------------------------------

AK, SK = "AKIAIOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
HOST = "examplebucket.s3.amazonaws.com"
WHEN = datetime(2013, 5, 24, tzinfo=timezone.utc)


@pytest.mark.parametrize("method,path,query,headers,body,sig", [
    # https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html (the four worked examples)
    ("GET", "/test.txt", {}, {"Range": "bytes=0-9"}, b"", "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"),
    ("PUT", "/test$file.text", {}, {"Date": "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY"},
     b"Welcome to Amazon S3.", "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd"),
    ("GET", "/", {"lifecycle": ""}, {}, b"", "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543"),
    ("GET", "/", {"max-keys": "2", "prefix": "J"}, {}, b"", "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"),
])
def test_sigv4_aws_published_vectors(method, path, query, headers, body, sig):
    from app.s3sig import sign

    h = sign(method, HOST, path, query, headers, hashlib.sha256(body).hexdigest(), AK, SK, "us-east-1", WHEN)
    assert h["Authorization"].endswith("Signature=" + sig)
    assert h["x-amz-date"] == "20130524T000000Z"


async def test_s3_client_put_list_get_delete(monkeypatch, tmp_path):
    from app import s3sig

    objects: dict[str, bytes] = {}
    seen = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        assert req.headers["authorization"].startswith("AWS4-HMAC-SHA256 Credential=AK/")
        assert "/auto/s3/aws4_request" in req.headers["authorization"]
        key = req.url.path.split("/", 2)[2] if req.url.path.count("/") >= 2 else ""
        if req.method == "PUT":
            body = req.read()
            assert hashlib.sha256(body).hexdigest() == req.headers["x-amz-content-sha256"]
            objects[key] = body
            return httpx.Response(200)
        if req.method == "GET" and req.url.params.get("list-type") == "2":
            items = "".join(f"<Contents><Key>{k}</Key><Size>{len(v)}</Size><LastModified>x</LastModified></Contents>" for k, v in objects.items())
            xml = f'<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">{items}<IsTruncated>false</IsTruncated></ListBucketResult>'
            return httpx.Response(200, content=xml.encode())
        if req.method == "GET":
            return httpx.Response(200, content=objects[key]) if key in objects else httpx.Response(404, content=b"<Error><Code>NoSuchKey</Code></Error>")
        if req.method == "DELETE":
            objects.pop(key, None)
            return httpx.Response(204)
        return httpx.Response(400)

    real = httpx.AsyncClient
    monkeypatch.setattr(s3sig.httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(handler), **kw))
    s3 = s3sig.S3("https://acct.r2.example.com", "auto", "bkt", "AK", "SK", prefix="marquee/")
    f = tmp_path / "a.mqbk"
    f.write_bytes(b"hello" * 1000)
    await s3.put_file("a.mqbk", f)
    assert seen[-1].url.path == "/bkt/marquee/a.mqbk"
    assert [o["name"] for o in await s3.list()] == ["a.mqbk"]
    out = tmp_path / "b.mqbk"
    await s3.get_file("a.mqbk", out)
    assert out.read_bytes() == f.read_bytes()
    await s3.delete("a.mqbk")
    assert await s3.list() == []
    with pytest.raises(s3sig.S3Error, match="404 NoSuchKey"):
        await s3.get_file("a.mqbk", out)


# --- admin API --------------------------------------------------------------------------------------------------


async def test_admin_api_backup_upload_inspect_stage(monkeypatch):
    monkeypatch.setattr(cfg, "admin_token", "adm-token-123456")
    hdr = {"X-Admin-Token": "adm-token-123456"}
    await seed()
    async with client() as c:
        assert (await c.get("/api/admin/backup/status")).status_code == 401
        r = await c.post("/api/admin/backup/run", json={"password": PW}, headers=hdr)
        assert r.status_code == 200, r.text
        run = r.json()
        st = (await c.get("/api/admin/backup/status", headers=hdr)).json()
        assert st["history"][0]["id"] == run["id"] and st["password_set"] is False
        assert "backup_s3_secret" not in json.dumps(st) and PW not in json.dumps(st)
        raw = (await c.get(f"/api/admin/backup/runs/{run['id']}/download", headers=hdr)).content
        assert raw.startswith(MAGIC)
        up = (await c.post("/api/admin/backup/upload", content=raw, headers={**hdr, "Content-Type": "application/octet-stream"})).json()
        assert up["sha256"] == run["sha256"]
        r = await c.post("/api/admin/backup/inspect", json={"source": {"upload_id": up["upload_id"]}, "password": "wrong password!!"}, headers=hdr)
        assert r.status_code == 422 and r.json()["detail"]["code"] == "WRONG_PASSWORD"
        r = await c.post("/api/admin/backup/inspect", json={"source": {"upload_id": up["upload_id"]}, "password": PW}, headers=hdr)
        assert r.status_code == 200 and r.json()["counts"]["links"] >= 1 and r.json()["secret_matches"] and "_secret" not in r.json()
        r = await c.post("/api/admin/backup/restore/stage", json={"source": {"upload_id": up["upload_id"]}, "password": PW, "confirm": "yes"}, headers=hdr)
        assert r.status_code == 422 and r.json()["detail"]["code"] == "CONFIRM"
        r = await c.post("/api/admin/backup/restore/stage", json={"source": {"upload_id": up["upload_id"]}, "password": PW, "confirm": restore.CONFIRM_PHRASE}, headers=hdr)
        assert r.status_code == 200, r.text
        assert (await c.get("/api/admin/backup/status", headers=hdr)).json()["pending_restore"]["id"] == r.json()["id"]
        assert (await c.delete("/api/admin/backup/restore/pending", headers=hdr)).json()["ok"]
        r = await c.put("/api/admin/backup/config", headers=hdr, json={
            "config": {"schedule": {"enabled": True, "interval_hours": 24, "retention": 7, "target": "s3"},
                       "s3": {"endpoint": "https://acct.r2.example.com", "region": "auto", "bucket": "my-bucket", "access_key_id": "AKID"}},
            "password": PW, "s3_secret": "super-secret-value"})
        assert r.status_code == 200, r.text
        st = (await c.get("/api/admin/backup/status", headers=hdr)).json()
        assert st["password_set"] and st["s3_secret_set"] and "super-secret-value" not in json.dumps(st)
    await store.put("backup_config", {})
    await store.remove("backup_password")
    await store.remove("backup_s3_secret")
