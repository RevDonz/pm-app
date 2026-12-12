-- name: BumpProjectEventSeq :one
-- Takes the project row lock until the transaction ends, so events of one
-- project commit in seq order with no gaps.
UPDATE projects SET event_seq = event_seq + 1 WHERE id = $1 RETURNING event_seq;

-- name: InsertProjectEvent :exec
INSERT INTO project_events (project_id, seq, type, entity_id, version, client_mutation_id, actor_user_id, payload, actor_kind, actor_via)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10);

-- name: LoadProjectEventsSince :many
SELECT project_id, seq, type, entity_id, version, client_mutation_id, actor_user_id, payload, created_at, actor_kind, actor_via
FROM project_events
WHERE project_id = sqlc.arg(project_id) AND seq > sqlc.arg(since)
ORDER BY seq
LIMIT sqlc.arg(max_rows);

-- name: MinRetainedEventSeq :one
SELECT COALESCE(
    (SELECT min(e.seq) FROM project_events e WHERE e.project_id = p.id),
    p.event_seq + 1
)::bigint AS min_seq
FROM projects p
WHERE p.id = $1;

-- name: ListProjectEventSeqs :many
SELECT id, event_seq FROM projects;

-- name: ListEventPruneCutoffs :many
-- Per project with events older than older_than, the highest seq to delete:
-- the highest of those events (cut), as before Fase 3, unless a webhook has
-- not got that far. Then only up to the slowest cursor (held), but at least
-- up to the hard limits: the highest event older than hard_older_than, and
-- all but the last hold_events. Never past cut: the limits bound what a
-- webhook holds back and take nothing away inside the retention.
--
-- It reads project_events through project_events_created_idx, only what is
-- past the retention, and one small scan of webhooks. GREATEST skips NULLs.
SELECT t.project_id,
       (CASE WHEN h.held IS NULL THEN t.cut
             ELSE LEAST(t.cut, GREATEST(h.held, t.hard_cut, p.event_seq - sqlc.arg(hold_events)::bigint))
        END)::bigint AS max_seq
FROM (
    SELECT project_id, max(seq) AS cut, max(seq) FILTER (WHERE created_at < sqlc.arg(hard_older_than)::timestamptz) AS hard_cut
    FROM project_events
    WHERE created_at < sqlc.arg(older_than)::timestamptz
    GROUP BY project_id
) t
JOIN projects p ON p.id = t.project_id
LEFT JOIN (
    SELECT project_id, min(last_seq) AS held FROM webhooks
    WHERE state IN ('active', 'failing', 'owner_lost')
    GROUP BY project_id
) h ON h.project_id = t.project_id;

-- name: PruneProjectEventsUpTo :execrows
-- Deletes up to batch_size of the oldest events of one project with seq <= max_seq.
DELETE FROM project_events d
WHERE d.project_id = sqlc.arg(project_id)::uuid
  AND d.seq IN (
    SELECT s.seq FROM project_events s
    WHERE s.project_id = sqlc.arg(project_id)::uuid AND s.seq <= sqlc.arg(max_seq)::bigint
    ORDER BY s.seq
    LIMIT sqlc.arg(batch_size)::int
  );

-- name: BumpAllEventSeqs :execrows
UPDATE projects SET event_seq = event_seq + sqlc.arg(jump)::bigint;
