DROP TABLE IF EXISTS item_scope_history;
-- Dropping the column drops work_items_cycle_idx and the FK with it.
ALTER TABLE work_items DROP COLUMN IF EXISTS cycle_id;
DROP TABLE IF EXISTS cycles;
