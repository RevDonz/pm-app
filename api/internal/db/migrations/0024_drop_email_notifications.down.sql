-- Puts the legacy boolean back, derived from email_notify_kinds, and
-- re-creates 0013's trigger exactly so a Fase 1.1 image could read it again.
ALTER TABLE users ADD COLUMN email_notifications boolean NOT NULL DEFAULT true;
UPDATE users SET email_notifications = cardinality(email_notify_kinds) > 0;

CREATE FUNCTION users_email_notifications_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    NEW.email_notifications := cardinality(NEW.email_notify_kinds) > 0;
    RETURN NEW;
END;
$$;

CREATE TRIGGER users_email_notifications_sync
    BEFORE INSERT OR UPDATE OF email_notify_kinds ON users
    FOR EACH ROW EXECUTE FUNCTION users_email_notifications_sync();
