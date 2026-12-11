-- Restore the boolean from the kinds (the app keeps both in sync, but rows
-- written by a newer api may only have been changed through the kinds).
UPDATE users SET email_notifications = cardinality(email_notify_kinds) > 0;
ALTER TABLE users DROP COLUMN email_notify_kinds;
