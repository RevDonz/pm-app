-- One row per status an item enters (spec §5.3 "Riwayat status"), read by the
-- Fase 2 burndown and analytics. Written by items.Insert (from NULL) and by
-- workflow transition() in the transaction that emits the event.
--
-- from_status_id / to_status_id have no FK on purpose (ruling §5.3): history
-- must outlive a status deleted in Fase 2; the copied name and category keep
-- an orphaned id readable.
CREATE TABLE item_status_history (
    id             uuid PRIMARY KEY,
    project_id     uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    item_id        uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
    from_status_id uuid,
    to_status_id   uuid NOT NULL,
    to_status_name text NOT NULL,
    to_category    text NOT NULL,
    actor_user_id  uuid,
    source         text NOT NULL CHECK (source IN ('create', 'move', 'requester', 'auto_close', 'import')),
    at             timestamptz NOT NULL
);
CREATE INDEX item_status_history_project_at_idx ON item_status_history (project_id, at);
CREATE INDEX item_status_history_item_at_idx ON item_status_history (item_id, at);

-- Backfill from the Fase 1 activity log, soft-deleted items included.
--
-- status_changed activities (written only by workflow/move.go) carry
-- {"from":{id,name,category},"to":{id,name,category}}; one transaction's
-- activities share now(), so order is (created_at, id) with UUIDv7 ids.
-- A move row reuses its activity's id: that keeps the (at, id) order of rows
-- written in one transaction identical to the activity order.
WITH sc AS (
    SELECT a.id, a.item_id, a.actor_user_id, a.actor_label, a.data, a.created_at,
           row_number() OVER (PARTITION BY a.item_id ORDER BY a.created_at, a.id) AS rn
    FROM activities a
    WHERE a.kind = 'status_changed' AND a.item_id IS NOT NULL
),
initial AS (
    -- The first row: from NULL to the "from" of the first status_changed, or
    -- the current status when the item never moved. Its id is a UUIDv7 built
    -- from work_items.created_at (ms) with random bits.
    SELECT encode(set_bit(set_bit(overlay(uuid_send(gen_random_uuid())
               PLACING substring(int8send(floor(extract(epoch FROM w.created_at) * 1000)::bigint) FROM 3)
               FROM 1 FOR 6), 52, 1), 53, 1), 'hex')::uuid AS id,
           w.project_id, w.id AS item_id, NULL::uuid AS from_status_id,
           CASE WHEN f.id IS NULL THEN w.status_id ELSE (f.data -> 'from' ->> 'id')::uuid END AS to_status_id,
           CASE WHEN f.id IS NULL THEN s.name ELSE f.data -> 'from' ->> 'name' END AS to_status_name,
           CASE WHEN f.id IS NULL THEN s.category ELSE f.data -> 'from' ->> 'category' END AS to_category,
           w.created_by AS actor_user_id,
           CASE WHEN EXISTS (SELECT 1 FROM activities i WHERE i.item_id = w.id AND i.kind = 'imported')
                THEN 'import' ELSE 'create' END AS source,
           w.created_at AS at
    FROM work_items w
    JOIN statuses s ON s.id = w.status_id
    LEFT JOIN sc f ON f.item_id = w.id AND f.rn = 1
),
moves AS (
    -- One row per status_changed. Member moves have an actor; the 7-day
    -- auto-close is labelled "Sistem"; any other actor-less move is the
    -- requester's confirm or reject.
    SELECT sc.id, w.project_id, w.id AS item_id,
           (sc.data -> 'from' ->> 'id')::uuid AS from_status_id,
           (sc.data -> 'to' ->> 'id')::uuid AS to_status_id,
           sc.data -> 'to' ->> 'name' AS to_status_name,
           sc.data -> 'to' ->> 'category' AS to_category,
           sc.actor_user_id,
           CASE WHEN sc.actor_user_id IS NOT NULL THEN 'move'
                WHEN sc.actor_label = 'Sistem' THEN 'auto_close'
                ELSE 'requester' END AS source,
           sc.created_at AS at
    FROM sc
    JOIN work_items w ON w.id = sc.item_id
)
INSERT INTO item_status_history
    (id, project_id, item_id, from_status_id, to_status_id, to_status_name, to_category, actor_user_id, source, at)
SELECT id, project_id, item_id, from_status_id, to_status_id, to_status_name, to_category, actor_user_id, source, at
FROM initial
UNION ALL
SELECT id, project_id, item_id, from_status_id, to_status_id, to_status_name, to_category, actor_user_id, source, at
FROM moves;

-- Reconciliation: each item's last row should be its current status. A
-- mismatch is reported, never fatal (api serve migrates before listening).
DO $$
DECLARE
    n bigint;
BEGIN
    SELECT count(*) INTO n
    FROM work_items w
    JOIN LATERAL (
        SELECT h.to_status_id FROM item_status_history h
        WHERE h.item_id = w.id
        ORDER BY h.at DESC, h.id DESC
        LIMIT 1
    ) last ON true
    WHERE last.to_status_id <> w.status_id;
    IF n > 0 THEN
        RAISE NOTICE 'item_status_history: % item(s) whose last status row differs from work_items.status_id', n;
    END IF;
END
$$;
