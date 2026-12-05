"""Phase 10: migration state machine, pairing, request authentication, handover and maintenance modes.

The end-to-end test runs a second Marquee as a real process (tests/peer_server.py: own SQLite, data dir, secret
and fake Redis) on 127.0.0.1, and drives this process as the source against it over HTTP.
"""

import asyncio
import hashlib
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from datetime import timedelta
from pathlib import Path

import httpx
import pytest
from sqlalchemy import select

from app import maintenance, migration as mig, rds, settings_store as store
from app.config import cfg
from app.db import SessionLocal, init_db
from app.localdata import data_dir, seal_local
from app.main import app
from app.models import Link, utcnow
from app.ops_models import Migration
from app.security import encrypt, hash_token, new_token

ADMIN = {"X-Admin-Token": "src-admin-token-1"}
DEST_ADMIN = {"X-Admin-Token": "dest-admin-token-1"}
API = Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module", autouse=True)
async def _db():
    await init_db()


@pytest.fixture(autouse=True)
async def _clean(monkeypatch):
    monkeypatch.setattr(cfg, "admin_token", "src-admin-token-1")
    await rds.redis.flushall()
    yield
    async with SessionLocal() as s:  # leave no active migration or special mode behind for other tests
        await s.execute(Migration.__table__.delete())
        await s.commit()
    await maintenance.set_mode("normal")


def client():
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


# --- maintenance mode ----------------------------------------------------------------------------------------------


async def test_frozen_mode_blocks_viewers_and_admin_writes_but_not_backup_or_migration():
    await maintenance.set_mode("frozen", "test")
    async with client() as c:
        r = await c.get("/api/me")
        assert r.status_code == 503 and r.json()["detail"]["code"] == "MAINTENANCE"
        assert (await c.post("/api/join", json={"token": "x" * 40})).status_code == 503
        assert (await c.put("/api/history", json={})).status_code == 503
        h = (await c.get("/api/health")).json()
        assert h["ok"] and h["mode"] == "frozen" and len(h["instance"]) == 16
        assert (await c.get("/api/admin/links", headers=ADMIN)).status_code == 200
        r = await c.put("/api/admin/settings/general", json={"url": "https://x.example.com"}, headers=ADMIN)
        assert r.status_code == 503
        assert (await c.get("/api/admin/backup/status", headers=ADMIN)).status_code == 200
        assert (await c.get("/api/admin/migration", headers=ADMIN)).status_code == 200
    await maintenance.set_mode("normal")
    async with client() as c:
        assert (await c.get("/api/me")).status_code == 401  # back to normal auth


async def test_deactivated_flag_survives_reboot_and_database_reset():
    await maintenance.set_mode("deactivated", "moved", "m1")
    maintenance._cache.update(at=0, value=None)
    await rds.redis.flushall()  # reboot: caches gone
    assert await maintenance.mode() == "deactivated"
    assert await maintenance.worker_paused()
    # Database overwritten (e.g. someone restores an old backup there): the /data file still says deactivated.
    await maintenance._db_put("mode", json.dumps({"mode": "normal"}))
    maintenance._cache.update(at=0, value=None)
    await rds.redis.flushall()
    assert await maintenance.mode() == "deactivated"
    # Only the local CLI reactivates.
    from app import cli

    assert await cli.main(["reactivate"]) == 1
    assert await maintenance.mode() == "deactivated"
    assert await cli.main(["reactivate", "--i-understand"]) == 0
    maintenance._cache.update(at=0, value=None)
    assert await maintenance.mode() == "normal" and not (data_dir() / "maintenance.json").exists()


# --- pairing and request authentication (in-process destination) ---------------------------------------------------


def _src_pair_body(code: str, src_instance: str = "s" * 32):
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

    kc = mig.code_key(code)
    lookup = mig.lookup_of(kc)
    priv = X25519PrivateKey.generate()
    pub = mig.pub_raw(priv)
    return priv, kc, {"lookup": lookup, "src_pub": pub, "src_instance": src_instance, "src_version": "t", "src_schema": 2,
                      "proof": mig.mac(kc, "src", lookup, pub, src_instance)}


async def test_pairing_code_single_use_wrong_proofs_and_expiry():
    d = await mig.dest_start("recovery password!")
    assert len(mig.norm_code(d["code"])) == 20
    priv, kc, body = _src_pair_body(d["code"])
    bad = {**body, "proof": "0" * 64}
    for _ in range(mig.MAX_PAIR_FAILURES - 1):
        with pytest.raises(mig.MigrationError):
            await mig.dest_pair(bad)
    res = await mig.dest_pair(body)  # still usable after 4 failures
    assert res["proof"] == mig.mac(kc, "dst", res["id"], body["src_pub"], res["dst_pub"])
    assert (await mig.get(res["id"])).state == "paired"
    assert await maintenance.mode() == "standby"
    with pytest.raises(mig.MigrationError):  # single use
        await mig.dest_pair(body)
    await mig.dest_cancel(res["id"])
    assert await maintenance.mode() == "normal"  # nothing had arrived: standby lifted

    d = await mig.dest_start("recovery password!")
    _, _, body = _src_pair_body(d["code"])
    for _ in range(mig.MAX_PAIR_FAILURES):
        with pytest.raises(mig.MigrationError):
            await mig.dest_pair({**body, "proof": "1" * 64})
    with pytest.raises(mig.MigrationError):  # burned
        await mig.dest_pair(body)
    assert (await mig.get(d["id"])).state == "failed"

    d = await mig.dest_start("recovery password!")
    await mig.save(d["id"], code_expires_at=utcnow() - timedelta(seconds=1))
    _, _, body = _src_pair_body(d["code"])
    with pytest.raises(mig.MigrationError, match="expired"):
        await mig.dest_pair(body)


async def _paired_destination() -> tuple[str, dict]:
    d = await mig.dest_start("recovery password!")
    priv, kc, body = _src_pair_body(d["code"])
    res = await mig.dest_pair(body)
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PublicKey

    K = mig.derive(priv.exchange(X25519PublicKey.from_public_bytes(mig.unb64(res["dst_pub"]))), kc, res["id"], body["src_pub"], res["dst_pub"])
    return res["id"], mig.subkeys(K)


def _signed(sk, mid, method, sub, body=b"", ts=None, nonce=None):
    path = f"{mig.PEER_PREFIX}/{mid}/{sub}"
    ts = ts or str(int(time.time()))
    nonce = nonce or os.urandom(16).hex()
    return path, {"X-MQ-Mig-Ts": ts, "X-MQ-Mig-Nonce": nonce, "X-MQ-Mig-Sig": mig.mac(sk["s2d"], method, path, ts, nonce, mig.body_hash(body))}


async def test_peer_requests_need_signature_fresh_timestamp_and_unique_nonce():
    mid, sk = await _paired_destination()
    async with client() as c:
        path, h = _signed(sk, mid, "GET", "status")
        r = await c.get(path, headers=h)
        assert r.status_code == 200 and r.json()["state"] == "paired"
        assert r.headers["x-mq-mig-resp"] == mig.mac(sk["d2s"], h["X-MQ-Mig-Nonce"], mig.body_hash(r.content))
        assert (await c.get(path, headers=h)).status_code == 409  # replayed nonce
        _, h2 = _signed(sk, mid, "GET", "status", ts=str(int(time.time()) - 3600))
        assert (await c.get(path, headers=h2)).status_code == 401  # stale
        _, h3 = _signed({"s2d": b"x" * 32}, mid, "GET", "status")
        assert (await c.get(path, headers=h3)).status_code == 401  # wrong key
        assert (await c.get(path)).status_code == 401  # unsigned
        # Admin routes still need the admin; peer routes never accept the admin token alone.
        assert (await c.get(path, headers=ADMIN)).status_code == 401
    await mig.dest_cancel(mid)


# --- handover rules on the source -------------------------------------------------------------------------------


async def _source_ready(**over) -> tuple[str, dict, str]:
    mid = os.urandom(16).hex()
    K = os.urandom(32)
    token = "tok-" + os.urandom(8).hex()
    fp = {"links": {"count": 1, "sha256": "a" * 64, "max_id": 1}}
    fields = dict(id=mid, role="source", state="verified", peer_url="http://dest.example.com", peer_instance="d" * 32,
                  peer_key_fp="f" * 64, package_sha256="p" * 64, package_size=10, fingerprint=json.dumps(fp),
                  approved_at=utcnow(), handover_expires_at=utcnow() + timedelta(hours=1),
                  handover_token_hash=hashlib.sha256(token.encode()).hexdigest(), keys=seal_local({"K": mig.b64(K)}))
    fields.update(over)
    async with SessionLocal() as s:
        s.add(Migration(**fields))
        await s.commit()
    return mid, mig.subkeys(K), token


def _env(sk, mid, token, **over):
    e = {"type": "handover_request", "mid": mid, "token": token, "package_sha256": "p" * 64,
         "fingerprint_sha256": mig.fp_hash({"links": {"count": 1, "sha256": "a" * 64, "max_id": 1}}),
         "dst_instance": "d" * 32, "dst_key_fp": "f" * 64, "nonce": os.urandom(16).hex(), "ts": int(time.time())}
    e.update(over)
    return mig.sign_envelope(sk["d2s"], e)


async def test_handover_validation_single_use_and_idempotent_ack():
    mid, sk, token = await _source_ready()
    bad_cases = [
        _env({"d2s": b"z" * 32}, mid, token),            # forged MAC
        _env(sk, mid, "wrong-token"),                     # wrong token
        _env(sk, mid, token, package_sha256="q" * 64),   # different package
        _env(sk, mid, token, dst_instance="e" * 32),     # different destination
        _env(sk, mid, token, ts=int(time.time()) - 7200),  # stale
        _env(sk, "other", token),                         # other migration
    ]
    for env in bad_cases:
        with pytest.raises(mig.MigrationError):
            await mig.process_handover(mid, env)
    assert (await mig.get(mid)).state == "verified" and await maintenance.mode() == "normal"
    env = _env(sk, mid, token)
    ack = await mig.process_handover(mid, env)
    assert mig.check_envelope(sk["s2d"], ack) and ack["type"] == "source_deactivated"
    row = await mig.get(mid)
    assert row.state == "source_deactivated" and row.handover_used_at is not None
    assert await maintenance.mode() == "deactivated"
    # Lost acknowledgement: the destination asks again (new envelope, same token) -> same ack, no new transition.
    assert await mig.process_handover(mid, _env(sk, mid, token)) == ack
    # Exactly the same envelope again (replay) -> still the stored ack, nothing else happens.
    assert await mig.process_handover(mid, env) == ack
    # A different token after use is refused.
    with pytest.raises(mig.MigrationError):
        await mig.process_handover(mid, _env(sk, mid, "another-token"))
    # Rolling back automatically is not possible any more.
    with pytest.raises(mig.MigrationError):
        await mig.source_cancel(mid)
    assert await maintenance.mode() == "deactivated"


async def test_handover_requires_prior_approval_and_unexpired_token():
    mid, sk, token = await _source_ready(approved_at=None)
    with pytest.raises(mig.MigrationError, match="not approved"):
        await mig.process_handover(mid, _env(sk, mid, token))
    mid2, sk2, token2 = await _source_ready(handover_expires_at=utcnow() - timedelta(minutes=1))
    with pytest.raises(mig.MigrationError, match="expired"):
        await mig.process_handover(mid2, _env(sk2, mid2, token2))
    mid3, sk3, token3 = await _source_ready(state="transferring")
    with pytest.raises(mig.MigrationError, match="Not ready"):
        await mig.process_handover(mid3, _env(sk3, mid3, token3))
    assert await maintenance.mode() == "normal"


async def test_state_transitions_only_move_forward():
    mid, _, _ = await _source_ready(state="transferring")
    assert not await mig.transition(mid, "paired")
    assert await mig.transition(mid, "transferred")
    assert await mig.transition(mid, "rolled_back")
    assert not await mig.transition(mid, "verified")  # terminal
    events = json.loads((await mig.get(mid)).events)
    assert [e["to"] for e in events] == ["transferred", "rolled_back"]


async def test_rollback_before_handover_is_safe_on_both_sides():
    # Source: cancelling before the handover unfreezes it.
    mid, _, _ = await _source_ready(state="transferring")
    await maintenance.set_mode("frozen", "test", mid)
    row = await mig.source_cancel(mid)  # the destination is unreachable here; cancel still completes locally
    assert row["state"] == "rolled_back" and await maintenance.mode() == "normal"
    # Destination that already applied the restore: cancelling keeps it in standby (it holds a copy of the
    # source's data; only an operator may activate it), so two writable copies can't appear by accident.
    from app.ops_models import RestoreJournal

    dmid, _ = await _paired_destination()
    await mig.set_keys(dmid, restore_id="r" * 32)
    async with SessionLocal() as s:
        s.add(RestoreJournal(id="r" * 32))
        await s.commit()
    row = await mig.dest_cancel(dmid)
    assert row["state"] == "rolled_back" and await maintenance.mode() == "standby"
    async with SessionLocal() as s:
        await s.delete(await s.get(RestoreJournal, "r" * 32))
        await s.commit()


# --- end to end against a second Marquee process ---------------------------------------------------------------


def _free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Dest:
    def __init__(self):
        self.dir = Path(tempfile.mkdtemp(prefix="marquee-dest-"))
        (self.dir / "data").mkdir()
        (self.dir / "data" / "session_secret").write_text("d" * 48)
        self.port = _free_port()
        self.url = f"http://127.0.0.1:{self.port}"
        env = {k: v for k, v in os.environ.items() if k not in ("SESSION_SECRET",)}
        env.update(DATABASE_URL=f"sqlite+aiosqlite:///{self.dir / 'dest.db'}", MARQUEE_DATA_DIR=str(self.dir / "data"),
                   ADMIN_TOKEN="dest-admin-token-1", PYTHONPATH=str(API))
        self.env = env
        self.proc = None

    async def start(self):
        self.proc = subprocess.Popen([sys.executable, str(API / "tests" / "peer_server.py"), str(self.port)], env=self.env, cwd=str(API))
        for _ in range(100):
            try:
                async with httpx.AsyncClient() as c:
                    if (await c.get(self.url + "/api/health")).status_code == 200:
                        return
            except httpx.HTTPError:
                pass
            await asyncio.sleep(0.1)
        raise RuntimeError("destination did not start")

    def stop(self):
        if self.proc:
            self.proc.terminate()
            self.proc.wait(10)
            self.proc = None

    def restore_apply(self) -> int:
        return subprocess.run([sys.executable, str(API / "tests" / "peer_server.py", ), "restore-apply"], env=self.env, cwd=str(API)).returncode

    def http(self):
        return httpx.AsyncClient(base_url=self.url, headers=DEST_ADMIN, timeout=30)


async def test_end_to_end_migration_with_interruption_restart_and_handover(monkeypatch):
    dest = Dest()
    await dest.start()
    try:
        # Source data, including an invite link a friend already has and the public address (pointing at the
        # destination here, so its public reachability check can succeed).
        token = new_token()
        async with SessionLocal() as s:
            s.add(Link(label="Migrating friend", token_hash=hash_token(token), token_enc=encrypt(token)))
            await s.commit()
        await store.put("watch_url", dest.url)
        await store.put("torbox_key", "tb-key-for-migration", secret=True)

        async with dest.http() as d:
            start = (await d.post("/api/admin/migration/destination/start", json={"recovery_password": "dest recovery pw"})).json()
            assert len(start["code"]) == 23
        async with client() as c:
            r = await c.post("/api/admin/migration/source/pair", headers=ADMIN, json={"dest_url": dest.url, "code": "WRONG-CODE0-00000-00000"})
            assert r.status_code == 422
            r = await c.post("/api/admin/migration/source/pair", headers=ADMIN, json={"dest_url": dest.url, "code": start["code"].lower()})
            assert r.status_code == 200, r.text
            mid = r.json()["id"]
            assert mid == start["id"] and r.json()["state"] == "paired"
            r = await c.post(f"/api/admin/migration/{mid}/freeze", headers=ADMIN, json={"confirm": "FREEZE", "approve_handover": True})
            assert r.status_code == 200 and r.json()["state"] == "frozen"
            assert (await c.post("/api/join", json={"token": token})).status_code == 503  # frozen: no writes

            # Network interruption half-way through the transfer.
            monkeypatch.setattr(mig, "CHUNK", 512)
            real_call = mig.Peer.call
            sent = {"n": 0}

            async def flaky(self, method, sub, *a, **kw):
                if sub == "chunk":
                    sent["n"] += 1
                    if sent["n"] == 3:
                        raise httpx.ConnectError("cable pulled")
                return await real_call(self, method, sub, *a, **kw)

            monkeypatch.setattr(mig.Peer, "call", flaky)
            row = (await c.post(f"/api/admin/migration/{mid}/sync", headers=ADMIN)).json()
            assert row["state"] == "transferring" and "network" in row["error"] and 0 < row["transferred"] < row["package_size"]
            dest.stop()  # and the destination crashes/reboots before the source retries
            await dest.start()
            row = (await c.post(f"/api/admin/migration/{mid}/sync", headers=ADMIN)).json()  # resumes at the offset
            assert row["state"] in ("transferred", "restoring"), row  # the same step already sees the restore staged
            assert row["transferred"] == row["package_size"] and sent["n"] > 3
            monkeypatch.setattr(mig.Peer, "call", real_call)

        async with dest.http() as d:
            ov = (await d.get("/api/admin/migration")).json()
            assert ov["migrations"][0]["state"] == "restoring" and ov["mode"]["mode"] == "standby"
            # The destination admin can't request a handover before the data is verified.
            assert (await d.post(f"/api/admin/migration/{mid}/handover")).status_code == 409
        async with httpx.AsyncClient() as anon:
            r = await anon.get(dest.url + "/api/me")
            assert r.status_code == 503 and r.json()["detail"]["mode"] == "standby"

        # Operator restarts the destination: the staged restore is applied offline, then the app starts.
        dest.stop()
        assert dest.restore_apply() == 0
        assert (dest.dir / "data" / "session_secret").read_text() == cfg.session_secret
        await dest.start()

        async with dest.http() as d:
            ov = (await d.get("/api/admin/migration")).json()
            m = ov["migrations"][0]
            assert m["state"] == "verified", m["verification"]
            v = m["verification"]
            assert v["ok"] and v["secret_matches"] and v["invite_links_checked"] >= 1 and v["credentials_readable"]["torbox_key"]
        async with client() as c:
            row = (await c.post(f"/api/admin/migration/{mid}/sync", headers=ADMIN)).json()
            assert row["state"] == "verified"
        async with dest.http() as d:
            r = await d.post(f"/api/admin/migration/{mid}/handover")
            assert r.status_code == 200 and r.json()["state"] == "handover_requested"

        # Lost acknowledgement: the source deactivates but its ack never arrives.
        real_call = mig.Peer.call

        async def drop_ack(self, method, sub, *a, **kw):
            if sub == "ack":
                raise httpx.ReadTimeout("ack lost")
            return await real_call(self, method, sub, *a, **kw)

        monkeypatch.setattr(mig.Peer, "call", drop_ack)
        async with client() as c:
            row = (await c.post(f"/api/admin/migration/{mid}/sync", headers=ADMIN)).json()
            assert row["state"] == "source_deactivated"
            assert (await c.get("/api/me")).json()["detail"]["mode"] == "deactivated"
        async with dest.http() as d:
            assert (await d.get("/api/admin/migration")).json()["mode"]["mode"] == "standby"  # never active without the ack
        monkeypatch.setattr(mig.Peer, "call", real_call)
        async with client() as c:
            row = (await c.post(f"/api/admin/migration/{mid}/sync", headers=ADMIN)).json()  # ack resent
            assert row["state"] == "destination_active", row

        async with httpx.AsyncClient() as anon:
            # The friend's existing invite link works on the destination (same signing secret).
            r = await anon.post(dest.url + "/api/join", json={"token": token})
            assert r.status_code == 200, r.text
        async with dest.http() as d:
            r = (await d.post(f"/api/admin/migration/{mid}/check-public")).json()
            assert r["ok"], r
        async with client() as c:
            row = (await c.post(f"/api/admin/migration/{mid}/sync", headers=ADMIN)).json()
            assert row["state"] == "completed"
            # The source stays deactivated and refuses viewers; its database and files are untouched.
            assert (await c.get("/api/health")).json()["mode"] == "deactivated"
            assert (await c.post("/api/join", json={"token": token})).status_code == 503
        async with SessionLocal() as s:
            assert (await s.execute(select(Link).where(Link.token_hash == hash_token(token)))).scalar_one()
    finally:
        dest.stop()
        await store.remove("watch_url")
        await store.remove("torbox_key")
