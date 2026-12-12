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

-- name: GetPageProjectIDAny :one
-- The project of a page, live or in the trash (restore's prologue). No row:
-- the page never existed or was purged.
SELECT project_id FROM pages WHERE id = $1;

-- name: LockLiveChildPages :many
-- The live sub-pages of a page, locked in id order (delete takes them along).
SELECT id FROM pages
WHERE project_id = sqlc.arg(project_id) AND parent_id = sqlc.arg(parent_id)::uuid AND deleted_at IS NULL
ORDER BY id
FOR NO KEY UPDATE;

-- name: SoftDeletePages :many
-- Moves pages to the trash as one batch: version + 1 (P30). Returns each
-- page's new version for its page.deleted event.
UPDATE pages
SET deleted_at = now(), deleted_by = sqlc.arg(deleted_by)::uuid, delete_batch = sqlc.arg(delete_batch)::uuid, version = version + 1
WHERE id = ANY(sqlc.arg(ids)::uuid[]) AND deleted_at IS NULL
RETURNING id, version;

-- name: DeleteCollabGrantsForPages :exec
DELETE FROM collab_grants WHERE page_id = ANY(sqlc.arg(page_ids)::uuid[]);

-- name: LockPageAny :one
-- Locks one page row, live or in the trash (restore), after the project lock.
SELECT id, parent_id, sort_key, deleted_at, delete_batch FROM pages WHERE id = $1 FOR NO KEY UPDATE;

-- name: LockDeleteBatch :many
-- Every page of a delete batch, still in the trash, locked; parents first.
SELECT id, parent_id, sort_key FROM pages
WHERE project_id = sqlc.arg(project_id) AND delete_batch = sqlc.arg(delete_batch)::uuid AND deleted_at IS NOT NULL
ORDER BY parent_id NULLS FIRST, id
FOR NO KEY UPDATE;

-- name: SiblingKeyTaken :one
-- Whether a live sibling under parent already has key (a restored page's
-- old key may have been given to another page meanwhile).
SELECT EXISTS (
    SELECT 1 FROM pages
    WHERE project_id = sqlc.arg(project_id) AND deleted_at IS NULL
      AND parent_id IS NOT DISTINCT FROM sqlc.narg(parent_id)::uuid
      AND sort_key = sqlc.arg(sort_key)::text COLLATE "C"
);

-- name: RestorePage :one
-- Takes one page out of the trash under parent with key: version + 1.
UPDATE pages
SET deleted_at = NULL, deleted_by = NULL, delete_batch = NULL, parent_id = $2, sort_key = $3, version = version + 1
WHERE id = $1
RETURNING id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content,
          created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at;

-- name: ListProjectTrashPages :many
-- The trash of a project: pages deleted within the last 30 days, newest
-- first. The metadata columns only; ListProjectTrashDeletions carries
-- deleted_at/deleted_by for the same rows (one REPEATABLE READ tx), so every
-- metadata row keeps the one shape pages.toMeta converts.
SELECT id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content,
       created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at
FROM pages
WHERE project_id = $1 AND deleted_at IS NOT NULL AND deleted_at > now() - interval '30 days'
ORDER BY deleted_at DESC, id DESC;

-- name: ListProjectTrashDeletions :many
SELECT id, deleted_at, deleted_by FROM pages
WHERE project_id = $1 AND deleted_at IS NOT NULL AND deleted_at > now() - interval '30 days';

-- name: ListPageRevisions :many
-- The newest revisions of a page (at most 200 are kept), without content.
SELECT id, created_at, editor_ids FROM page_revisions
WHERE page_id = $1
ORDER BY created_at DESC, id DESC
LIMIT 200;

-- name: GetPageRevision :one
SELECT id, page_id, created_at, content FROM page_revisions WHERE id = $1;

-- name: ListUserNames :many
SELECT id, name FROM users WHERE id = ANY(sqlc.arg(ids)::uuid[]);

-- name: PurgeDeletedPages :execrows
-- One batch of the 30-day trash purge, oldest first; revisions, grants,
-- notifications and the mention log cascade, sub-pages in other batches get
-- parent_id NULL. Rows another transaction holds (a restore) are skipped,
-- not waited for, and the outer DELETE re-checks the trash condition, so a
-- page restored meanwhile is never purged.
DELETE FROM pages
WHERE deleted_at IS NOT NULL AND deleted_at < sqlc.arg(cutoff)::timestamptz
  AND id IN (
      SELECT id FROM pages
      WHERE deleted_at IS NOT NULL AND deleted_at < sqlc.arg(cutoff)::timestamptz
      ORDER BY deleted_at
      LIMIT sqlc.arg(batch_size)::int
      FOR UPDATE SKIP LOCKED
  );

-- name: PruneOldPageRevisions :execrows
-- Revisions older than cutoff, except each page's newest.
DELETE FROM page_revisions r
WHERE r.created_at < sqlc.arg(cutoff)::timestamptz
  AND EXISTS (
      SELECT 1 FROM page_revisions n
      WHERE n.page_id = r.page_id AND (n.created_at, n.id) > (r.created_at, r.id)
  );

-- name: PruneExcessPageRevisions :execrows
-- Revisions beyond the newest max_per_page of a page.
DELETE FROM page_revisions
WHERE id IN (
    SELECT x.id FROM (
        SELECT r.id, row_number() OVER (PARTITION BY r.page_id ORDER BY r.created_at DESC, r.id DESC) AS rn
        FROM page_revisions r
        WHERE r.page_id IN (
            SELECT page_id FROM page_revisions GROUP BY page_id HAVING count(*) > sqlc.arg(max_per_page)::int
        )
    ) x
    WHERE x.rn > sqlc.arg(max_per_page)::int
);

-- name: PruneMentionLog :execrows
-- P22: once both notified_at and emailed_at (when set) are older than cutoff.
DELETE FROM page_mention_log
WHERE notified_at < sqlc.arg(cutoff)::timestamptz
  AND (emailed_at IS NULL OR emailed_at < sqlc.arg(cutoff)::timestamptz);

-- name: DeleteExpiredCollabGrants :execrows
DELETE FROM collab_grants WHERE expires_at < now();

-- name: GetLivePageForGrant :one
-- The live page a collab token is asked for, with its project and whether
-- that project is archived. FOR SHARE: a concurrent delete (which deletes
-- the page's grants in its own tx) is waited for, so no grant is ever
-- issued for a page being deleted (G73).
SELECT p.id, p.project_id, (pr.archived_at IS NOT NULL)::boolean AS archived
FROM pages p
JOIN projects pr ON pr.id = p.project_id
WHERE p.id = $1 AND p.deleted_at IS NULL
FOR SHARE OF p;

-- name: UpsertCollabGrant :exec
-- One grant per (page, user, session) (P4): a new token refreshes its mode
-- and expiry.
INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at)
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (page_id, user_id, session_id)
DO UPDATE SET project_id = EXCLUDED.project_id, mode = EXCLUDED.mode, issued_at = now(), expires_at = EXCLUDED.expires_at;

-- name: GetPageForLoad :one
-- What POST /internal/collab/load needs, in P5 order: the page (404),
-- deleted (410), any live grant (403), then its Yjs state.
SELECT p.project_id, (p.deleted_at IS NOT NULL)::boolean AS deleted, p.content_rev, p.ydoc_state,
       EXISTS (SELECT 1 FROM collab_grants g WHERE g.page_id = p.id AND g.expires_at > now())::boolean AS has_grant
FROM pages p
WHERE p.id = $1;

-- name: CheckCollabPairs :many
-- The mode of each (page, user, session) of a check (G76, P4), in input
-- order: none without a live grant for exactly that triple, without a live
-- session of that user, for a deactivated user, a missing or deleted page,
-- or a user who can no longer view the project; read in an archived
-- project; else write.
SELECT x.idx::int AS idx,
       (CASE
           WHEN g.id IS NULL OR g.expires_at <= now() THEN 'none'
           WHEN s.id IS NULL OR s.expires_at <= now() OR s.user_id <> x.user_id THEN 'none'
           WHEN u.id IS NULL OR u.deactivated_at IS NOT NULL THEN 'none'
           WHEN p.id IS NULL OR p.deleted_at IS NOT NULL THEN 'none'
           WHEN NOT pm_can_view_project(p.project_id, x.user_id) THEN 'none'
           WHEN pr.archived_at IS NOT NULL THEN 'read'
           ELSE 'write'
       END)::text AS mode
FROM (
    SELECT a.idx, a.page_id, b.user_id, c.session_id
    FROM unnest(sqlc.arg(page_ids)::uuid[]) WITH ORDINALITY AS a(page_id, idx)
    JOIN unnest(sqlc.arg(user_ids)::uuid[]) WITH ORDINALITY AS b(user_id, idx) ON b.idx = a.idx
    JOIN unnest(sqlc.arg(session_ids)::uuid[]) WITH ORDINALITY AS c(session_id, idx) ON c.idx = a.idx
) x
LEFT JOIN collab_grants g ON g.page_id = x.page_id AND g.user_id = x.user_id AND g.session_id = x.session_id
LEFT JOIN sessions s ON s.id = x.session_id
LEFT JOIN users u ON u.id = x.user_id
LEFT JOIN pages p ON p.id = x.page_id
LEFT JOIN projects pr ON pr.id = p.project_id
ORDER BY x.idx;

-- name: ExtendCollabGrants :exec
-- Live grants of the given triples get the checked mode and a new expiry.
UPDATE collab_grants g
SET mode = x.mode, expires_at = sqlc.arg(expires_at)::timestamptz
FROM (
    SELECT a.page_id, b.user_id, c.session_id, d.mode
    FROM unnest(sqlc.arg(page_ids)::uuid[]) WITH ORDINALITY AS a(page_id, idx)
    JOIN unnest(sqlc.arg(user_ids)::uuid[]) WITH ORDINALITY AS b(user_id, idx) ON b.idx = a.idx
    JOIN unnest(sqlc.arg(session_ids)::uuid[]) WITH ORDINALITY AS c(session_id, idx) ON c.idx = a.idx
    JOIN unnest(sqlc.arg(modes)::text[]) WITH ORDINALITY AS d(mode, idx) ON d.idx = a.idx
) x
WHERE g.page_id = x.page_id AND g.user_id = x.user_id AND g.session_id = x.session_id AND g.expires_at > now();

-- name: DeleteCollabGrantPairs :exec
DELETE FROM collab_grants g
USING (
    SELECT a.page_id, b.user_id, c.session_id
    FROM unnest(sqlc.arg(page_ids)::uuid[]) WITH ORDINALITY AS a(page_id, idx)
    JOIN unnest(sqlc.arg(user_ids)::uuid[]) WITH ORDINALITY AS b(user_id, idx) ON b.idx = a.idx
    JOIN unnest(sqlc.arg(session_ids)::uuid[]) WITH ORDINALITY AS c(session_id, idx) ON c.idx = a.idx
) x
WHERE g.page_id = x.page_id AND g.user_id = x.user_id AND g.session_id = x.session_id;
