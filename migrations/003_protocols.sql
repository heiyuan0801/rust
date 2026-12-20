-- Resource handles must never be resolved using another downstream key,
-- group, upstream, base URL or credential. No uploaded content is retained.
CREATE TABLE IF NOT EXISTS protocol_resources (
    kind TEXT NOT NULL,
    remote_id TEXT NOT NULL,
    key_id INTEGER NOT NULL REFERENCES downstream_keys(id) ON DELETE CASCADE,
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    upstream_id INTEGER NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
    credential_id INTEGER NOT NULL,
    credential_hash BLOB NOT NULL,
    base_url TEXT NOT NULL,
    model TEXT NOT NULL,
    upstream_model TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (key_id, group_id, kind, remote_id)
);
CREATE INDEX IF NOT EXISTS protocol_resources_by_site ON protocol_resources(upstream_id);
CREATE INDEX IF NOT EXISTS protocol_resources_by_age ON protocol_resources(kind,created_at);
