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
