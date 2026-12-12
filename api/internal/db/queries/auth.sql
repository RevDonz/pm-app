-- name: GetUserByEmail :one
SELECT id, email, name, handle, password_hash, role, avatar_color, theme, email_notify_kinds, deactivated_at
FROM users WHERE email = $1;

-- name: CreateUser :one
INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
VALUES ($1, $2, $3, $4, $5, $6, $7)
RETURNING id;

-- name: HandleExists :one
SELECT EXISTS (SELECT 1 FROM users WHERE handle = $1);

-- name: CreateSession :exec
INSERT INTO sessions (id, user_id, token_hash, expires_at)
VALUES ($1, $2, $3, now() + interval '30 days');

-- name: GetSessionUser :one
SELECT s.id AS session_id, s.last_seen_at,
       u.id AS user_id, u.email, u.name, u.handle, u.role, u.avatar_color, u.theme, u.email_notify_kinds
FROM sessions s
JOIN users u ON u.id = s.user_id
WHERE s.token_hash = $1 AND s.expires_at > now() AND u.deactivated_at IS NULL;

-- name: SlideSession :exec
UPDATE sessions
SET last_seen_at = now(), expires_at = now() + interval '30 days'
WHERE id = $1 AND last_seen_at < now() - interval '1 day';

-- name: DeleteSessionByHash :one
DELETE FROM sessions WHERE token_hash = $1 RETURNING id;

-- name: DeleteSessionsForUser :exec
DELETE FROM sessions WHERE user_id = $1;

-- name: DeleteCollabGrantsForSession :exec
-- After the session row, as a statement of its own: the delete of that row
-- waited for a token being issued (LockLiveSession), and only a later
-- statement sees the grant it wrote. Locked in id order like every writer of
-- several grants, so they cannot deadlock on each other.
DELETE FROM collab_grants WHERE id IN (
    SELECT g.id FROM collab_grants g WHERE g.session_id = $1 ORDER BY g.id FOR UPDATE
);

-- name: DeleteCollabGrantsForUser :exec
-- After the user's session rows; see DeleteCollabGrantsForSession.
DELETE FROM collab_grants WHERE id IN (
    SELECT g.id FROM collab_grants g WHERE g.user_id = $1 ORDER BY g.id FOR UPDATE
);
