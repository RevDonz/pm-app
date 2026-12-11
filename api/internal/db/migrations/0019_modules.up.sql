-- Modules (spec §5.8): groups of tasks per feature, many-to-many with items.
-- Additive: two new tables, nothing existing is altered, so the Fase 1.1 image
-- keeps working on this schema (it ignores them).
--   modules.version        bumped by every PATCH, echoed by module.updated.
--   work_item_modules      membership. Deleting a module removes its rows
--                          without touching item versions (clients drop the id
--                          on module.deleted); a hard-deleted item cannot
--                          occur (items are soft-deleted), cascade is a net.
CREATE TABLE modules (
    id           uuid PRIMARY KEY,
    project_id   uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    name         text NOT NULL,
    description  text,
    lead_user_id uuid REFERENCES users (id),
    start_date   date,
    target_date  date,
    version      bigint NOT NULL DEFAULT 1,
    created_by   uuid NOT NULL REFERENCES users (id),
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);

-- Names are unique per project, ignoring case (409 module_name_taken).
CREATE UNIQUE INDEX modules_project_name_idx ON modules (project_id, lower(name));

CREATE TABLE work_item_modules (
    item_id   uuid NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
    module_id uuid NOT NULL REFERENCES modules (id) ON DELETE CASCADE,
    PRIMARY KEY (item_id, module_id)
);

-- Module progress and the "tasks of a module" list read by module.
CREATE INDEX work_item_modules_module_idx ON work_item_modules (module_id);
