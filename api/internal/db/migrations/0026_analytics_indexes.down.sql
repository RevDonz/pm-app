-- 0026_analytics_indexes down: the up file creates nothing; drop the
-- candidate only if it exists (spec §5.0.2).
DROP INDEX IF EXISTS work_items_project_created_idx;
