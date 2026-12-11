-- Custom statuses (spec §5.1).
--
-- 1. Status names become unique per project, case-insensitively. Existing
--    duplicates are repaired here, never rejected (a migration never fails
--    because of data): within a project, the second and later statuses whose
--    lower(name) repeats (order position, id) are renamed to
--    "<name> <n>" with the smallest n >= 2 that is free case-insensitively in
--    that project at the time of the rename. The first of each group keeps its
--    name. item_status_history keeps its own copy of names, so history reads
--    are unaffected.
DO $$
DECLARE
    r record;
    n int;
BEGIN
    FOR r IN
        SELECT d.id, d.project_id, d.name
        FROM (
            SELECT id, project_id, name, position,
                   row_number() OVER (PARTITION BY project_id, lower(name) ORDER BY position, id) AS rn
            FROM statuses
        ) d
        WHERE d.rn > 1
        ORDER BY d.project_id, d.position, d.id
    LOOP
        n := 2;
        WHILE EXISTS (SELECT 1 FROM statuses
                      WHERE project_id = r.project_id AND lower(name) = lower(r.name || ' ' || n)) LOOP
            n := n + 1;
        END LOOP;
        UPDATE statuses SET name = r.name || ' ' || n WHERE id = r.id;
    END LOOP;
END
$$;

CREATE UNIQUE INDEX statuses_project_name_idx ON statuses (project_id, lower(name));

-- 2. Status delete moves its items through workflow.ReassignStatus, which
--    records history with source 'reassign'.
ALTER TABLE item_status_history DROP CONSTRAINT item_status_history_source_check;
ALTER TABLE item_status_history ADD CONSTRAINT item_status_history_source_check
    CHECK (source IN ('create', 'move', 'requester', 'auto_close', 'import', 'reassign'));
