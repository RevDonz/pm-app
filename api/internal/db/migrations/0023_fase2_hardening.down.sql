DROP INDEX IF EXISTS work_items_deleted_idx;
DROP INDEX IF EXISTS work_items_intake_live_idx;
ALTER TABLE comments DROP COLUMN IF EXISTS requester_email_skipped;
DROP INDEX IF EXISTS email_outbox_actor_idx;
DROP INDEX IF EXISTS email_outbox_requester_key_idx;
ALTER TABLE email_outbox DROP COLUMN IF EXISTS actor_user_id;
DROP INDEX IF EXISTS deleted_attachments_uploader_idx;
ALTER TABLE deleted_attachments
    DROP COLUMN IF EXISTS uploaded_at,
    DROP COLUMN IF EXISTS size_bytes,
    DROP COLUMN IF EXISTS uploader_user_id;
DROP INDEX IF EXISTS attachments_uploader_idx;
DROP INDEX IF EXISTS attachments_project_idx;
DROP INDEX IF EXISTS work_items_declined_idx;
ALTER TABLE work_items DROP CONSTRAINT IF EXISTS work_items_declined_at_check;
ALTER TABLE work_items DROP COLUMN IF EXISTS intake_declined_at;
DROP INDEX IF EXISTS item_relations_project_idx;
