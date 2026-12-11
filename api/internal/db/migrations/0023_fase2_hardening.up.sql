-- 0023 Fase 2 final-review hardening. Additive: indexes, nullable columns
-- and one CHECK that every existing row satisfies after the backfill, so the
-- Fase 1.1 image keeps working on this schema (it never writes intake_state,
-- attachments or deleted_attachments).

-- Final review M1: the snapshot's relations (ListProjectRelations) read by
-- project.
CREATE INDEX item_relations_project_idx ON item_relations (project_id);

-- Final review M2: the "Ditolak" list pages on when a request was declined,
-- which nothing else rewrites (updated_at moves with every PATCH and status
-- reassign, so pages skipped or repeated rows). Existing declined requests
-- take their updated_at, the order the list showed until now. Set by
-- SetIntakeDeclined, cleared whenever a request leaves declined.
ALTER TABLE work_items ADD COLUMN intake_declined_at timestamptz;
UPDATE work_items SET intake_declined_at = updated_at WHERE intake_state = 'declined';
ALTER TABLE work_items ADD CONSTRAINT work_items_declined_at_check
    CHECK (intake_state IS DISTINCT FROM 'declined' OR intake_declined_at IS NOT NULL);
CREATE INDEX work_items_declined_idx ON work_items (project_id, intake_declined_at DESC, id DESC)
    WHERE intake_state = 'declined' AND deleted_at IS NULL;

-- Final review I2 / AppSec M1: upload quotas. The per-project total sums the
-- project's attachments; the per-user rolling 24 h budget sums the user's
-- recent uploads, including those deleted since (their blobs stay on disk
-- for the sweep's grace), so deleted_attachments keeps who uploaded how much
-- and when. Rows written before 0023 carry nulls and count for nobody.
CREATE INDEX attachments_project_idx ON attachments (project_id) INCLUDE (size_bytes);
CREATE INDEX attachments_uploader_idx ON attachments (uploader_user_id, created_at) INCLUDE (size_bytes);
ALTER TABLE deleted_attachments
    ADD COLUMN uploader_user_id uuid,
    ADD COLUMN size_bytes bigint,
    ADD COLUMN uploaded_at timestamptz;
CREATE INDEX deleted_attachments_uploader_idx ON deleted_attachments (uploader_user_id, uploaded_at)
    INCLUDE (size_bytes) WHERE uploader_user_id IS NOT NULL;

-- AppSec L2 (+ round 2): the throttle of the requester emails a member can
-- trigger at will ("cancelled", "developer_reply") counts a recipient's
-- recent ones by a key that folds case and a "+tag" in the local part
-- (workflow.MailKey: user+x@d and USER@d are one inbox), and an actor's
-- recent ones; email_outbox.actor_user_id is who triggered the email (null
-- for system and older rows).
ALTER TABLE email_outbox ADD COLUMN actor_user_id uuid;
CREATE INDEX email_outbox_requester_key_idx
    ON email_outbox ((lower(regexp_replace(to_email::text, '\+[^@]*@', '@'))), kind, created_at)
    WHERE kind IN ('cancelled', 'developer_reply');
CREATE INDEX email_outbox_actor_idx ON email_outbox (actor_user_id, created_at)
    WHERE actor_user_id IS NOT NULL AND kind IN ('cancelled', 'developer_reply');
-- A reply "kirim ke pemohon" whose email the throttle skipped stays visible
-- to the team (round 3): the comment DTO carries requester_email_status
-- "skipped". A constant default: no table rewrite, older rows false.
ALTER TABLE comments ADD COLUMN requester_email_skipped boolean NOT NULL DEFAULT false;

-- Final review round 2: the roll-forward sweeps read only what they need.
-- The intake reconcile reads the live intake requests (pending, snoozed,
-- declined: a small set); the module-membership sweep starts from the
-- soft-deleted items.
CREATE INDEX work_items_intake_live_idx ON work_items (project_id)
    WHERE deleted_at IS NULL AND intake_state IN ('pending', 'snoozed', 'declined');
CREATE INDEX work_items_deleted_idx ON work_items (id) WHERE deleted_at IS NOT NULL;
