DROP TABLE IF EXISTS item_relations;
DROP INDEX IF EXISTS work_items_parent_idx;
ALTER TABLE work_items
    DROP CONSTRAINT IF EXISTS work_items_parent_not_self,
    DROP COLUMN IF EXISTS parent_id,
    DROP COLUMN IF EXISTS estimate_points,
    DROP COLUMN IF EXISTS start_date;
