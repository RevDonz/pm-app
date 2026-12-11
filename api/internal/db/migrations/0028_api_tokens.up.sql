-- 0028 personal API tokens and the principal visibility function (spec §5.8.1,
-- §5.8.4). Additive: two new tables and one new function, nothing existing
-- changes, so the Fase 2 image keeps working on this schema (it never reads
-- them; a password it resets no longer matches pw_fingerprint, which revokes
-- the user's tokens in effect, G72).
--
-- api_tokens: only token_hash (SHA-256 of the whole token string, token.Hash)
-- is stored; the raw value is shown once. token_prefix ("pm_" + 6 characters)
-- lets the UI name a token. pw_fingerprint = sha256(users.password_hash) when
-- the token was created: a token works only while it still matches. The
-- effective role of a token is always member (G80); scope 'write' includes
-- read. all_projects = false needs >= 1 api_token_projects row at creation
-- (checked in Go); a per-project token whose rows are all gone reads nothing.
CREATE TABLE api_tokens (
    id             uuid PRIMARY KEY,
    user_id        uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name           text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
    token_hash     bytea NOT NULL UNIQUE,
    token_prefix   text NOT NULL,
    pw_fingerprint bytea NOT NULL,
    scope          text NOT NULL CHECK (scope IN ('read','write')),
    all_projects   boolean NOT NULL,
    expires_at     timestamptz NOT NULL,
    last_used_at   timestamptz NULL,
    last_used_ip   inet NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    created_ip     inet NULL,
    revoked_at     timestamptz NULL,
    revoked_by     uuid NULL REFERENCES users (id) ON DELETE SET NULL,
    revoke_reason  text NULL CHECK (revoke_reason IN ('user','admin','password','deactivated','restore'))
);
-- A user's live tokens (the 20-active limit, the settings list, revoke-all).
CREATE INDEX api_tokens_user_active_idx ON api_tokens (user_id) WHERE revoked_at IS NULL;

CREATE TABLE api_token_projects (
    token_id   uuid NOT NULL REFERENCES api_tokens (id) ON DELETE CASCADE,
    project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    PRIMARY KEY (token_id, project_id)
);
-- Cascading deletes of a project, and the project side of the lookup.
CREATE INDEX api_token_projects_project_idx ON api_token_projects (project_id);

-- Projects a principal may read: the user's visible projects (pm_visible_project_ids),
-- narrowed to the token's projects when p_token_id is not NULL. Sessions pass
-- NULL, which the planner folds away, leaving exactly pm_visible_project_ids.
-- Inline-able like pm_visible_project_ids: a single SELECT, LANGUAGE sql STABLE,
-- not STRICT / SECURITY DEFINER / SET. Call it only in FROM/JOIN or
-- IN (SELECT ...), never in a SELECT list. It does not check revocation,
-- expiry or deactivation: the token was resolved by GetTokenPrincipal first.
CREATE FUNCTION pm_principal_project_ids(p_user_id uuid, p_token_id uuid) RETURNS TABLE (project_id uuid)
LANGUAGE sql STABLE AS $$
    SELECT v.project_id FROM pm_visible_project_ids(p_user_id) v
    WHERE p_token_id IS NULL
       OR EXISTS (SELECT 1 FROM api_tokens t
                  WHERE t.id = p_token_id
                    AND (t.all_projects
                         OR EXISTS (SELECT 1 FROM api_token_projects tp
                                    WHERE tp.token_id = t.id AND tp.project_id = v.project_id)))
$$;
