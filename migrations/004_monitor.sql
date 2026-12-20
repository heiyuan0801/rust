-- Local notification state is intentionally excluded from exported configuration.
CREATE TABLE ops_balance_state (
    site_id INTEGER NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    level INTEGER NOT NULL CHECK(level IN (1,2)),
    event_id INTEGER NOT NULL,
    PRIMARY KEY (site_id,subject)
);
CREATE INDEX routing_events_history ON routing_events(created_at,group_id) WHERE kind IN ('probe','manual_probe');
CREATE INDEX attempts_history ON attempts(created_at,group_id);
PRAGMA user_version=4;
ALTER TABLE ops_channels ADD COLUMN balance_only INTEGER NOT NULL DEFAULT 0 CHECK(balance_only IN (0,1));
