CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);
DROP INDEX notifications_user_cursor_idx;
DROP INDEX work_items_create_mutation_idx;
ALTER TABLE work_items DROP COLUMN create_mutation_id;
