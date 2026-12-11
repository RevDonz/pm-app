-- name: ActiveUserIDsIn :many
-- The ids of user_ids that are active users (saved-view filter validation).
SELECT id FROM users WHERE id = ANY(sqlc.arg(user_ids)::uuid[]) AND deactivated_at IS NULL;
