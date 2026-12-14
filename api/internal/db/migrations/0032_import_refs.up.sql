-- 0032 Import references (spec §5.0.2, §5.10.1, G51, G65). Additive: two
-- nullable columns without defaults (no table rewrite), two CHECKs every
-- existing row satisfies (both columns NULL) and one partial unique index
-- over imported rows only, so the Fase 2 image keeps working on this schema
-- (it never writes these columns).
--
-- Every imported task stores its source and the source's own key (Jira
-- "ABC-123", Linear "ENG-7", Trello card id). A re-import skips a key that
-- already exists in the project, soft-deleted tasks included: the unique
-- index deliberately has no deleted_at condition (G51), so a deleted import
-- is never recreated. Tasks created in the app, and Trello tasks imported
-- before Fase 3 (G65), keep both columns NULL.
ALTER TABLE work_items
    ADD COLUMN import_source text NULL
        CONSTRAINT work_items_import_source_check CHECK (import_source IN ('jira', 'linear', 'trello')),
    ADD COLUMN import_ref text NULL,
    ADD CONSTRAINT work_items_import_ref_pair_check CHECK ((import_source IS NULL) = (import_ref IS NULL)),
    -- Bounds the index key; the importers normalise first
    -- (items.NormalizeImportRef: trimmed, no control characters, <= 200).
    ADD CONSTRAINT work_items_import_ref_len_check CHECK (import_ref IS NULL OR char_length(import_ref) BETWEEN 1 AND 200);

-- Also serves items.ImportedRefs (project_id, import_source, import_ref = ANY).
CREATE UNIQUE INDEX work_items_import_ref_uq ON work_items (project_id, import_source, import_ref)
    WHERE import_ref IS NOT NULL;
