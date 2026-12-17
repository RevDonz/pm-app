-- 0035 Several requesters per task (up to 10, enforced by the api under the
-- item lock). Additive: nothing is dropped or changed, so the previous image
-- keeps working on this schema.
--
-- work_items.requester_name / requester_email stay and always mirror the
-- FIRST requester (the api writes them with every change of the list), so the
-- previous image reads a sane single-requester task, its confirmation round
-- (confirmations is unchanged: one row per round) and its requester links
-- (requester_links is unchanged: one row per person, matched by email).
CREATE TABLE item_requesters (
    id         uuid PRIMARY KEY,
    item_id    uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    name       text NOT NULL,
    email      citext NOT NULL,
    position   smallint NOT NULL CONSTRAINT item_requesters_position_check CHECK (position >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT item_requesters_item_email_key UNIQUE (item_id, email)
);
CREATE INDEX item_requesters_item_idx ON item_requesters (item_id, position, created_at);

-- Who has confirmed in a round. A confirmation row stays 'pending' until every
-- requester of the task is here (then 'confirmed'), or one rejects (then
-- 'rejected'), or it expires.
CREATE TABLE confirmation_acks (
    confirmation_id uuid NOT NULL REFERENCES confirmations(id) ON DELETE CASCADE,
    email           citext NOT NULL,
    acked_at        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (confirmation_id, email)
);

-- Backfill: the single requester of every task that has an email.
INSERT INTO item_requesters (id, item_id, name, email, position, created_at)
SELECT gen_random_uuid(), w.id,
       COALESCE(NULLIF(btrim(w.requester_name), ''), split_part(lower(w.requester_email::text), '@', 1)),
       lower(w.requester_email::text), 0, w.created_at
FROM work_items w
WHERE w.requester_email IS NOT NULL AND w.requester_email::text <> '';

-- A finished round was answered by that one requester.
INSERT INTO confirmation_acks (confirmation_id, email, acked_at)
SELECT c.id, r.email, COALESCE(c.resolved_at, c.created_at)
FROM confirmations c JOIN item_requesters r ON r.item_id = c.item_id
WHERE c.status = 'confirmed';
