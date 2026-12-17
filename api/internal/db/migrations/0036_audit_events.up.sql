-- 0036 Audit log: who did what, kept 12 months. Additive only (a new table and
-- its functions), so the previous api image keeps running on this schema after a
-- rollback: it never reads or writes the table.
--
-- actor_user_id, project_id and target_id have no foreign key on purpose: the log
-- must outlive the user, the project or the page it is about, and a cascade must
-- never reach it. actor_label keeps the name at that time.
--
-- Append-only. The trigger refuses UPDATE, TRUNCATE and every DELETE except one
-- made by audit_prune(), which sets a transaction-local setting the app never
-- sets anywhere else, and which even then deletes only rows older than 12 months.
CREATE TABLE audit_events (
    id            uuid PRIMARY KEY,
    at            timestamptz NOT NULL DEFAULT clock_timestamp(),
    actor_user_id uuid,
    actor_label   text NOT NULL DEFAULT '',
    actor_ip      inet,
    action        text NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+$'),
    target_type   text NOT NULL DEFAULT '',
    target_id     uuid,
    project_id    uuid,
    data          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object' AND pg_column_size(data) <= 4096),
    -- the IP is for sign-in events only
    CONSTRAINT audit_events_ip_scope CHECK (actor_ip IS NULL OR action LIKE 'auth.%')
);
CREATE INDEX audit_events_at_idx ON audit_events (at DESC, id DESC);
CREATE INDEX audit_events_actor_idx ON audit_events (actor_user_id, at DESC) WHERE actor_user_id IS NOT NULL;
CREATE INDEX audit_events_action_idx ON audit_events (action, at DESC);

CREATE FUNCTION audit_events_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE'
       AND current_setting('audit.retention', true) = 'on'
       AND OLD.at < now() - interval '12 months' THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'audit_events is append-only (% refused)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TRIGGER audit_events_no_change BEFORE UPDATE OR DELETE ON audit_events
    FOR EACH ROW EXECUTE FUNCTION audit_events_guard();
CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON audit_events
    FOR EACH STATEMENT EXECUTE FUNCTION audit_events_guard();

-- The retention job's only door: deletes up to batch rows older than 12 months.
CREATE FUNCTION audit_prune(batch int) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE n bigint;
BEGIN
    PERFORM set_config('audit.retention', 'on', true);
    DELETE FROM audit_events WHERE id IN (
        SELECT id FROM audit_events WHERE at < now() - interval '12 months' ORDER BY at LIMIT batch);
    GET DIAGNOSTICS n = ROW_COUNT;
    PERFORM set_config('audit.retention', 'off', true);
    RETURN n;
END $$;

-- The viewer lists task activities across projects, newest first.
CREATE INDEX activities_created_idx ON activities (created_at DESC, id DESC);
