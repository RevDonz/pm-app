-- name: GetProjectEventSeq :one
SELECT event_seq FROM projects WHERE id = $1;

-- name: CreateProject :one
INSERT INTO projects (id, key, name, emoji, is_private, created_by)
VALUES ($1, $2, $3, $4, $5, sqlc.arg(created_by)::uuid)
RETURNING id, key, name, emoji, is_private, created_at, archived_at, auto_archive_days;

-- name: InsertStatus :exec
INSERT INTO statuses (id, project_id, name, category, position, color)
VALUES ($1, $2, $3, $4, $5, $6);

-- name: AddProjectMember :execrows
INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)
ON CONFLICT DO NOTHING;

-- name: RemoveProjectMember :execrows
DELETE FROM project_members WHERE project_id = $1 AND user_id = $2;

-- name: ListProjectMemberIDs :many
SELECT user_id FROM project_members WHERE project_id = $1 ORDER BY user_id;

-- name: ListActiveProjectMemberIDs :many
SELECT m.user_id FROM project_members m JOIN users u ON u.id = m.user_id
WHERE m.project_id = $1 AND u.deactivated_at IS NULL
ORDER BY m.user_id;

-- name: CanViewProject :one
SELECT pm_can_view_project(sqlc.arg(project_id), sqlc.arg(user_id))::boolean AS can_view;

-- name: FilterProjectViewers :many
-- The subset of user_ids that may view the project (same rule as CanViewProject).
SELECT u.user_id::uuid AS user_id
FROM unnest(sqlc.arg(user_ids)::uuid[]) AS u(user_id)
WHERE pm_can_view_project(sqlc.arg(project_id), u.user_id);

-- name: IsSystemProject :one
-- The hidden project of the general pages (0029); false for a missing one.
SELECT EXISTS (SELECT 1 FROM projects WHERE id = $1 AND is_system);

-- name: GetProject :one
-- The columns of projects.Project; GetProjectRow is the shape every project
-- query below returns (struct conversions in projects.toProject callers).
SELECT id, key, name, emoji, is_private, created_at, archived_at, auto_archive_days FROM projects WHERE id = $1;

-- name: ListViewableProjects :many
-- GET /api/projects: the live projects the principal may read. token_id is
-- access.TokenID(principal): NULL for a session (the token branch folds
-- away), else the token's id (its project boundary applies).
SELECT p.id, p.key, p.name, p.emoji, p.is_private, p.created_at, p.archived_at, p.auto_archive_days
FROM projects p
JOIN pm_principal_project_ids(sqlc.arg(user_id)::uuid, sqlc.narg(token_id)::uuid) v ON v.project_id = p.id
WHERE p.archived_at IS NULL AND NOT p.is_system
ORDER BY p.name, p.id;

-- name: ListArchivedViewableProjects :many
-- GET /api/projects?archived=1: the archived projects the principal may read.
SELECT p.id, p.key, p.name, p.emoji, p.is_private, p.created_at, p.archived_at, p.auto_archive_days
FROM projects p
JOIN pm_principal_project_ids(sqlc.arg(user_id)::uuid, sqlc.narg(token_id)::uuid) v ON v.project_id = p.id
WHERE p.archived_at IS NOT NULL AND NOT p.is_system
ORDER BY p.name, p.id;

-- name: SetProjectArchived :one
-- Archive (archived = true) keeps an existing archived_at; unarchive clears
-- it. The caller holds the project lock (mutation.RequireAdminProject).
UPDATE projects SET archived_at = CASE WHEN sqlc.arg(archived)::boolean THEN COALESCE(archived_at, now()) ELSE NULL END
WHERE id = sqlc.arg(id)
RETURNING id, key, name, emoji, is_private, created_at, archived_at, auto_archive_days;

-- name: UpdateProject :one
-- set_auto_archive_days tells absent (keep) from null (off) for
-- auto_archive_days; the handler validated the value (7/14/30/60/90).
UPDATE projects SET
    name = COALESCE(sqlc.narg(name)::text, name),
    emoji = COALESCE(sqlc.narg(emoji)::text, emoji),
    is_private = COALESCE(sqlc.narg(is_private)::boolean, is_private),
    auto_archive_days = CASE WHEN sqlc.arg(set_auto_archive_days)::boolean
                             THEN sqlc.narg(auto_archive_days)::smallint
                             ELSE auto_archive_days END
WHERE id = sqlc.arg(id)
RETURNING id, key, name, emoji, is_private, created_at, archived_at, auto_archive_days;

-- name: ListStatuses :many
SELECT id, name, category, position, color FROM statuses
WHERE project_id = $1 ORDER BY position, id;

-- name: StatusByCategory :one
SELECT id, project_id, name, category, position, color FROM statuses
WHERE project_id = $1 AND category = $2
ORDER BY position, id LIMIT 1;

-- name: ListLabels :many
SELECT id, project_id, name, color FROM labels WHERE project_id = $1 ORDER BY name, id;

-- name: CreateLabel :one
INSERT INTO labels (id, project_id, name, color) VALUES ($1, $2, $3, $4)
RETURNING id, project_id, name, color;

-- name: GetLabel :one
SELECT id, project_id, name, color FROM labels WHERE id = $1;

-- name: UpdateLabel :one
UPDATE labels SET
    name = COALESCE(sqlc.narg(name)::text, name),
    color = COALESCE(sqlc.narg(color)::text, color)
WHERE id = sqlc.arg(id)
RETURNING id, project_id, name, color;

-- name: DeleteLabel :execrows
DELETE FROM labels WHERE id = $1;

-- name: ListActiveUsersForSnapshot :many
SELECT id, name, handle, avatar_color, role FROM users
WHERE deactivated_at IS NULL ORDER BY name, id;

-- name: ListProjectMemberUsers :many
SELECT u.id, u.name, u.handle, u.avatar_color, u.role
FROM project_members m JOIN users u ON u.id = m.user_id
WHERE m.project_id = $1 AND u.deactivated_at IS NULL
ORDER BY u.name, u.id;

-- name: ActiveUserExists :one
SELECT EXISTS (SELECT 1 FROM users WHERE id = $1 AND deactivated_at IS NULL);

-- name: LockProject :one
-- Serialises mutations of one project; first statement of every mutating tx.
-- archived_at is read under the lock (mutation.RequireWrite: 409
-- project_archived), so an archive and a write never interleave.
SELECT id, archived_at, is_system FROM projects WHERE id = $1 FOR NO KEY UPDATE;
