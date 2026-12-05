import os
import tempfile

os.environ.setdefault("SESSION_SECRET", "test-secret-test-secret-12345")
# A file, not :memory: (each pooled connection would get its own empty in-memory database).
_db = os.path.join(tempfile.mkdtemp(prefix="marquee-test-"), "test.db")
os.environ.setdefault("DATABASE_URL", f"sqlite+aiosqlite:///{_db}")
os.environ.setdefault("ADMIN_TOKEN", "")
# Backup, restore and migration files (the /data volume in Docker).
os.environ.setdefault("MARQUEE_DATA_DIR", tempfile.mkdtemp(prefix="marquee-data-"))

# Tests run without a Redis server: swap in fakeredis before any app module binds `from .rds import redis`.
try:
    import fakeredis

    from app import rds

    rds.redis = fakeredis.FakeAsyncRedis(decode_responses=True)
except ImportError:  # pragma: no cover  (CI without dev extras falls back to the real Redis service)
    pass
