-- Archive snapshots are local billing history. Never include them in the
-- configuration-only backup or remove/reprice the original ledger.
CREATE TABLE billing_archives (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    source TEXT NOT NULL CHECK(source IN ('manual','scheduled')),
    summary TEXT NOT NULL CHECK(json_valid(summary) AND length(summary)<=4096),
    payload BLOB NOT NULL CHECK(length(payload) BETWEEN 30 AND 4194333)
);

CREATE TABLE billing_archive_policy (
    id INTEGER PRIMARY KEY CHECK(id=1),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
    retention_days INTEGER NOT NULL DEFAULT 30 CHECK(retention_days BETWEEN 1 AND 3650),
    next_run INTEGER NOT NULL DEFAULT 0
);
INSERT INTO billing_archive_policy(id) VALUES (1);

-- The partial index is a queue, not another source of usage totals. Once
-- assigned, each original row keeps its unique archive membership forever.
CREATE TABLE billing_archive_entries (
    meter_id INTEGER PRIMARY KEY,
    finished_at INTEGER NOT NULL,
    archive_id INTEGER REFERENCES billing_archives(id)
);
CREATE INDEX billing_archive_ready ON billing_archive_entries(finished_at,meter_id)
    WHERE archive_id IS NULL;
CREATE INDEX billing_archive_batch ON billing_archive_entries(archive_id)
    WHERE archive_id IS NOT NULL;
INSERT INTO billing_archive_entries(meter_id,finished_at)
    SELECT id,finished_at FROM meter_requests
    WHERE state!='active' AND finished_at IS NOT NULL AND held_nanos=0;

CREATE TRIGGER billing_queue_insert AFTER INSERT ON meter_requests
WHEN NEW.state!='active' AND NEW.finished_at IS NOT NULL AND NEW.held_nanos=0
BEGIN
    INSERT INTO billing_archive_entries(meter_id,finished_at) VALUES (NEW.id,NEW.finished_at);
END;
CREATE TRIGGER billing_queue_update AFTER UPDATE OF state,finished_at,held_nanos ON meter_requests
BEGIN
    DELETE FROM billing_archive_entries WHERE meter_id=NEW.id AND archive_id IS NULL
        AND (NEW.state='active' OR NEW.finished_at IS NULL OR NEW.held_nanos!=0);
    INSERT INTO billing_archive_entries(meter_id,finished_at)
        SELECT NEW.id,NEW.finished_at
        WHERE NEW.state!='active' AND NEW.finished_at IS NOT NULL AND NEW.held_nanos=0
        ON CONFLICT(meter_id) DO UPDATE SET finished_at=excluded.finished_at
        WHERE billing_archive_entries.archive_id IS NULL;
END;

CREATE TRIGGER billing_archive_no_change BEFORE UPDATE ON billing_archives
BEGIN
    SELECT RAISE(ABORT,'billing archive is immutable');
END;
CREATE TRIGGER billing_archive_no_remove BEFORE DELETE ON billing_archives
BEGIN
    SELECT RAISE(ABORT,'billing archive is immutable');
END;
CREATE TRIGGER billing_member_no_change BEFORE UPDATE ON billing_archive_entries
WHEN OLD.archive_id IS NOT NULL
BEGIN
    SELECT RAISE(ABORT,'billing archive membership is immutable');
END;
CREATE TRIGGER billing_member_no_remove BEFORE DELETE ON billing_archive_entries
WHEN OLD.archive_id IS NOT NULL
BEGIN
    SELECT RAISE(ABORT,'billing archive membership is immutable');
END;
