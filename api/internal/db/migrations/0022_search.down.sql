DROP INDEX IF EXISTS work_items_title_trgm_idx;
DROP INDEX IF EXISTS comments_search_idx;
DROP INDEX IF EXISTS work_items_search_idx;

ALTER TABLE comments DROP COLUMN IF EXISTS search_vec;
ALTER TABLE work_items DROP COLUMN IF EXISTS search_vec;

-- Drop pg_trgm only when up created it (its marker comment, ruling F15), and
-- never take other objects with it: if something else came to depend on it,
-- keep the extension rather than fail the down migration.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension e
               WHERE e.extname = 'pg_trgm'
                 AND obj_description(e.oid, 'pg_extension') = 'pm-app: created by migration 0022_search') THEN
        BEGIN
            DROP EXTENSION IF EXISTS pg_trgm;
        EXCEPTION WHEN dependent_objects_still_exist THEN
            RAISE NOTICE 'pg_trgm is still in use; kept';
        END;
    END IF;
END
$$;
