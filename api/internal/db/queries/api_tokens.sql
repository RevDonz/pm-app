-- name: GetTokenPrincipal :one
-- One query per token request (spec §8 token budget): the owner, the grant and
-- the token's project list. A revoked token, a deactivated owner, or a password
-- changed since the token was made (pw_fingerprint, G72) yields no row. Expiry
-- is checked by the caller so it can answer token_expired.
SELECT u.id AS user_id, u.email, u.name, u.handle, u.role, u.avatar_color, u.theme, u.email_notify_kinds,
       t.id, t.scope, t.all_projects, t.expires_at,
       COALESCE(array_agg(tp.project_id) FILTER (WHERE tp.project_id IS NOT NULL), '{}')::uuid[] AS project_ids
FROM api_tokens t
JOIN users u ON u.id = t.user_id
LEFT JOIN api_token_projects tp ON tp.token_id = t.id
WHERE t.token_hash = $1
  AND u.deactivated_at IS NULL
  AND t.revoked_at IS NULL
  AND t.pw_fingerprint = sha256(convert_to(u.password_hash, 'UTF8'))
GROUP BY u.id, t.id;

-- name: TouchTokenUsage :exec
-- Async last-use bookkeeping (spec §5.8.2). Throttled here too, so a token is
-- written at most once a minute even across processes; the row lives on
-- fillfactor-80 pages and neither column is indexed, so this stays a HOT
-- update.
UPDATE api_tokens
SET last_used_at = now(), last_used_ip = sqlc.narg(ip)::inet
WHERE id = sqlc.arg(id)
  AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute');

-- Management (spec §5.8.5). No query below selects token_hash or
-- pw_fingerprint. Active means revoked_at IS NULL AND expires_at > now().

-- name: LockUserTokens :exec
-- Serialises one user's token creation for the 20-active limit (two-key
-- advisory lock; class is apitokens.lockUserTokens, registered in
-- jobs/prune.go). Released at the end of the transaction.
SELECT pg_advisory_xact_lock(sqlc.arg(class)::int, hashtext(sqlc.arg(user_id)::uuid::text));

-- name: GetUserForTokenCreate :one
SELECT email, password_hash FROM users WHERE id = $1 AND deactivated_at IS NULL;

-- name: CountActiveTokens :one
SELECT count(*) FROM api_tokens WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now();

-- name: VisibleProjectsAmong :many
-- The projects of ids the user may see, by key. Session-only route. Never the
-- system project: a per-project token cannot be given the general pages.
SELECT p.id, p.key, p.name
FROM projects p
JOIN pm_visible_project_ids(sqlc.arg(user_id)) v ON v.project_id = p.id
WHERE p.id = ANY(sqlc.arg(ids)::uuid[]) AND NOT p.is_system
ORDER BY p.key;

-- name: InsertToken :execrows
-- Inserts only while the owner is active and their password_hash is still
-- the one the caller verified (pw_fingerprint is computed from that same
-- hash). FOR SHARE waits for a concurrent password change or deactivation and
-- then re-checks the WHERE (0 rows); taken first, it makes that change wait
-- until this token is committed, so its revocation sees the token.
INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, pw_fingerprint, scope, all_projects,
                        created_at, expires_at, created_ip)
SELECT sqlc.arg(id)::uuid, u.id, sqlc.arg(name)::text, sqlc.arg(token_hash)::bytea, sqlc.arg(token_prefix)::text,
       sqlc.arg(pw_fingerprint)::bytea, sqlc.arg(scope)::text, sqlc.arg(all_projects)::boolean,
       sqlc.arg(created_at)::timestamptz, sqlc.arg(expires_at)::timestamptz, sqlc.narg(created_ip)::inet
FROM users u
WHERE u.id = sqlc.arg(user_id)
  AND u.password_hash = sqlc.arg(verified_password_hash)::text
  AND u.deactivated_at IS NULL
FOR SHARE OF u;

-- name: InsertTokenProjects :exec
INSERT INTO api_token_projects (token_id, project_id)
SELECT sqlc.arg(token_id)::uuid, unnest(sqlc.arg(project_ids)::uuid[]);

-- name: ListUserTokens :many
-- A user's active tokens, and those that ended in the last 30 days (older
-- rows are deleted by DeleteStaleTokens). Newest first.
SELECT id, name, token_prefix, scope, all_projects, created_at, expires_at, last_used_at, revoked_at, revoke_reason,
       (revoked_at IS NULL AND expires_at > now())::boolean AS active
FROM api_tokens
WHERE user_id = $1
  AND (revoked_at IS NULL OR revoked_at >= now() - interval '30 days')
  AND expires_at >= now() - interval '30 days'
ORDER BY created_at DESC, id DESC;

-- name: ListActiveTokens :many
-- Every active token with its owner (admin page, after-restore). Newest first.
SELECT t.id, t.name, t.token_prefix, t.scope, t.all_projects, t.created_at, t.expires_at, t.last_used_at, t.last_used_ip,
       u.id AS user_id, u.name AS user_name, u.email AS user_email
FROM api_tokens t
JOIN users u ON u.id = t.user_id
WHERE t.revoked_at IS NULL AND t.expires_at > now()
ORDER BY t.created_at DESC, t.id DESC;

-- name: ListTokenProjects :many
-- The projects of per-project tokens; visible is whether viewer_id may see
-- the project. Hidden ones sort last whatever their key; the caller replaces
-- them with a constant (apitokens.hiddenProject).
SELECT tp.token_id, p.id, p.key, p.name, (v.project_id IS NOT NULL)::boolean AS visible
FROM api_token_projects tp
JOIN projects p ON p.id = tp.project_id
LEFT JOIN pm_visible_project_ids(sqlc.arg(viewer_id)) v ON v.project_id = p.id
WHERE tp.token_id = ANY(sqlc.arg(token_ids)::uuid[])
ORDER BY (v.project_id IS NULL), p.key;

-- name: RevokeOwnToken :execrows
UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user'
WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now();

-- name: OwnTokenExists :one
SELECT EXISTS (SELECT 1 FROM api_tokens WHERE id = $1 AND user_id = $2);

-- name: RevokeTokenAsAdmin :execrows
UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'admin', revoked_by = sqlc.arg(admin_id)::uuid
WHERE id = sqlc.arg(id) AND revoked_at IS NULL AND expires_at > now();

-- name: TokenExists :one
SELECT EXISTS (SELECT 1 FROM api_tokens WHERE id = $1);

-- name: RevokeUserTokens :execrows
-- Runs with every revocation of a user's sessions (auth.RevokeAllForUser),
-- and for `api admin revoke-tokens --email`.
-- Ended tokens keep their reason and their 30-day retention.
UPDATE api_tokens SET revoked_at = now(), revoke_reason = sqlc.arg(reason)::text
WHERE user_id = sqlc.arg(user_id) AND revoked_at IS NULL AND expires_at > now();

-- name: RevokeAllTokens :execrows
UPDATE api_tokens SET revoked_at = now(), revoke_reason = sqlc.arg(reason)::text
WHERE revoked_at IS NULL AND expires_at > now();

-- name: DeleteStaleTokens :execrows
-- Retention (G67): the row, its IPs and its project rows go 30 days after
-- the token was revoked or expired.
DELETE FROM api_tokens WHERE revoked_at < sqlc.arg(cutoff)::timestamptz OR expires_at < sqlc.arg(cutoff)::timestamptz;
