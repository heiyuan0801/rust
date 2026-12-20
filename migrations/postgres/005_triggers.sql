-- The same admission, settlement and immutable archive rules as the SQLite
-- backend. All actions happen within the transaction changing the request.
CREATE FUNCTION meter_admission() RETURNS trigger AS $$
BEGIN
    IF NEW.state='active' THEN
        INSERT INTO meter_keys(key_id,used_requests,held_nanos,active)
        VALUES(NEW.key_id,1,NEW.held_nanos,1)
        ON CONFLICT(key_id) DO UPDATE SET used_requests=meter_keys.used_requests+1,
            held_nanos=meter_keys.held_nanos+NEW.held_nanos, active=meter_keys.active+1;
    END IF;
    RETURN NEW;
END; $$ LANGUAGE plpgsql;

CREATE FUNCTION meter_settlement() RETURNS trigger AS $$
BEGIN
    UPDATE meter_keys SET active=active-1,held_nanos=held_nanos-OLD.held_nanos+NEW.held_nanos,
        used_nanos=used_nanos+coalesce(NEW.revenue_nanos,0) WHERE key_id=OLD.key_id;
    RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TRIGGER meter_admit AFTER INSERT ON meter_requests FOR EACH ROW EXECUTE FUNCTION meter_admission();
CREATE TRIGGER meter_settle AFTER UPDATE OF state ON meter_requests FOR EACH ROW
    WHEN (OLD.state='active' AND NEW.state!='active') EXECUTE FUNCTION meter_settlement();

CREATE FUNCTION archive_queue() RETURNS trigger AS $$
BEGIN
    IF NEW.state!='active' AND NEW.finished_at IS NOT NULL AND NEW.held_nanos=0 THEN
        INSERT INTO billing_archive_entries(meter_id,finished_at) VALUES(NEW.id, NEW.finished_at)
        ON CONFLICT(meter_id) DO UPDATE SET finished_at=excluded.finished_at
          WHERE billing_archive_entries.archive_id IS NULL;
    ELSE
        DELETE FROM billing_archive_entries WHERE meter_id=NEW.id AND archive_id IS NULL;
    END IF;
    RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TRIGGER archive_eligible AFTER INSERT OR UPDATE OF state,finished_at,held_nanos ON meter_requests
    FOR EACH ROW EXECUTE FUNCTION archive_queue();
CREATE FUNCTION protect_archive() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'billing archive is immutable';
END; $$ LANGUAGE plpgsql;
CREATE TRIGGER protect_archive BEFORE UPDATE OR DELETE ON billing_archives
    FOR EACH ROW EXECUTE FUNCTION protect_archive();
CREATE TRIGGER protect_members BEFORE UPDATE OR DELETE ON billing_archive_entries
    FOR EACH ROW WHEN (OLD.archive_id IS NOT NULL) EXECUTE FUNCTION protect_archive();

CREATE TABLE route_epoch(id BIGINT PRIMARY KEY CHECK(id=1),generation BIGINT NOT NULL);
INSERT INTO route_epoch(id,generation) VALUES(1,0);
CREATE FUNCTION invalidate_route() RETURNS trigger AS $$
BEGIN
    UPDATE route_epoch SET generation=generation+1 WHERE id=1;
    RETURN NULL;
END; $$ LANGUAGE plpgsql;
CREATE TRIGGER invalidate_upstreams AFTER INSERT OR UPDATE OR DELETE ON upstreams FOR EACH STATEMENT EXECUTE FUNCTION invalidate_route();
CREATE TRIGGER invalidate_groups AFTER INSERT OR UPDATE OR DELETE ON groups FOR EACH STATEMENT EXECUTE FUNCTION invalidate_route();
CREATE TRIGGER invalidate_upstream_groups AFTER INSERT OR UPDATE OR DELETE ON upstream_groups FOR EACH STATEMENT EXECUTE FUNCTION invalidate_route();
CREATE TRIGGER invalidate_credentials AFTER INSERT OR UPDATE OR DELETE ON credentials FOR EACH STATEMENT EXECUTE FUNCTION invalidate_route();
CREATE TRIGGER invalidate_gateway_defaults AFTER INSERT OR UPDATE OR DELETE ON gateway_defaults FOR EACH STATEMENT EXECUTE FUNCTION invalidate_route();
CREATE TRIGGER invalidate_procurement_rates AFTER INSERT OR UPDATE OR DELETE ON procurement_rates FOR EACH STATEMENT EXECUTE FUNCTION invalidate_route();
CREATE TRIGGER invalidate_image_policies AFTER INSERT OR UPDATE OR DELETE ON image_policies FOR EACH STATEMENT EXECUTE FUNCTION invalidate_route();
CREATE TRIGGER invalidate_meter_prices AFTER INSERT OR UPDATE OR DELETE ON meter_prices FOR EACH STATEMENT EXECUTE FUNCTION invalidate_route();
