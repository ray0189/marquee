"""A second, independent Marquee for migration tests: its own SQLite file, data dir, secret and fake Redis.

    python tests/peer_server.py <port>          serve the API
    python tests/peer_server.py restore-apply   the offline restore step (what the container entrypoint runs)
Environment (DATABASE_URL, MARQUEE_DATA_DIR, SESSION_SECRET, ADMIN_TOKEN) is set by the test.
"""

import asyncio
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MARQUEE_DB_APPNAME", "marquee-app")

import fakeredis  # noqa: E402

from app import rds  # noqa: E402

rds.redis = fakeredis.FakeAsyncRedis(decode_responses=True)

if __name__ == "__main__":
    if sys.argv[1] == "restore-apply":
        from app import restore

        sys.exit(asyncio.run(restore.apply()))
    import uvicorn

    from app.main import app

    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
