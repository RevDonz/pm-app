DROP INDEX IF EXISTS work_items_archived_idx;
ALTER TABLE projects DROP COLUMN IF EXISTS auto_archive_days;
ALTER TABLE work_items DROP COLUMN IF EXISTS unarchived_at, DROP COLUMN IF EXISTS archived_at;
