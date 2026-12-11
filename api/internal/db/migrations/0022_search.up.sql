-- Full-text search (spec §5.10). Additive: two generated columns and three
-- indexes; the Fase 1.1 image never selects them (sqlc expanded its column
-- lists, and no query reads work_items with SELECT *).
--
-- pg_trgm backs ILIKE '%q%' on titles. It is created only when missing, and
-- then marked with a comment, so down drops it only if this migration created
-- it (ruling F15): an extension that was there before (installed by an admin,
-- used by something else) survives down.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        CREATE EXTENSION IF NOT EXISTS pg_trgm;
        COMMENT ON EXTENSION pg_trgm IS 'pm-app: created by migration 0022_search';
    END IF;
END
$$;

-- Titles (and keys, matched on (projects.key, number)) use 'simple' plus
-- trigram: no stemming, so a prefix of what the user typed matches. The
-- description and comments use 'indonesian' (stems "diperbaiki" to "baik"),
-- verified present in postgres:17-alpine. Generated columns rewrite the table
-- once (seconds for ~10k rows) and stay correct without triggers. Their
-- input is bounded by richtext.MaxDocBytes (256 KiB of text yields < 1 MiB of
-- tsvector, the type's limit), so no existing row can make this fail.
ALTER TABLE work_items
    ADD COLUMN search_vec tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('indonesian', description_text), 'C')
    ) STORED;

ALTER TABLE comments
    ADD COLUMN search_vec tsvector GENERATED ALWAYS AS (to_tsvector('indonesian', body_text)) STORED;

CREATE INDEX work_items_search_idx ON work_items USING gin (search_vec);
CREATE INDEX comments_search_idx ON comments USING gin (search_vec);
CREATE INDEX work_items_title_trgm_idx ON work_items USING gin (title gin_trgm_ops);
