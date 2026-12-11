-- Names renamed by the up migration stay renamed (they are valid names).
UPDATE item_status_history SET source = 'move' WHERE source = 'reassign';
ALTER TABLE item_status_history DROP CONSTRAINT item_status_history_source_check;
ALTER TABLE item_status_history ADD CONSTRAINT item_status_history_source_check
    CHECK (source IN ('create', 'move', 'requester', 'auto_close', 'import'));
DROP INDEX IF EXISTS statuses_project_name_idx;
