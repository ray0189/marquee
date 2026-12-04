#!/bin/sh
# Generate the session secret once and keep it in the data volume, so no .env is needed.
if [ -z "$SESSION_SECRET" ] && [ ! -s /data/session_secret ]; then
  head -c 48 /dev/urandom | od -An -tx1 | tr -d ' \n' > /data/session_secret
fi
# Backup & Restore: finish an interrupted restore and apply one the admin staged. This runs before the app
# starts, so data and the signing secret are never replaced under a running API or worker. If other Marquee
# processes are still connected it does nothing and the app starts as before (the admin panel says why).
if [ -e /data/restore/pending.json ] || [ -e /data/restore/journal.json ]; then
  MARQUEE_DB_APPNAME=marquee-restore python -m app.restore boot || echo "restore: not applied (see above); starting normally"
fi
if [ -z "$SESSION_SECRET" ]; then
  export SESSION_SECRET="$(cat /data/session_secret)"
fi
exec "$@"
