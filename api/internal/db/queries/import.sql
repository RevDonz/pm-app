-- name: ListProjectViewerUsers :many
-- The active users who can view the project (pm_can_view_project): the
-- import preview suggests a member for each person of the file among them,
-- by e-mail, then by name. The caller checked the project is visible.
SELECT u.id, u.name, u.email::text AS email
FROM users u
WHERE u.deactivated_at IS NULL AND pm_can_view_project(sqlc.arg(project_id)::uuid, u.id)
ORDER BY u.name, u.id;
