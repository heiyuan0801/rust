-- Prices are keyed by the supplier's real model ID, never a downstream alias.
CREATE TABLE procurement_rates (
    upstream_id INTEGER NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
    model TEXT NOT NULL, workload TEXT NOT NULL CHECK(workload IN ('text','image')),
    config TEXT NOT NULL CHECK(json_valid(config)), updated_at INTEGER NOT NULL,
    PRIMARY KEY (upstream_id,model,workload)
);
CREATE TABLE image_policies (
    group_id INTEGER PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
    config TEXT NOT NULL CHECK(json_valid(config)), updated_at INTEGER NOT NULL
);
ALTER TABLE meter_requests ADD COLUMN purchase_price TEXT;
ALTER TABLE meter_requests ADD COLUMN cost_source TEXT;
ALTER TABLE meter_requests ADD COLUMN workload TEXT NOT NULL DEFAULT 'text';
ALTER TABLE meter_requests ADD COLUMN units INTEGER NOT NULL DEFAULT 1;
ALTER TABLE meter_requests ADD COLUMN estimated_cost_nanos INTEGER;
ALTER TABLE dispatch_log ADD COLUMN estimated_cost_nanos INTEGER;
ALTER TABLE dispatch_log ADD COLUMN workload TEXT NOT NULL DEFAULT 'text';
ALTER TABLE dispatch_log ADD COLUMN cost_source TEXT;
CREATE INDEX meter_group_time ON meter_requests(group_id,created_at);
CREATE INDEX attempts_site_time ON attempts(upstream_id,created_at);
CREATE INDEX dispatch_by_kind_time ON dispatch_log(kind,created_at);
