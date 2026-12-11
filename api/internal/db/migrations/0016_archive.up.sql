-- Item archive (spec §5.3) and the project's auto-archive setting. Additive:
-- nullable columns only, so the Fase 1.1 image keeps working on this schema
-- (it ignores archived_at and shows archived items on the board; the Fase 2
-- reconcile restores any it moved out of Selesai/Dibatalkan).
--   archived_at   set by archive, cleared by unarchive.
--   unarchived_at set by unarchive (Ruling B2): auto-archive counts from
--                 greatest(last status change, unarchived_at).
ALTER TABLE work_items
    ADD COLUMN archived_at timestamptz,
    ADD COLUMN unarchived_at timestamptz;

ALTER TABLE projects
    ADD COLUMN auto_archive_days smallint CHECK (auto_archive_days IN (7, 14, 30, 60, 90));

-- The archive page: archived, not deleted, newest archive first, keyset on
-- (archived_at, id). Partial, so it stays as small as the archive.
CREATE INDEX work_items_archived_idx ON work_items (project_id, archived_at DESC, id DESC)
    WHERE archived_at IS NOT NULL AND deleted_at IS NULL;
