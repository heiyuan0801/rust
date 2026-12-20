-- Operations are opt-in. Stored bearer tokens, OAuth sessions and delivery profiles
-- are authenticated ciphertext, scoped to a site or a delivery channel.
CREATE TABLE ops_accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    upstream_id INTEGER NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
    base_url TEXT NOT NULL,
    label TEXT NOT NULL,
    provider TEXT NOT NULL,
    user_id INTEGER NOT NULL DEFAULT 0,
    verified_user_id INTEGER,
    secret BLOB NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    auto_sync INTEGER NOT NULL DEFAULT 0,
    auto_checkin INTEGER NOT NULL DEFAULT 0,
    auto_notice INTEGER NOT NULL DEFAULT 0,
    credential_id INTEGER REFERENCES credentials(id) ON DELETE SET NULL,
    expires_at INTEGER,
    last_sync INTEGER,
    last_notice INTEGER,
    last_refresh INTEGER,
    balance REAL,
    last_error TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE(upstream_id,label)
);
CREATE TABLE ops_keys (
    account_id INTEGER NOT NULL REFERENCES ops_accounts(id) ON DELETE CASCADE,
    remote_id INTEGER NOT NULL,
    credential_id INTEGER REFERENCES credentials(id) ON DELETE SET NULL,
    fingerprint BLOB,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY(account_id,remote_id)
);
-- Observations are separate from pool ownership. A masked or disabled item can
-- be displayed without granting the scheduler ownership of that credential.
CREATE TABLE ops_inventory (
    account_id INTEGER NOT NULL REFERENCES ops_accounts(id) ON DELETE CASCADE,
    remote_id INTEGER NOT NULL,
    status TEXT NOT NULL,
    expires_at INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(account_id,remote_id)
);
CREATE TABLE ops_checkins (
    account_id INTEGER NOT NULL REFERENCES ops_accounts(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    status TEXT NOT NULL,
    reward REAL,
    unit TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY(account_id,day)
);
CREATE TABLE ops_notices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL REFERENCES ops_accounts(id) ON DELETE CASCADE,
    fingerprint BLOB NOT NULL,
    body BLOB NOT NULL,
    read_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE(account_id,fingerprint)
);
CREATE TABLE ops_sessions (
    state_hash BLOB PRIMARY KEY,
    upstream_id INTEGER NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
    base_url TEXT NOT NULL,
    provider TEXT NOT NULL,
    label TEXT NOT NULL,
    config BLOB NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE TABLE ops_channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    label TEXT NOT NULL UNIQUE,
    settings BLOB NOT NULL,
    auto_upload INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    last_at INTEGER,
    last_status TEXT
);
CREATE TABLE ops_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    site_id INTEGER,
    account_id INTEGER,
    message TEXT NOT NULL,
    dedup TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE ops_deliveries (
    event_id INTEGER NOT NULL REFERENCES ops_events(id) ON DELETE CASCADE,
    channel_id INTEGER NOT NULL REFERENCES ops_channels(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_at INTEGER,
    PRIMARY KEY(event_id,channel_id)
);
CREATE TABLE ops_jobs (
    name TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE INDEX ops_notices_by_time ON ops_notices(created_at);
CREATE INDEX ops_checkins_by_day ON ops_checkins(day);
CREATE INDEX ops_events_by_time ON ops_events(created_at);
CREATE INDEX ops_deliveries_due ON ops_deliveries(status,last_at);
