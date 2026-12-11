-- Idempotent quick-add: the client's X-Client-Mutation-Id of the creating
-- POST. A retry from the same creator in the same project finds the row.
-- Nullable and unindexed for old rows, so adding it rewrites nothing.
ALTER TABLE work_items ADD COLUMN create_mutation_id text NULL CHECK (length(create_mutation_id) <= 64);
CREATE UNIQUE INDEX work_items_create_mutation_idx ON work_items (project_id, created_by, create_mutation_id)
    WHERE create_mutation_id IS NOT NULL;

-- Notification paging by (created_at, id): ties on created_at no longer drop rows.
CREATE INDEX notifications_user_cursor_idx ON notifications (user_id, created_at DESC, id DESC);
DROP INDEX notifications_user_idx;
