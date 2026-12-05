"""Version identifiers used by backups and migrations.

APP_VERSION follows web/package.json. SCHEMA_VERSION describes the tables a backup carries and must be bumped
whenever a backed-up table gains a column or a new table joins backup_data.TABLES:
  1  links, devices, history, settings (portable backup of PR #2)
  2  + audit_log, devices.prev_session_hash / rotated_at (Phase 1)
A backup restores into this version when its schema_version <= SCHEMA_VERSION (newer columns are nullable and
are left empty); a backup from a newer schema is refused.
"""

APP_VERSION = "0.2.0-alpha.2"
SCHEMA_VERSION = 2
