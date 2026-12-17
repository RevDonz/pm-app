-- The throttle of the awaiting_confirmation email that joins a requester to a
-- round already pending (workflow.allowLateAwaiting) counts an inbox's recent
-- awaiting_confirmation emails by the same key as email_outbox_requester_key_idx
-- (which covers only cancelled and developer_reply) and a member's recent
-- ones. Additive: two partial indexes, no table rewrite, no column change;
-- an older image ignores them.
CREATE INDEX email_outbox_awaiting_key_idx
    ON email_outbox ((lower(regexp_replace(to_email::text, '\+[^@]*@', '@'))), created_at)
    WHERE kind = 'awaiting_confirmation';
CREATE INDEX email_outbox_awaiting_actor_idx ON email_outbox (actor_user_id, created_at)
    WHERE actor_user_id IS NOT NULL AND kind = 'awaiting_confirmation';
