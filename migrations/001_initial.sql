-- A downstream key grants exactly one group. Membership is many-to-many.
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS upstreams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  base_url TEXT NOT NULL,
  secret BLOB NOT NULL,
  key_hint TEXT NOT NULL,
  models TEXT NOT NULL CHECK(json_valid(models) AND json_type(models)='array'),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  priority INTEGER NOT NULL DEFAULT 100 CHECK(priority BETWEEN 0 AND 10000),
  last_sync_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS upstream_groups (
  upstream_id INTEGER NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE RESTRICT,
  PRIMARY KEY(upstream_id, group_id)
);
CREATE INDEX IF NOT EXISTS upstream_groups_by_group ON upstream_groups(group_id, upstream_id);
CREATE TABLE IF NOT EXISTS downstream_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE RESTRICT,
  token_hash BLOB NOT NULL UNIQUE,
  key_hint TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS keys_by_group ON downstream_keys(group_id);
-- No foreign keys here. Removing a credential must preserve the audit record.
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  key_id INTEGER NOT NULL,
  group_id INTEGER NOT NULL,
  upstream_id INTEGER NOT NULL,
  model TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  status INTEGER NOT NULL,
  reason TEXT NOT NULL,
  elapsed_ms INTEGER NOT NULL,
  stream INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attempts_by_request ON attempts(request_id);
CREATE INDEX IF NOT EXISTS attempts_by_group ON attempts(group_id, id);
PRAGMA user_version=1;
