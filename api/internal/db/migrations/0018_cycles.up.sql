-- Cycles (sprints) and the scope history of the burndown (spec §5.7).
-- Additive: two new tables and one nullable column, so the Fase 1.1 image
-- keeps working on this schema (its explicit column lists ignore cycle_id and
-- its inserts leave it NULL).
--   cycles                 one project's sprints. Overlap (409 cycle_overlap)
--                          and the 1-60 day length are checked in Go under the
--                          project lock; the CHECK is only a net. version is
--                          bumped by every PATCH and echoed by cycle.updated.
--                          The state (upcoming/current/ended) is derived in Go
--                          from WIB dates, never stored.
--   work_items.cycle_id    at most one cycle per task. NULL for intake
--                          requests (Go). No ON DELETE: deleting a cycle
--                          detaches its items first, with a scope row each.
--   item_scope_history     one row per change of an item's cycle_id or
--                          estimate_points, per creation in a cycle, and per
--                          soft delete of an item in a cycle (removed=true).
--                          Each row is the FULL state after the change, at =
--                          now() (start of the writing transaction); the
--                          burndown reads the last row before each WIB day
--                          end, like item_status_history for the category.
--                          cycle_id has no FK on purpose (as the status ids
--                          of item_status_history, ruling 1.1): the history
--                          outlives a deleted cycle. No backfill: no item was
--                          in a cycle before this migration.
CREATE TABLE cycles (
    id         uuid PRIMARY KEY,
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    name       text NOT NULL,
    goal       text,
    start_date date NOT NULL,
    end_date   date NOT NULL CHECK (end_date >= start_date),
    created_by uuid NOT NULL REFERENCES users (id),
    version    bigint NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- The snapshot's cycles (ordered by start date) and the overlap check.
CREATE INDEX cycles_project_idx ON cycles (project_id, start_date);

ALTER TABLE work_items ADD COLUMN cycle_id uuid REFERENCES cycles (id);

-- The tasks of a cycle (cycle page, delete, carry-over); most items have none.
CREATE INDEX work_items_cycle_idx ON work_items (cycle_id) WHERE cycle_id IS NOT NULL;

CREATE TABLE item_scope_history (
    id              uuid PRIMARY KEY,
    project_id      uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    item_id         uuid NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
    cycle_id        uuid,
    estimate_points smallint,
    removed         boolean NOT NULL DEFAULT false,
    actor_user_id   uuid,
    source          text NOT NULL CHECK (source IN ('create', 'patch', 'cycle_delete', 'carry_over', 'item_delete', 'intake_accept')),
    at              timestamptz NOT NULL
);

-- Burndown candidates (items that ever had a row in the cycle) and each
-- item's state at a time (last row with at < T, ordered at, id).
CREATE INDEX item_scope_history_cycle_idx ON item_scope_history (cycle_id);
CREATE INDEX item_scope_history_item_at_idx ON item_scope_history (item_id, at);
