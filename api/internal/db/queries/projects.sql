-- name: GetProjectEventSeq :one
SELECT event_seq FROM projects WHERE id = $1;

-- name: CreateProject :one
INSERT INTO projects (id, key, name, emoji, is_private, created_by)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING id, key, name, emoji, is_private, created_at;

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
SELECT EXISTS (
    SELECT 1 FROM projects p
    WHERE p.id = sqlc.arg(project_id)
      AND (NOT p.is_private
           OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = sqlc.arg(user_id)))
);

-- name: FilterProjectViewers :many
-- The subset of user_ids that may view the project (same rule as CanViewProject).
SELECT u.user_id::uuid AS user_id
FROM unnest(sqlc.arg(user_ids)::uuid[]) AS u(user_id)
WHERE EXISTS (
    SELECT 1 FROM projects p
    WHERE p.id = sqlc.arg(project_id)
      AND (NOT p.is_private
           OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = u.user_id))
);

-- name: GetProject :one
SELECT id, key, name, emoji, is_private, created_at FROM projects WHERE id = $1;

-- name: ListViewableProjects :many
SELECT p.id, p.key, p.name, p.emoji, p.is_private, p.created_at
FROM projects p
WHERE p.archived_at IS NULL
  AND (NOT p.is_private
       OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.user_id = $1))
ORDER BY p.name, p.id;

-- name: UpdateProject :one
UPDATE projects SET
    name = COALESCE(sqlc.narg(name)::text, name),
    emoji = COALESCE(sqlc.narg(emoji)::text, emoji),
    is_private = COALESCE(sqlc.narg(is_private)::boolean, is_private)
WHERE id = sqlc.arg(id)
RETURNING id, key, name, emoji, is_private, created_at;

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
SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE;
