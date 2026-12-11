DROP INDEX IF EXISTS work_items_live_idx;
DROP INDEX IF EXISTS work_items_intake_idx;
ALTER TABLE work_items DROP COLUMN IF EXISTS intake_snoozed_until, DROP COLUMN IF EXISTS intake_state;
