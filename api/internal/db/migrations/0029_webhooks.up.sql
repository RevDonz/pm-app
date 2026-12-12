-- 0029 webhooks (spec §5.9.2) and who acted on an event (§5.0.2, G62).
-- Additive: two new tables and two nullable columns without a default, so the
-- Fase 2 image keeps working on this schema: its event INSERT names its
-- columns and leaves the new ones NULL.
--
-- Statement order matters on a live database: the new foreign keys lock
-- projects and users against writes, the ALTER locks project_events. A
-- mutation takes projects first and project_events second (events.Emit), so
-- the migration does the same and cannot deadlock with one.

-- A webhook belongs to one project. last_seq is the durable cursor: every
-- event up to it was delivered or skipped. secret is sent to nobody but the
-- admin who creates or rotates it; prev_secret still signs until
-- prev_secret_until (G42). event_types NULL = every v1 type. gap_* describe
-- the last range of events that could not be delivered; gap_notified = false
-- means a webhook.gap must go out before the next event.
CREATE TABLE webhooks (
    id                uuid PRIMARY KEY,
    project_id        uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    owner_user_id     uuid NOT NULL REFERENCES users (id),
    url               text NOT NULL CHECK (char_length(url) <= 2048),
    description       text NULL CHECK (char_length(description) <= 200),
    secret            text NOT NULL,
    prev_secret       text NULL,
    prev_secret_until timestamptz NULL,
    event_types       text[] NULL,
    state             text NOT NULL CHECK (state IN ('active','paused','failing','owner_lost')),
    paused_reason     text NULL CHECK (paused_reason IN ('admin','gone','restore','owner_reset')),
    last_seq          bigint NOT NULL,
    attempt           int NOT NULL DEFAULT 0,
    next_attempt_at   timestamptz NULL,
    failing_since     timestamptz NULL,
    last_status       int NULL,
    last_error        text NULL CHECK (char_length(last_error) <= 500),
    last_delivered_at timestamptz NULL,
    last_round_at     timestamptz NULL,
    avg_duration_ms   int NULL,
    gap_from_seq      bigint NULL,
    gap_to_seq        bigint NULL,
    gap_reason        text NULL CHECK (gap_reason IN ('pruned','restore','skipped')),
    gap_at            timestamptz NULL,
    gap_notified      boolean NOT NULL DEFAULT true,
    version           bigint NOT NULL DEFAULT 1,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);
-- The worker rewrites the cursor and the delivery state on every event. Free
-- space per page, and no index on a column it writes, keep those updates HOT;
-- it finds due webhooks by a scan of this small table (at most 10 per project).
ALTER TABLE webhooks SET (fillfactor = 70);
CREATE INDEX webhooks_project_idx ON webhooks (project_id);

-- The delivery log: one row per attempt, the last 100 per webhook (the
-- housekeeping job prunes). seq is NULL for a ping.
CREATE TABLE webhook_deliveries (
    id          uuid PRIMARY KEY,
    webhook_id  uuid NOT NULL REFERENCES webhooks (id) ON DELETE CASCADE,
    delivery_id text NOT NULL,
    seq         bigint NULL,
    event_type  text NOT NULL,
    attempt     int NOT NULL,
    status      int NULL,
    error_kind  text NULL CHECK (error_kind IN ('timeout','connect','blocked_address','redirect','http')),
    error       text NULL CHECK (char_length(error) <= 500),
    duration_ms int NOT NULL,
    at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhook_deliveries_recent_idx ON webhook_deliveries (webhook_id, at DESC);

-- Who acted, for the webhook payload. No backfill: a row without a kind
-- (older than 0029, or written by a Fase 2 image) reads as member when
-- actor_user_id is set, else as system (events.LoadSince).
--
-- The CHECKs stay NOT VALID on purpose: a plain CHECK reads the whole event
-- log under the ALTER's ACCESS EXCLUSIVE lock, and so would a VALIDATE in
-- this file (one transaction). Nothing is left unchecked: every existing row
-- has NULL in a column created by this very statement, and NOT VALID still
-- checks every later INSERT and UPDATE.
ALTER TABLE project_events
    ADD COLUMN actor_kind text NULL,
    ADD COLUMN actor_via  text NULL,
    ADD CONSTRAINT project_events_actor_kind_check CHECK (actor_kind IN ('member','requester','system')) NOT VALID,
    ADD CONSTRAINT project_events_actor_via_check CHECK (actor_via IN ('api')) NOT VALID;
