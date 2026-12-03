import json

import pytest

from app.portable_backup import TABLES, seal, unseal


def test_portable_roundtrip_and_wrong_password():
    payload = {"version": 1, "secret": "a" * 48, "tables": {t.name: [] for t in TABLES}}
    envelope = seal(payload, "a-long-backup-password")
    raw = json.dumps(envelope).encode()
    assert b"a" * 48 not in raw
    assert unseal(raw, "a-long-backup-password") == payload
    with pytest.raises(ValueError):
        unseal(raw, "wrong-password-123")


def test_tampered_backup():
    payload = {"version": 1, "secret": "b" * 48, "tables": {t.name: [] for t in TABLES}}
    envelope = seal(payload, "a-long-backup-password")
    envelope["data"] = "x" + envelope["data"][1:]
    with pytest.raises(ValueError):
        unseal(json.dumps(envelope).encode(), "a-long-backup-password")
