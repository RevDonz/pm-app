-- Pages (spec §5.6). Every metadata read lists its columns explicitly and
-- never selects ydoc_state, content or content_text (dbq/lean_test.go):
-- those can reach megabytes per row and are read only by the single-page
-- content query below. has_content is (ydoc_state IS NOT NULL)::boolean, which reads
-- the null bitmap only.

-- name: ListProjectPages :many
-- The live pages of a project: GET /api/projects/{id}/pages and the snapshot.
-- Top-level pages first, then each parent's children, in sibling order.
SELECT id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content,
       created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at
FROM pages
WHERE project_id = $1 AND deleted_at IS NULL
ORDER BY parent_id NULLS FIRST, sort_key, id;

-- name: GetPageMeta :one
-- One live page by id: GET /api/pages/{id}. No row: missing or deleted.
-- Same columns as ListProjectPages, so pages.toMeta converts every row.
SELECT id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content,
       created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at
FROM pages
WHERE id = $1 AND deleted_at IS NULL;

-- name: GetPageContent :one
-- The normalised ProseMirror JSON of one page (NULL = never edited).
SELECT content FROM pages WHERE id = $1;

-- name: GetLivePageProjectID :one
-- The project of a live page, for the write prologue (project_id never
-- changes, so this plain read cannot go stale before the project lock; a
-- deletion meanwhile is caught by LockPage). No row: missing or deleted, so
-- a deleted page is 404 even in an archived project, like GET.
SELECT project_id FROM pages WHERE id = $1 AND deleted_at IS NULL;

-- name: LockPage :one
-- Locks one live page row after the project lock (lock order: project, then
-- page). No row: missing or deleted.
SELECT id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content,
       created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at
FROM pages
WHERE id = $1 AND deleted_at IS NULL
FOR NO KEY UPDATE;

-- name: CountLiveProjectPages :one
SELECT count(*) FROM pages WHERE project_id = $1 AND deleted_at IS NULL;

-- name: GetLivePageParent :one
-- A live page of the project and its own parent (one-level rule, G16). No
-- row: the page is missing, deleted or in another project.
SELECT id, parent_id FROM pages
WHERE id = sqlc.arg(id) AND project_id = sqlc.arg(project_id) AND deleted_at IS NULL;

-- name: PageHasLiveChildren :one
SELECT EXISTS (
    SELECT 1 FROM pages
    WHERE project_id = sqlc.arg(project_id) AND parent_id = sqlc.arg(parent_id) AND deleted_at IS NULL
);

-- name: GetSiblingSortKey :one
-- The sort_key of a live sibling under parent (NULL parent = top level). No
-- row: id is not such a sibling (422 invalid_position).
SELECT sort_key FROM pages
WHERE id = sqlc.arg(id) AND project_id = sqlc.arg(project_id) AND deleted_at IS NULL
  AND parent_id IS NOT DISTINCT FROM sqlc.narg(parent_id)::uuid;

-- name: LastSiblingSortKey :one
-- The greatest sort_key among the live siblings under parent, except
-- except_id (the page being moved; uuid.Nil excludes nothing). No row: none.
SELECT sort_key FROM pages
WHERE project_id = sqlc.arg(project_id) AND deleted_at IS NULL
  AND parent_id IS NOT DISTINCT FROM sqlc.narg(parent_id)::uuid
  AND id <> sqlc.arg(except_id)::uuid
ORDER BY sort_key DESC, id DESC
LIMIT 1;

-- name: NextSiblingSortKey :one
-- The smallest sibling sort_key above after_key (except except_id).
SELECT sort_key FROM pages
WHERE project_id = sqlc.arg(project_id) AND deleted_at IS NULL
  AND parent_id IS NOT DISTINCT FROM sqlc.narg(parent_id)::uuid
  AND id <> sqlc.arg(except_id)::uuid
  AND sort_key > sqlc.arg(after_key)::text COLLATE "C"
ORDER BY sort_key, id
LIMIT 1;

-- name: PrevSiblingSortKey :one
-- The greatest sibling sort_key below before_key (except except_id).
SELECT sort_key FROM pages
WHERE project_id = sqlc.arg(project_id) AND deleted_at IS NULL
  AND parent_id IS NOT DISTINCT FROM sqlc.narg(parent_id)::uuid
  AND id <> sqlc.arg(except_id)::uuid
  AND sort_key < sqlc.arg(before_key)::text COLLATE "C"
ORDER BY sort_key DESC, id DESC
LIMIT 1;

-- name: InsertPage :one
INSERT INTO pages (id, project_id, parent_id, title, sort_key, created_by, updated_by)
VALUES ($1, $2, $3, $4, $5, $6, $6)
RETURNING id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content,
          created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at;

-- name: UpdatePageMeta :one
-- A metadata change (title, parent, order): version + 1.
UPDATE pages
SET title = $2, parent_id = $3, sort_key = $4, updated_by = $5, updated_at = now(), version = version + 1
WHERE id = $1
RETURNING id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content,
          created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at;
