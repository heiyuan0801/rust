-- Policy counters are independent of the bounded, per-attempt audit queue.
CREATE TABLE meter_keys (
    key_id INTEGER PRIMARY KEY REFERENCES downstream_keys(id) ON DELETE CASCADE,
    policy TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(policy)),
    revision INTEGER NOT NULL DEFAULT 0,
    used_requests INTEGER NOT NULL DEFAULT 0,
    used_nanos INTEGER NOT NULL DEFAULT 0 CHECK(typeof(used_nanos)='integer' AND used_nanos>=0),
    held_nanos INTEGER NOT NULL DEFAULT 0 CHECK(typeof(held_nanos)='integer' AND held_nanos>=0),
    active INTEGER NOT NULL DEFAULT 0 CHECK(active>=0),
    reset_at INTEGER
);
CREATE TABLE meter_prices (
    model TEXT PRIMARY KEY,
    price TEXT NOT NULL CHECK(json_valid(price)),
    updated_at INTEGER NOT NULL
);
-- Retain historical IDs and a price snapshot even when a key or an upstream is deleted.
CREATE TABLE meter_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL UNIQUE,
    key_id INTEGER NOT NULL,
    group_id INTEGER NOT NULL,
    upstream_id INTEGER,
    model TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','completed','failed','cancelled','interrupted')),
    status INTEGER,
    billable INTEGER NOT NULL DEFAULT 1 CHECK(billable IN (0,1)),
    token_reserve INTEGER NOT NULL,
    held_nanos INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    total_tokens INTEGER,
    price TEXT CHECK(price IS NULL OR json_valid(price)),
    sale_multiplier REAL NOT NULL,
    purchase_multiplier REAL,
    cost_nanos INTEGER,
    revenue_nanos INTEGER,
    resolved_at INTEGER,
    resolution TEXT CHECK(resolution IN ('released','recorded'))
);
CREATE INDEX meter_window ON meter_requests(key_id,created_at);
CREATE INDEX meter_time ON meter_requests(created_at);
CREATE INDEX meter_holds ON meter_requests(key_id) WHERE held_nanos>0;
CREATE INDEX meter_unfinished ON meter_requests(id) WHERE state='active';

-- Admission and settlement each change the ledger and counters atomically.
CREATE TRIGGER meter_admit AFTER INSERT ON meter_requests
BEGIN
    INSERT INTO meter_keys(key_id,used_requests,held_nanos,active)
    VALUES (NEW.key_id,1,NEW.held_nanos,1)
    ON CONFLICT(key_id) DO UPDATE SET
        used_requests=used_requests+1, held_nanos=held_nanos+NEW.held_nanos, active=active+1;
END;
CREATE TRIGGER meter_settle AFTER UPDATE OF state ON meter_requests
WHEN OLD.state='active' AND NEW.state!='active'
BEGIN
    UPDATE meter_keys SET active=active-1,
        held_nanos=held_nanos-OLD.held_nanos+NEW.held_nanos,
        used_nanos=used_nanos+coalesce(NEW.revenue_nanos,0)
    WHERE key_id=OLD.key_id;
END;
