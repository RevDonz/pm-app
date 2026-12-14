-- Dropping the tables drops their foreign keys, which locks projects and
-- users against every access, users first: the opposite order of a mutation
-- (project row, then the event's foreign key check on users). Taking the
-- locks here in the order a mutation does avoids a deadlock with a live api.
LOCK TABLE projects, users, project_events IN ACCESS EXCLUSIVE MODE;
DROP TABLE IF EXISTS webhook_deliveries;
DROP TABLE IF EXISTS webhooks;
-- The columns take their CHECKs with them.
ALTER TABLE project_events
    DROP COLUMN IF EXISTS actor_via,
    DROP COLUMN IF EXISTS actor_kind;
