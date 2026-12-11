-- Intake (spec §5.5): requests waiting to be screened live in work_items with
-- intake_state set. Additive: nullable columns only, so the Fase 1.1 image
-- keeps working on this schema (it ignores intake_state and shows intake items
-- on the board, the accepted degradation of spec §5.0.6).
--   intake_state         NULL for ordinary items; pending/snoozed/declined are
--                        off the board; accepted is on the board again.
--   intake_snoozed_until the WIB date a snoozed request comes back (computed
--                        in Go, never with current_date).
ALTER TABLE work_items
    ADD COLUMN intake_state text CHECK (intake_state IN ('pending', 'snoozed', 'declined', 'accepted')),
    ADD COLUMN intake_snoozed_until date;

-- The intake list of a project (snapshot.intake): small, so partial.
CREATE INDEX work_items_intake_idx ON work_items (project_id) WHERE intake_state IN ('pending', 'snoozed');

-- The board (ListProjectItems): its predicate is the ON_BOARD expression of
-- queries/items.sql, ordered like the snapshot.
CREATE INDEX work_items_live_idx ON work_items (project_id, sort_key, id)
    WHERE deleted_at IS NULL AND archived_at IS NULL AND (intake_state IS NULL OR intake_state = 'accepted');
