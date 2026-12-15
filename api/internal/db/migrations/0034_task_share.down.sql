-- Every public task link stops existing with these columns.
DROP INDEX work_items_share_token_idx;
ALTER TABLE work_items DROP CONSTRAINT work_items_share_check;
ALTER TABLE work_items DROP COLUMN shared_at;
ALTER TABLE work_items DROP COLUMN shared_by;
ALTER TABLE work_items DROP COLUMN share_token_hash;
ALTER TABLE work_items DROP COLUMN share_token;
