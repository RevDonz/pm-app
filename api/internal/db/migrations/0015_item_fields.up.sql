-- New item fields, one-level sub-tasks and item relations (spec §5.0.2, §5.2).
-- Additive: nullable columns and a new table, so the Fase 1.1 image keeps
-- working on this schema (it never selects these columns and its UPDATEs
-- leave them alone).
--   start_date      WIB calendar date; start_date <= due_date relates an old
--                   and a new column, so it is checked in Go only.
--   estimate_points story points 0-100.
--   parent_id       one level deep, same project, parent not archived or in
--                   intake: all checked in Go under the project lock. A
--                   deleted parent's children are detached (parent_id NULL)
--                   in the delete's transaction. Items are soft-deleted, so
--                   the default NO ACTION only matters for a project delete,
--                   whose cascade removes parent and child in one statement.
ALTER TABLE work_items
    ADD COLUMN start_date date,
    ADD COLUMN estimate_points smallint CHECK (estimate_points BETWEEN 0 AND 100),
    ADD COLUMN parent_id uuid REFERENCES work_items (id),
    ADD CONSTRAINT work_items_parent_not_self CHECK (parent_id <> id);

-- The children of a parent (sub-task list, has-sub-tasks check, detach on
-- delete, the archive gate). Partial: most items have no parent.
CREATE INDEX work_items_parent_idx ON work_items (parent_id) WHERE parent_id IS NOT NULL;

-- Relations between items (Task 10 adds the API). blocked_by is stored as
-- blocks reversed; relates_to is symmetric, so one row per unordered pair.
CREATE TABLE item_relations (
    id           uuid PRIMARY KEY,
    project_id   uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    from_item_id uuid NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
    to_item_id   uuid NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
    kind         text NOT NULL CHECK (kind IN ('blocks', 'duplicate_of', 'relates_to')),
    created_by   uuid NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    CHECK (from_item_id <> to_item_id),
    UNIQUE (from_item_id, to_item_id, kind)
);

CREATE UNIQUE INDEX item_relations_relates_idx
    ON item_relations (least(from_item_id, to_item_id), greatest(from_item_id, to_item_id))
    WHERE kind = 'relates_to';
CREATE INDEX item_relations_to_idx ON item_relations (to_item_id);
