-- users.email_notifications (legacy boolean, 0001) has not been read or
-- written by the app since Fase 2; 0013's trigger only kept it in step for a
-- rollback to the Fase 1.1 image. Fase 3 drops the trigger, its function and
-- the column, so that rollback is no longer possible (deploy/README.md).
-- The JSON key email_notifications of /api/me and its PATCH alias stay; they
-- are derived from email_notify_kinds in Go.
DROP TRIGGER users_email_notifications_sync ON users;
DROP FUNCTION users_email_notifications_sync();
ALTER TABLE users DROP COLUMN email_notifications;
