-- name: InsertRelation :one
INSERT INTO item_relations (id, project_id, from_item_id, to_item_id, kind, created_by)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING id, project_id, kind, from_item_id, to_item_id, created_at;

-- name: InsertImportedRelations :exec
-- InsertRelation for many links of an import in one statement; the
-- arrays run in parallel.
INSERT INTO item_relations (id, project_id, from_item_id, to_item_id, kind, created_by)
SELECT unnest(sqlc.arg(ids)::uuid[]), sqlc.arg(project_id)::uuid, unnest(sqlc.arg(from_item_ids)::uuid[]),
       unnest(sqlc.arg(to_item_ids)::uuid[]), unnest(sqlc.arg(kinds)::text[]), sqlc.arg(created_by)::uuid;

-- name: RelationExists :one
-- Whether the exact directed row exists (from -> to of this kind).
SELECT EXISTS (
    SELECT 1 FROM item_relations WHERE from_item_id = $1 AND to_item_id = $2 AND kind = $3
)::boolean AS found;

-- name: RelatesPairExists :one
-- relates_to is symmetric: one row per unordered pair, whichever way round.
SELECT EXISTS (
    SELECT 1 FROM item_relations
    WHERE kind = 'relates_to'
      AND least(from_item_id, to_item_id) = least(sqlc.arg(a)::uuid, sqlc.arg(b)::uuid)
      AND greatest(from_item_id, to_item_id) = greatest(sqlc.arg(a)::uuid, sqlc.arg(b)::uuid)
)::boolean AS found;

-- name: GetRelationProjectID :one
SELECT project_id FROM item_relations WHERE id = $1;

-- name: DeleteRelation :one
DELETE FROM item_relations WHERE id = $1
RETURNING id, project_id, kind, from_item_id, to_item_id;

-- name: DeleteRelationsForItem :exec
-- Item deleted: its relations go with it, without events (spec §5.2).
DELETE FROM item_relations WHERE from_item_id = $1 OR to_item_id = $1;

-- name: ListProjectRelations :many
-- The snapshot's relations: both items not deleted (archived ones included;
-- item_relations_project_idx). A duplicate_of from a declined intake request
-- is kept on purpose although the request itself is not in the snapshot:
-- spec §5.2 (ruling M4) shows it on the target as "Punya duplikat: BIL-150
-- (ditolak di Intake)", and the client reads relations only from the
-- snapshot (the declined end resolves through one batched by-id lookup).
-- Final review M8.
SELECT r.id, r.project_id, r.kind, r.from_item_id, r.to_item_id, r.created_at
FROM item_relations r
JOIN work_items f ON f.id = r.from_item_id AND f.deleted_at IS NULL
JOIN work_items t ON t.id = r.to_item_id AND t.deleted_at IS NULL
WHERE r.project_id = $1
ORDER BY r.created_at, r.id;

-- name: CountItemRelations :one
-- The relations an item takes part in, either end (the per-item cap). The
-- caller holds the project lock, which every relation insert takes.
SELECT count(*)::int AS n FROM item_relations WHERE from_item_id = $1 OR to_item_id = $1;
