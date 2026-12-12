-- Page notifications cannot satisfy item_id NOT NULL, so they go first; item
-- notifications are untouched.
DELETE FROM notifications WHERE page_id IS NOT NULL;
DROP INDEX IF EXISTS notifications_page_mention_idx;
DROP INDEX IF EXISTS notifications_page_idx;
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_target_check;
ALTER TABLE notifications DROP COLUMN IF EXISTS editor_ids;
ALTER TABLE notifications DROP COLUMN IF EXISTS page_id;
ALTER TABLE notifications ALTER COLUMN item_id SET NOT NULL;
DROP INDEX IF EXISTS page_revisions_created_idx;
DROP INDEX IF EXISTS pages_parent_idx;
DROP TABLE IF EXISTS collab_grants;
DROP TABLE IF EXISTS page_mention_log;
DROP TABLE IF EXISTS page_revisions;
DROP TABLE IF EXISTS pages;
