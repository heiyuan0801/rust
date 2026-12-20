-- Existing endpoints stay opt-in. Never send a credential to a new API on migration.
ALTER TABLE groups ADD COLUMN policy TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(policy));
ALTER TABLE groups ADD COLUMN policy_revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE upstreams ADD COLUMN billing_provider TEXT NOT NULL DEFAULT 'none' CHECK (billing_provider IN ('none','sub2api','newapi'));
ALTER TABLE upstreams ADD COLUMN reserve REAL NOT NULL DEFAULT 0 CHECK (reserve>=0);
ALTER TABLE upstreams ADD COLUMN manual_multiplier REAL NOT NULL DEFAULT 0 CHECK (manual_multiplier>=0);
ALTER TABLE upstreams ADD COLUMN probe_model TEXT NOT NULL DEFAULT '';
ALTER TABLE upstreams ADD COLUMN probe_endpoint TEXT NOT NULL DEFAULT 'chat' CHECK (probe_endpoint IN ('chat','responses'));
ALTER TABLE upstreams ADD COLUMN quote TEXT CHECK(quote IS NULL OR json_valid(quote));
ALTER TABLE upstreams ADD COLUMN checked_at INTEGER;
ALTER TABLE upstreams ADD COLUMN attempted_at INTEGER;
ALTER TABLE upstreams ADD COLUMN billing_error TEXT;
ALTER TABLE upstreams ADD COLUMN quote_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE attempts ADD COLUMN strategy TEXT NOT NULL DEFAULT 'priority';
ALTER TABLE attempts ADD COLUMN multiplier REAL;
ALTER TABLE attempts ADD COLUMN price_source TEXT NOT NULL DEFAULT 'unknown';
CREATE TABLE routing_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    group_id INTEGER NOT NULL,
    upstream_id INTEGER NOT NULL,
    model TEXT NOT NULL,
    kind TEXT NOT NULL,
    reason TEXT NOT NULL,
    latency_ms INTEGER NOT NULL
);
CREATE INDEX events_by_group ON routing_events(group_id,id);
-- Do not repeat a billed check on a quick process restart.
CREATE TABLE probe_schedule (
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    upstream_id INTEGER NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    PRIMARY KEY(group_id, upstream_id)
);
PRAGMA user_version=2;
