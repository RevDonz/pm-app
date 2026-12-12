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
SELECT project_id, max(seq)::bigint AS max_seq
FROM project_events
WHERE created_at < $1
GROUP BY project_id;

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
