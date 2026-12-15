-- 0034 "Bagikan task": a read-only web link for one task. The same shape as
-- 0028 (pages): additive only (nullable columns, no default), so the previous
-- image keeps running on this schema after a rollback: it names its columns in
-- every insert and select, and it has no public route for tasks.
--
-- A task is public while share_token is set; switching it off sets all four
-- back to NULL. The raw token is kept because members copy the link again
-- later; lookups go by its SHA-256.
ALTER TABLE work_items ADD COLUMN share_token text;
ALTER TABLE work_items ADD COLUMN share_token_hash bytea;
ALTER TABLE work_items ADD COLUMN shared_by uuid REFERENCES users (id);
ALTER TABLE work_items ADD COLUMN shared_at timestamptz;
ALTER TABLE work_items ADD CONSTRAINT work_items_share_check CHECK ((share_token IS NULL) = (share_token_hash IS NULL));
CREATE UNIQUE INDEX work_items_share_token_idx ON work_items (share_token_hash) WHERE share_token_hash IS NOT NULL;
