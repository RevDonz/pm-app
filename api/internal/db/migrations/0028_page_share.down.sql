-- Every public link stops existing with these columns.
DROP INDEX pages_share_token_idx;
ALTER TABLE pages DROP CONSTRAINT pages_share_check;
ALTER TABLE pages DROP COLUMN shared_at;
ALTER TABLE pages DROP COLUMN shared_by;
ALTER TABLE pages DROP COLUMN share_token_hash;
ALTER TABLE pages DROP COLUMN share_token;
