-- Pages (spec §5.6). Every metadata read lists its columns explicitly and
-- never selects ydoc_state, content or content_text (dbq/lean_test.go):
-- those can reach megabytes per row and are read only by the single-page
-- content query below. has_content is (ydoc_state IS NOT NULL)::boolean, which reads
-- the null bitmap only.

-- name: ListProjectPages :many
-- The live pages of a project: GET /api/projects/{id}/pages and the snapshot.
-- Top-level pages first, then each parent's children, in sibling order.
SELECT id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content, (share_token_hash IS NOT NULL)::boolean AS is_public,
       created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at
FROM pages
WHERE project_id = $1 AND deleted_at IS NULL
ORDER BY parent_id NULLS FIRST, sort_key, id;

-- name: GetPageMeta :one
-- One live page by id: GET /api/pages/{id}. No row: missing or deleted.
-- Same columns as ListProjectPages, so pages.toMeta converts every row.
SELECT id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content, (share_token_hash IS NOT NULL)::boolean AS is_public,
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
SELECT id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content, (share_token_hash IS NOT NULL)::boolean AS is_public,
       created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at
FROM pages
WHERE id = $1 AND deleted_at IS NULL
FOR NO KEY UPDATE;

-- name: CountLiveProjectPages :one
SELECT count(*) FROM pages WHERE project_id = $1 AND deleted_at IS NULL;

-- name: GetLivePageParent :one
-- A live page of the project and its own parent (one-level rule, G16), and
-- who may put pages under it (pages.mayPlaceUnder). No row: the page is
-- missing, deleted or in another project.
SELECT id, parent_id, created_by, (share_token_hash IS NOT NULL)::boolean AS is_public FROM pages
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
RETURNING id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content, (share_token_hash IS NOT NULL)::boolean AS is_public,
          created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at;

-- name: UpdatePageMeta :one
-- A metadata change (title, parent, order): version + 1.
UPDATE pages
SET title = $2, parent_id = $3, sort_key = $4, updated_by = $5, updated_at = now(), version = version + 1
WHERE id = $1
RETURNING id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content, (share_token_hash IS NOT NULL)::boolean AS is_public,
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
-- page's new version for its page.deleted event. A public link ends here, for
-- good.
UPDATE pages
SET deleted_at = now(), deleted_by = sqlc.arg(deleted_by)::uuid, delete_batch = sqlc.arg(delete_batch)::uuid, version = version + 1,
    share_token = NULL, share_token_hash = NULL, shared_by = NULL, shared_at = NULL
WHERE id = ANY(sqlc.arg(ids)::uuid[]) AND deleted_at IS NULL
RETURNING id, version;

-- name: DeleteCollabGrantsForPages :exec
-- Locked in id order first, like every writer of several grants (check,
-- housekeeping), so they cannot deadlock on each other.
DELETE FROM collab_grants WHERE id IN (
    SELECT g.id FROM collab_grants g WHERE g.page_id = ANY(sqlc.arg(page_ids)::uuid[]) ORDER BY g.id FOR UPDATE
);

-- name: DeleteCollabGrantsOfRemovedMember :exec
-- The user's grants in a project they can no longer view; none while it is
-- public. After the project lock, in id order.
DELETE FROM collab_grants WHERE id IN (
    SELECT g.id FROM collab_grants g
    WHERE g.project_id = sqlc.arg(project_id) AND g.user_id = sqlc.arg(user_id) AND NOT pm_can_view_project(g.project_id, g.user_id)
    ORDER BY g.id FOR UPDATE
);

-- name: PageInProject :one
-- Whether a presence message may name this page: live, in this project, and
-- visible to this user. One answer for every other case.
SELECT EXISTS (
    SELECT 1 FROM pages p
    WHERE p.id = sqlc.arg(page_id) AND p.project_id = sqlc.arg(project_id) AND p.deleted_at IS NULL
      AND pm_can_view_project(p.project_id, sqlc.arg(user_id))
)::boolean AS ok;

-- name: LockPageAny :one
-- Locks one page row, live or in the trash (restore), after the project lock.
SELECT id, parent_id, sort_key, deleted_at, delete_batch, created_by FROM pages WHERE id = $1 FOR NO KEY UPDATE;

-- name: LockDeleteBatch :many
-- Every page of a delete batch, still in the trash, locked; parents first.
SELECT id, parent_id, sort_key, created_by FROM pages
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
-- Takes one page out of the trash under parent with key: version + 1. Never
-- public again by itself (an older image deletes without ending the link).
UPDATE pages
SET deleted_at = NULL, deleted_by = NULL, delete_batch = NULL, parent_id = $2, sort_key = $3, version = version + 1,
    share_token = NULL, share_token_hash = NULL, shared_by = NULL, shared_at = NULL
WHERE id = $1
RETURNING id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content, (share_token_hash IS NOT NULL)::boolean AS is_public,
          created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at;

-- name: ListProjectTrashPages :many
-- The trash of a project: pages deleted within the last 30 days, newest
-- first. The metadata columns only; ListProjectTrashDeletions carries
-- deleted_at/deleted_by for the same rows (one REPEATABLE READ tx), so every
-- metadata row keeps the one shape pages.toMeta converts.
SELECT id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content, (share_token_hash IS NOT NULL)::boolean AS is_public,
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
-- Rows a save is writing are skipped, not waited for: it writes several in
-- its own order.
DELETE FROM page_mention_log WHERE (page_id, user_id) IN (
    SELECT l.page_id, l.user_id FROM page_mention_log l
    WHERE l.notified_at < sqlc.arg(cutoff)::timestamptz
      AND (l.emailed_at IS NULL OR l.emailed_at < sqlc.arg(cutoff)::timestamptz)
    FOR UPDATE SKIP LOCKED
);

-- name: DeleteExpiredCollabGrants :execrows
-- In id order, skipping rows a check or a token holds (the next run takes
-- them).
DELETE FROM collab_grants WHERE id IN (
    SELECT g.id FROM collab_grants g WHERE g.expires_at < now() ORDER BY g.id FOR UPDATE SKIP LOCKED
);

-- name: LockLiveSession :one
-- The caller's session, live and of an active user, locked against its
-- deletion (logout, deactivation, password reset): issuing a token either
-- commits before that (which then deletes the grant, T9) or sees no row.
SELECT s.id FROM sessions s
JOIN users u ON u.id = s.user_id
WHERE s.id = sqlc.arg(session_id) AND s.user_id = sqlc.arg(user_id) AND s.expires_at > now() AND u.deactivated_at IS NULL
FOR KEY SHARE OF s;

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
-- and expiry. Except a read token (the project was archived) over a live
-- write grant: that grant stays as it is until it expires, so text typed
-- before the archive can still be saved (G24).
INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at)
VALUES ($1, $2, $3, $4, $5, $6, $7)
ON CONFLICT (page_id, user_id, session_id)
DO UPDATE SET project_id = EXCLUDED.project_id, mode = EXCLUDED.mode, issued_at = now(), expires_at = EXCLUDED.expires_at
WHERE NOT (EXCLUDED.mode = 'read' AND collab_grants.mode = 'write' AND collab_grants.expires_at > now());

-- name: GetPageForLoad :one
-- Whether POST /internal/collab/load may answer, in P5 order: the page
-- (404), deleted (410), an authorised live grant (403): one whose session is
-- still live, whose user is active and can still view the project (a grant
-- outlives those by up to a check). The content is read only afterwards
-- (GetPageState).
SELECT p.project_id, (p.deleted_at IS NOT NULL)::boolean AS deleted,
       EXISTS (
           SELECT 1 FROM collab_grants g
           JOIN sessions s ON s.id = g.session_id AND s.user_id = g.user_id
           JOIN users u ON u.id = g.user_id
           WHERE g.page_id = p.id AND g.expires_at > now() AND s.expires_at > now()
             AND u.deactivated_at IS NULL AND pm_can_view_project(p.project_id, g.user_id)
       )::boolean AS has_grant
FROM pages p
WHERE p.id = $1;

-- name: GetPageState :one
-- The Yjs state of a live page with the content_rev it belongs to.
SELECT content_rev, ydoc_state FROM pages WHERE id = $1 AND deleted_at IS NULL;

-- name: LockCollabGrants :many
-- The existing grants of a check's triples, locked in id order before the
-- check evaluates them, so a token re-issued meanwhile waits or is seen.
SELECT g.id, g.page_id, g.user_id, g.session_id, g.mode
FROM collab_grants g
JOIN (
    SELECT a.page_id, b.user_id, c.session_id
    FROM unnest(sqlc.arg(page_ids)::uuid[]) WITH ORDINALITY AS a(page_id, idx)
    JOIN unnest(sqlc.arg(user_ids)::uuid[]) WITH ORDINALITY AS b(user_id, idx) ON b.idx = a.idx
    JOIN unnest(sqlc.arg(session_ids)::uuid[]) WITH ORDINALITY AS c(session_id, idx) ON c.idx = a.idx
) x ON g.page_id = x.page_id AND g.user_id = x.user_id AND g.session_id = x.session_id
ORDER BY g.id
FOR UPDATE OF g;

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
-- Grants (locked by LockCollabGrants) get the checked mode and a new expiry.
UPDATE collab_grants g
SET mode = x.mode, expires_at = sqlc.arg(expires_at)::timestamptz
FROM (
    SELECT a.id, b.mode
    FROM unnest(sqlc.arg(ids)::uuid[]) WITH ORDINALITY AS a(id, idx)
    JOIN unnest(sqlc.arg(modes)::text[]) WITH ORDINALITY AS b(mode, idx) ON b.idx = a.idx
) x
WHERE g.id = x.id;

-- name: DeleteCollabGrantsByID :exec
DELETE FROM collab_grants WHERE id = ANY(sqlc.arg(ids)::uuid[]);

-- name: GetPageForStore :one
-- What a store checks of its page, live or in the trash, without a lock:
-- the cheap refusals and no-ops come before the document is parsed. The same
-- columns as LockPageForStore, which decides. Metadata only: the state
-- (409), the old document (mentions) and the revision copy are read by their
-- own statements when they are needed.
SELECT p.id, p.project_id, pr.key AS project_key, p.title, (p.deleted_at IS NOT NULL)::boolean AS deleted,
       p.content_rev, p.content_sha256, (p.ydoc_state IS NOT NULL)::boolean AS has_content,
       octet_length(p.content_text)::int AS text_bytes, p.created_at, p.editors_since_revision,
       p.last_content_event_at, p.last_hourly_revision_at, p.last_shrink_revision_at
FROM pages p
JOIN projects pr ON pr.id = p.project_id
WHERE p.id = $1;

-- name: LockPageForStore :one
-- GetPageForStore with the page row locked. After a wait for that lock
-- Postgres re-reads the row, so every p column is the committed one.
SELECT p.id, p.project_id, pr.key AS project_key, p.title, (p.deleted_at IS NOT NULL)::boolean AS deleted,
       p.content_rev, p.content_sha256, (p.ydoc_state IS NOT NULL)::boolean AS has_content,
       octet_length(p.content_text)::int AS text_bytes, p.created_at, p.editors_since_revision,
       p.last_content_event_at, p.last_hourly_revision_at, p.last_shrink_revision_at
FROM pages p
JOIN projects pr ON pr.id = p.project_id
WHERE p.id = $1
FOR NO KEY UPDATE OF p;

-- name: ListAuthorisedPageWriters :many
-- The users with an authorised live write grant for a page (G73): the
-- predicate of GetPageForLoad's has_grant (live grant, live session of that
-- user, active user who can still view the project) plus mode = write. A
-- plain read: the store takes no grant lock, so it never delays a check, a
-- logout or a page delete (those lock grants, in id order).
SELECT DISTINCT g.user_id
FROM collab_grants g
JOIN pages p ON p.id = g.page_id
JOIN sessions s ON s.id = g.session_id AND s.user_id = g.user_id
JOIN users u ON u.id = g.user_id
WHERE g.page_id = $1 AND g.mode = 'write' AND g.expires_at > now() AND s.expires_at > now()
  AND u.deactivated_at IS NULL AND pm_can_view_project(p.project_id, g.user_id);

-- name: InsertPageRevision :exec
-- Copies the page's current document, before the save that replaces it, as a
-- revision (G26): dated when that document was saved, attributed to the
-- editors since the previous revision.
INSERT INTO page_revisions (id, page_id, project_id, content, content_text, editor_ids, shrink, created_at)
SELECT sqlc.arg(id), p.id, p.project_id, p.content, p.content_text, p.editors_since_revision, sqlc.arg(shrink), COALESCE(p.content_updated_at, p.updated_at)
FROM pages p
WHERE p.id = sqlc.arg(page_id);

-- name: PruneHourlyRevisions :exec
-- The oldest hourly revisions of a page beyond the newest keep.
DELETE FROM page_revisions WHERE id IN (
    SELECT r.id FROM page_revisions r
    WHERE r.page_id = sqlc.arg(page_id) AND NOT r.shrink
    ORDER BY r.created_at DESC, r.id DESC
    OFFSET sqlc.arg(keep)::int
);

-- name: ThinShrinkRevisions :exec
-- The shrink revisions of a page beyond keep, the most crowded first: those
-- with the smallest gap to the one before them. The newest and the oldest
-- always stay, and so does a copy taken after a quiet stretch: cutting and
-- restoring the text over and over only thins out the copies of that
-- back-and-forth.
DELETE FROM page_revisions WHERE id IN (
    SELECT x.id FROM (
        SELECT r.id, r.created_at,
               r.created_at - lag(r.created_at) OVER (ORDER BY r.created_at, r.id) AS gap,
               lead(r.id) OVER (ORDER BY r.created_at, r.id) IS NULL AS newest
        FROM page_revisions r
        WHERE r.page_id = sqlc.arg(page_id) AND r.shrink
    ) x
    ORDER BY x.newest DESC, x.gap DESC NULLS FIRST, x.created_at, x.id
    OFFSET sqlc.arg(keep)::int
);

-- name: UpdatePageContent :one
-- A content save (G68): only on top of base_rev. content_updated_by keeps
-- its value when the last editor has no write grant (P20). An unchanged
-- document or text (an undo changes only the Yjs state) is assigned from the
-- row itself, so Postgres keeps its TOAST chunks instead of writing new ones.
UPDATE pages
SET ydoc_state = sqlc.arg(ydoc_state)::bytea, content_sha256 = sqlc.arg(content_sha256)::bytea,
    content = CASE WHEN content = sqlc.arg(content)::jsonb THEN content ELSE sqlc.arg(content)::jsonb END,
    content_text = CASE WHEN content_text = sqlc.arg(content_text)::text THEN content_text ELSE sqlc.arg(content_text)::text END,
    content_bytes = octet_length(sqlc.arg(ydoc_state)::bytea),
    content_rev = content_rev + 1, version = version + 1,
    editors_since_revision = sqlc.arg(editors)::uuid[],
    content_updated_by = COALESCE(sqlc.narg(last_editor_id)::uuid, content_updated_by),
    content_updated_at = sqlc.arg(now)::timestamptz,
    last_content_event_at = CASE WHEN sqlc.arg(emits)::boolean THEN sqlc.arg(now)::timestamptz ELSE last_content_event_at END,
    last_hourly_revision_at = CASE WHEN sqlc.arg(hourly)::boolean THEN sqlc.arg(now)::timestamptz ELSE last_hourly_revision_at END,
    last_shrink_revision_at = CASE WHEN sqlc.arg(shrinks)::boolean THEN sqlc.arg(now)::timestamptz ELSE last_shrink_revision_at END
WHERE id = sqlc.arg(id) AND content_rev = sqlc.arg(base_rev)::bigint AND deleted_at IS NULL
RETURNING id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content, (share_token_hash IS NOT NULL)::boolean AS is_public,
          created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at;

-- name: ListPageMentionIDs :many
-- The ids mentioned by a page's document at content_rev (none when the page
-- has moved on). As text: the normaliser writes canonical UUIDs, and a value
-- that is not one must not fail a save.
SELECT DISTINCT (m.id #>> '{}')::text AS id
FROM pages p, jsonb_path_query(p.content, 'strict $.** ? (@.type == "mention").attrs.id', silent => true) AS m(id)
WHERE p.id = sqlc.arg(page_id) AND p.content_rev = sqlc.arg(content_rev)::bigint;

-- name: ListMentionRecipients :many
-- Who of user_ids may be told of a mention on a page: active users who can
-- view the project, with when they were last notified and emailed about this
-- page (page_mention_log). The caller holds the page lock, which serialises
-- the log rows of the page.
SELECT u.id, u.name, l.notified_at, l.emailed_at
FROM users u
LEFT JOIN page_mention_log l ON l.page_id = sqlc.arg(page_id) AND l.user_id = u.id
WHERE u.id = ANY(sqlc.arg(user_ids)::uuid[]) AND u.deactivated_at IS NULL
  AND pm_can_view_project(sqlc.arg(project_id), u.id);

-- name: LockPageMentions :exec
-- Serialises the page mentions of everybody who edited, so the hourly limit
-- holds across pages. One lock per editor, in key order (two saves by the
-- same people cannot wait for each other); the sorted subquery is evaluated
-- first. Taken after the page lock (and the project lock, if any); the holder
-- waits for no page or project.
SELECT pg_advisory_xact_lock(sqlc.arg(class)::int, k.key)
FROM (SELECT DISTINCT hashtext(e.id::text) AS key FROM unnest(sqlc.arg(editor_ids)::uuid[]) AS e(id) ORDER BY key) k;

-- name: FewestRecentPageMentions :one
-- Of the editors, the count of the one with the fewest page mentions since
-- then (notifications_page_mention_idx); a mention counts for everybody who
-- edited in its save.
SELECT min(c.n)::int AS n FROM (
    SELECT count(n.id) AS n
    FROM unnest(sqlc.arg(editor_ids)::uuid[]) AS e(id)
    LEFT JOIN notifications n ON n.kind = 'page_mentioned' AND n.created_at > sqlc.arg(since)::timestamptz AND e.id = ANY(n.editor_ids)
    GROUP BY e.id
) c;

-- name: LogPageMentions :exec
-- notified_at for every notified user; emailed_at only for those also
-- emailed, else it keeps its value.
INSERT INTO page_mention_log (page_id, user_id, notified_at, emailed_at)
SELECT sqlc.arg(page_id), u.id, sqlc.arg(now)::timestamptz,
       CASE WHEN u.id = ANY(sqlc.arg(emailed)::uuid[]) THEN sqlc.arg(now)::timestamptz END
FROM unnest(sqlc.arg(notified)::uuid[]) AS u(id)
ON CONFLICT (page_id, user_id)
DO UPDATE SET notified_at = EXCLUDED.notified_at, emailed_at = COALESCE(EXCLUDED.emailed_at, page_mention_log.emailed_at);

-- name: GetPageShare :one
-- The public link of one live page (NULL = not public), for members.
SELECT project_id, share_token FROM pages WHERE id = $1 AND deleted_at IS NULL;

-- name: LockPageShare :one
-- GetPageShare with the row locked (after the project lock), and the creator:
-- what switching the link checks.
SELECT project_id, created_by, share_token FROM pages WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE;

-- name: SetPageShare :one
-- Switches the public link on (all set) or off (all NULL): version + 1, but
-- updated_at and updated_by stay, the page itself did not change.
UPDATE pages
SET share_token = sqlc.narg(share_token), share_token_hash = sqlc.narg(share_token_hash),
    shared_by = sqlc.narg(shared_by), shared_at = CASE WHEN sqlc.narg(share_token)::text IS NULL THEN NULL ELSE now() END,
    version = version + 1
WHERE id = sqlc.arg(id)
RETURNING id, project_id, parent_id, title, sort_key, version, content_rev, (ydoc_state IS NOT NULL)::boolean AS has_content, (share_token_hash IS NOT NULL)::boolean AS is_public,
          created_by, created_at, updated_by, updated_at, content_updated_by, content_updated_at;

-- name: EndAllPageShares :execrows
-- After a database restore: links switched off since the backup would be
-- alive again, so all of them end.
UPDATE pages SET share_token = NULL, share_token_hash = NULL, shared_by = NULL, shared_at = NULL, version = version + 1
WHERE share_token IS NOT NULL;

-- name: ListShareSubPages :many
-- What a public link on this page takes with it, as members are told before
-- switching it on: the live sub-pages in list order, with who made each.
SELECT p.id, p.title, p.created_by, u.name AS created_by_name
FROM pages p LEFT JOIN users u ON u.id = p.created_by
WHERE p.project_id = sqlc.arg(project_id) AND p.parent_id = sqlc.arg(parent_id)::uuid AND p.deleted_at IS NULL
ORDER BY p.sort_key, p.id;

-- name: GetSharedPage :one
-- What a public link opens. One answer, no row, for an unknown or revoked
-- link, a deleted page, a deleted parent and an archived project.
SELECT p.id, p.project_id, p.title, p.content_rev
FROM pages p
JOIN projects pr ON pr.id = p.project_id
WHERE p.share_token_hash = sqlc.arg(share_token_hash)::bytea AND p.deleted_at IS NULL AND pr.archived_at IS NULL
  AND (p.parent_id IS NULL OR EXISTS (SELECT 1 FROM pages up WHERE up.id = p.parent_id AND up.deleted_at IS NULL));

-- name: ListSharedSubPages :many
-- The live sub-pages that go with a shared page, in list order: id and title.
SELECT id, title FROM pages
WHERE project_id = sqlc.arg(project_id) AND parent_id = sqlc.arg(parent_id)::uuid AND deleted_at IS NULL
ORDER BY sort_key, id;

-- name: GetSharedSubPage :one
-- One live sub-page of a shared page, and of no other.
SELECT title, content_rev FROM pages
WHERE id = sqlc.arg(id) AND project_id = sqlc.arg(project_id) AND parent_id = sqlc.arg(parent_id)::uuid AND deleted_at IS NULL;
