"""Operational tables for backups, restores, maintenance mode and migrations.

None of these are part of a backup: they describe this installation (its own backup history, its own mode,
its side of a migration), so a restore or a migration package never carries them across.
"""

from datetime import datetime

from sqlalchemy import BigInteger, DateTime, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from .db import Base
from .models import utcnow


class BackupRun(Base):
    __tablename__ = "backup_runs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    kind: Mapped[str] = mapped_column(String(16))  # manual | scheduled | pre-restore | migration | upload
    status: Mapped[str] = mapped_column(String(16), default="running")  # running | ok | failed
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    filename: Mapped[str] = mapped_column(String(200), default="")
    destinations: Mapped[str] = mapped_column(Text, default="[]")  # JSON list of {target, ok, error}
    size: Mapped[int] = mapped_column(BigInteger, default=0)
    sha256: Mapped[str] = mapped_column(String(64), default="")
    manifest: Mapped[str] = mapped_column(Text, default="{}")
    error: Mapped[str] = mapped_column(Text, default="")
    actor: Mapped[str] = mapped_column(String(40), default="")


class AppState(Base):
    __tablename__ = "app_state"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[str] = mapped_column(Text)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)


class RestoreJournal(Base):
    """Written in the same transaction as the restored rows: its presence proves the data part committed."""

    __tablename__ = "restore_journal"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    applied_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    secret_sha256: Mapped[str] = mapped_column(String(64), default="")
    origin: Mapped[str] = mapped_column(String(80), default="")


class Migration(Base):
    __tablename__ = "migrations"

    id: Mapped[str] = mapped_column(String(40), primary_key=True)
    role: Mapped[str] = mapped_column(String(12))  # source | destination
    state: Mapped[str] = mapped_column(String(24), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)
    peer_url: Mapped[str] = mapped_column(String(300), default="")
    lookup: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)  # pairing code lookup
    code_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    pair_failures: Mapped[int] = mapped_column(Integer, default=0)
    keys: Mapped[str] = mapped_column(Text, default="")  # localdata.seal_local JSON (key material)
    peer_instance: Mapped[str] = mapped_column(String(64), default="")
    peer_version: Mapped[str] = mapped_column(String(40), default="")
    peer_key_fp: Mapped[str] = mapped_column(String(64), default="")
    package_sha256: Mapped[str] = mapped_column(String(64), default="")
    package_size: Mapped[int] = mapped_column(BigInteger, default=0)
    transferred: Mapped[int] = mapped_column(BigInteger, default=0)
    fingerprint: Mapped[str] = mapped_column(Text, default="")  # expected data fingerprint (JSON)
    verification: Mapped[str] = mapped_column(Text, default="")  # destination check results (JSON)
    handover_token_hash: Mapped[str] = mapped_column(String(64), default="")
    handover_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    handover_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    ack: Mapped[str] = mapped_column(Text, default="")  # signed acknowledgement (JSON), kept for idempotent retries
    events: Mapped[str] = mapped_column(Text, default="[]")
    error: Mapped[str] = mapped_column(Text, default="")


class MigrationNonce(Base):
    """Every nonce a peer used. A repeat is a replay and is refused."""

    __tablename__ = "migration_nonces"

    nonce: Mapped[str] = mapped_column(String(64), primary_key=True)
    migration_id: Mapped[str] = mapped_column(String(40), index=True)
    at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)
