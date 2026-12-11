-- name: UserEmailExists :one
SELECT EXISTS (SELECT 1 FROM users WHERE email = $1);

-- name: ExpirePendingInvites :exec
UPDATE invites SET expires_at = now()
WHERE email = $1 AND accepted_at IS NULL AND expires_at > now();

-- name: CreateInvite :exec
INSERT INTO invites (id, email, role, token_hash, invited_by, expires_at)
VALUES ($1, $2, $3, $4, $5, now() + interval '7 days');

-- name: GetPendingInvite :one
SELECT email, role FROM invites
WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > now();

-- name: ConsumeInvite :one
UPDATE invites SET accepted_at = now()
WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > now()
RETURNING email, role;

-- name: GetActiveUserByEmail :one
SELECT id, email FROM users WHERE email = $1 AND deactivated_at IS NULL;

-- name: CountRecentPasswordResets :one
SELECT count(*) FROM password_resets
WHERE user_id = $1 AND created_at > now() - interval '1 hour';

-- name: ExpireUnusedResets :exec
UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL;

-- name: CreatePasswordReset :exec
INSERT INTO password_resets (id, user_id, token_hash, expires_at)
VALUES ($1, $2, $3, now() + interval '1 hour');

-- name: ConsumePasswordReset :one
UPDATE password_resets SET used_at = now()
WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
RETURNING user_id;

-- name: SetUserPassword :execrows
UPDATE users SET password_hash = $2 WHERE id = $1 AND deactivated_at IS NULL;

-- name: ListActiveUsers :many
SELECT id, name, handle, email, role, avatar_color
FROM users WHERE deactivated_at IS NULL
ORDER BY lower(name), id;

-- name: DeactivateUser :execrows
UPDATE users SET deactivated_at = now() WHERE id = $1 AND deactivated_at IS NULL;

-- name: UpdateMyPreferences :one
UPDATE users SET
    name = COALESCE(sqlc.narg('name'), name),
    theme = COALESCE(sqlc.narg('theme'), theme),
    email_notify_kinds = COALESCE(sqlc.narg('email_notify_kinds')::text[], email_notify_kinds),
    -- legacy boolean kept in sync for one release (clients reading email_notifications)
    email_notifications = cardinality(COALESCE(sqlc.narg('email_notify_kinds')::text[], email_notify_kinds)) > 0
WHERE id = sqlc.arg('id')
RETURNING id, email, name, handle, role, avatar_color, theme, email_notifications, email_notify_kinds;

-- name: GetPendingPasswordReset :one
SELECT user_id FROM password_resets
WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now();

-- name: ExpireInvitesBy :exec
UPDATE invites SET expires_at = now()
WHERE invited_by = $1 AND accepted_at IS NULL AND expires_at > now();

-- name: LockPrivateProjectsOfUser :many
-- Locks (project row first, as every mutation does) the private projects the
-- user belongs to, in id order, so concurrent member changes serialise.
SELECT p.id FROM projects p
JOIN project_members m ON m.project_id = p.id AND m.user_id = sqlc.arg(user_id)
WHERE p.is_private
ORDER BY p.id
FOR NO KEY UPDATE OF p;

-- name: PrivateProjectsSolelyHeldBy :many
-- Names of the private projects among @project_ids whose only active member
-- is @user_id.
SELECT p.name FROM projects p
WHERE p.id = ANY(sqlc.arg(project_ids)::uuid[])
  AND NOT EXISTS (
    SELECT 1 FROM project_members m JOIN users u ON u.id = m.user_id
    WHERE m.project_id = p.id AND m.user_id <> sqlc.arg(user_id) AND u.deactivated_at IS NULL
  )
ORDER BY p.name;

-- name: GetUserByEmailAny :one
-- Active or not (admin CLI).
SELECT id, (deactivated_at IS NOT NULL)::bool AS deactivated FROM users WHERE email = $1;

-- name: ReactivateUser :execrows
UPDATE users SET deactivated_at = NULL WHERE id = $1 AND deactivated_at IS NOT NULL;

-- name: LockAdminSet :exec
-- Serialises every change to the set of active admins. The key lives in Go
-- (members.lockAdminSet); callers pass it as the argument.
SELECT pg_advisory_xact_lock(sqlc.arg(key)::bigint);

-- name: GetActiveUserRole :one
SELECT id, name, handle, email, role, avatar_color
FROM users WHERE id = $1 AND deactivated_at IS NULL;

-- name: CountActiveAdminsExcept :one
SELECT count(*) FROM users
WHERE role = 'admin' AND deactivated_at IS NULL AND id <> $1;

-- name: SetUserRole :one
UPDATE users SET role = $2
WHERE id = $1 AND deactivated_at IS NULL
RETURNING id, name, handle, email, role, avatar_color;
