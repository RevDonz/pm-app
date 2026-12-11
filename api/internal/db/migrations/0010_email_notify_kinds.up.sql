-- Per-kind email preferences. users.email_notifications (boolean) is kept for
-- one release for clients that still read the legacy field; the app writes it as
-- cardinality(email_notify_kinds) > 0 and it is dropped in Fase 2. It does not
-- make a rollback to the Fase 1 image safe: that needs a restore (deploy/README.md).
ALTER TABLE users
    ADD COLUMN email_notify_kinds text[] NOT NULL DEFAULT '{assigned,mentioned,requester_replied}'
    CONSTRAINT users_email_notify_kinds_check
    CHECK (email_notify_kinds <@ ARRAY['assigned','mentioned','commented','requester_replied','status_changed']::text[]);

UPDATE users SET email_notify_kinds = '{}' WHERE NOT email_notifications;
