-- 0028 "Bagikan ke publik": a read-only web link for a page and its sub-pages.
-- Additive only (nullable columns, no default), so the previous image keeps
-- running on this schema after a rollback: it names its columns in every
-- insert and select, and it has no public route.
--
-- A page is public while share_token is set; switching it off or deleting the
-- page sets all four back to NULL. The raw token is kept, unlike session and
-- invite tokens, because members copy the link again later; lookups go by its
-- SHA-256.
ALTER TABLE pages ADD COLUMN share_token text;
ALTER TABLE pages ADD COLUMN share_token_hash bytea;
ALTER TABLE pages ADD COLUMN shared_by uuid REFERENCES users (id);
ALTER TABLE pages ADD COLUMN shared_at timestamptz;
ALTER TABLE pages ADD CONSTRAINT pages_share_check CHECK ((share_token IS NULL) = (share_token_hash IS NULL));
CREATE UNIQUE INDEX pages_share_token_idx ON pages (share_token_hash) WHERE share_token_hash IS NOT NULL;
