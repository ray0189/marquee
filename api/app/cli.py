"""Owner CLI:  docker compose exec api python -m app.cli create-link "Sami"
                                                      list-links | revoke <id> | reset-admin-password | set-admin-password
                                                      mode | reactivate --i-understand"""

import asyncio
import getpass
import json
import sys
from datetime import datetime, timezone

from sqlalchemy import select

from . import settings_store as store
from .config import cfg
from .db import SessionLocal, init_db
from .models import Link
from .rds import redis
from .security import encrypt, hash_password, hash_token, new_token


async def main(argv: list[str]) -> int:
    await init_db()
    cmd = argv[0] if argv else ""
    async with SessionLocal() as s:
        if cmd == "create-link" and len(argv) > 1:
            token = new_token()
            s.add(Link(label=" ".join(argv[1:]), token_hash=hash_token(token), token_enc=encrypt(token)))
            await s.commit()
            print(f"{cfg.public_watch_url.rstrip('/')}/j/{token}")
        elif cmd == "list-links":
            for l in (await s.execute(select(Link).order_by(Link.id))).scalars():
                print(f"{l.id:>3}  {'REVOKED' if l.revoked_at else 'active ':7}  {l.label}  plays={l.play_count}")
        elif cmd == "revoke" and len(argv) > 1:
            link = await s.get(Link, int(argv[1]))
            if not link:
                print("no such link")
                return 1
            link.revoked_at = datetime.now(timezone.utc)
            await s.commit()
            await redis.delete(f"link:{link.id}")
            from . import audit, devices

            n = await devices.revoke_all(link.id)
            await audit.record("link_revoked", target=f"link:{link.id}", actor="cli")
            print(f"revoked {link.label} (signed out {n} devices)")
        elif cmd == "reset-admin-password":
            await store.remove("admin_password")  # the next visit to admin asks for a new one
            await redis.delete("admin:setup_lock")
            print("Admin password cleared. Open the admin panel to choose a new one.")
        elif cmd == "set-admin-password":
            if cfg.admin_token or (cfg.cf_access_team and cfg.cf_access_aud):
                print("Admin authentication is controlled by environment configuration.")
                return 1
            if not sys.stdin.isatty():
                print("An interactive terminal is required. Run without -T.")
                return 1
            password = getpass.getpass("New admin password: ")
            if not 10 <= len(password) <= 200:
                print("Password must be 10–200 characters.")
                return 1
            if password != getpass.getpass("Confirm password: "):
                print("Passwords do not match. No changes made.")
                return 1
            await store.put("admin_password", hash_password(password))
            print("Admin password updated. Log in with your new password.")
        elif cmd == "mode":
            from . import maintenance

            print(json.dumps(await maintenance.get_mode(fresh=True)))
        elif cmd == "reactivate":
            # Local recovery after a migration handover (or a stuck standby/frozen mode). Deliberately CLI-only.
            from . import audit, maintenance

            m = await maintenance.get_mode(fresh=True)
            if m.get("mode") == "normal":
                print("This server is already active.")
                return 0
            if "--i-understand" not in argv:
                print(f"This server is {m['mode']} ({m.get('reason', '')}). Reactivating it while another server serves the\n"
                      "same users makes two writable copies: changes on one are lost. Stop the other server first\n"
                      "(docker compose stop on it), then run:  python -m app.cli reactivate --i-understand")
                return 1
            await maintenance.set_mode("normal", f"reactivated from the command line (was {m['mode']})", m.get("migration_id", ""), actor="cli")
            await audit.record("server_reactivated", actor="cli", detail=json.dumps(m)[:500])
            print("Reactivated. Viewers can use this server again; background jobs resume within a minute.")
        else:
            print(__doc__)
            return 2
    await redis.aclose()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1:])))
