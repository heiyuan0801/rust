-- Per-station options keep their own credentials sealed to the upstream URL.
ALTER TABLE upstreams ADD COLUMN options TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(options));
ALTER TABLE upstreams ADD COLUMN transport BLOB;
ALTER TABLE upstreams ADD COLUMN primary_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE upstreams ADD COLUMN model_attempted_at INTEGER;
ALTER TABLE upstreams ADD COLUMN model_sync_error TEXT;
CREATE TABLE credentials(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 upstream_id INTEGER NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
 label TEXT NOT NULL, secret BLOB NOT NULL, key_hint TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1,
 quote TEXT, checked_at INTEGER, attempted_at INTEGER, billing_error TEXT,
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 UNIQUE(upstream_id,label)
);
CREATE TABLE dispatch_log(
 id INTEGER PRIMARY KEY AUTOINCREMENT,request_id TEXT NOT NULL,group_id INTEGER NOT NULL,
 upstream_id INTEGER NOT NULL,credential_id INTEGER NOT NULL,model TEXT NOT NULL,
 actual_model TEXT NOT NULL,strategy TEXT NOT NULL,kind TEXT NOT NULL,reason TEXT NOT NULL,
 multiplier REAL,price_source TEXT NOT NULL,score REAL,created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX dispatch_request ON dispatch_log(request_id,id);
CREATE INDEX dispatch_group ON dispatch_log(group_id,id);
CREATE TABLE gateway_defaults(id INTEGER PRIMARY KEY CHECK(id=1),strategy TEXT NOT NULL);
INSERT INTO gateway_defaults VALUES(1,'priority');
CREATE TABLE workspaces(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL UNIQUE COLLATE NOCASE);
CREATE TABLE workspace_groups(
 workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,PRIMARY KEY(workspace_id,group_id)
);
CREATE TABLE operators(
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
 workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 role TEXT NOT NULL CHECK(role IN('viewer','operator')),enabled INTEGER NOT NULL DEFAULT 1,
 token_hash BLOB NOT NULL UNIQUE, created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
ALTER TABLE probe_schedule RENAME TO prior_schedule;
CREATE TABLE probe_schedule (
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    upstream_id INTEGER NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    PRIMARY KEY(group_id, upstream_id, model)
);
INSERT INTO probe_schedule SELECT group_id,upstream_id,model,started_at FROM prior_schedule;
DROP TABLE prior_schedule;
