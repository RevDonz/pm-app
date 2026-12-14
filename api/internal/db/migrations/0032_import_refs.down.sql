DROP INDEX IF EXISTS work_items_import_ref_uq;

-- Dropping the columns drops their CHECK constraints with them.
ALTER TABLE work_items
    DROP COLUMN IF EXISTS import_ref,
    DROP COLUMN IF EXISTS import_source;
