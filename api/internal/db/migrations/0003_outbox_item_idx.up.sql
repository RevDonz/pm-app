-- Per-item lookups of requester emails (DTO last_email, resend).
CREATE INDEX email_outbox_item_idx ON email_outbox (item_id, created_at DESC) WHERE item_id IS NOT NULL;
