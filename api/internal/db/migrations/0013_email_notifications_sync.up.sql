-- users.email_notifications (legacy boolean) is no longer read or written by
-- the app; it is dropped in Fase 3. A trigger keeps it equal to
-- cardinality(email_notify_kinds) > 0 so rolling the api back to the Fase 1.1
-- image (which still reads it) keeps working.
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

-- Reconcile rows written while nothing enforced it.
UPDATE users SET email_notifications = cardinality(email_notify_kinds) > 0
WHERE email_notifications IS DISTINCT FROM (cardinality(email_notify_kinds) > 0);
