package main

import (
	"bytes"
	"context"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/testutil"
	"pmapp/internal/token"
)

func insertUser(t *testing.T, pool *pgxpool.Pool, email string) uuid.UUID {
	t.Helper()
	id := uuid.Must(uuid.NewV7())
	_, err := pool.Exec(context.Background(), `INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
		VALUES ($1, $2, $3, $3, 'h', 'member', '#000')`, id, email, email[:1])
	require.NoError(t, err)
	return id
}

func TestAfterRestoreListsAndRevokesTokens(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	user := func(email string) uuid.UUID { return insertUser(t, pool, email) }
	a := testutil.InsertAPIToken(t, pool, user("a@x.test"), testutil.TokenOpts{Scope: "read"})
	b := testutil.InsertAPIToken(t, pool, user("b@x.test"), testutil.TokenOpts{})
	old := testutil.InsertAPIToken(t, pool, user("c@x.test"), testutil.TokenOpts{})
	_, err := pool.Exec(ctx, `UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user' WHERE token_hash = $1`, token.Hash(old))
	require.NoError(t, err)
	count := func(where string) int {
		var n int
		require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM api_tokens WHERE `+where).Scan(&n))
		return n
	}

	var out bytes.Buffer
	require.NoError(t, runAfterRestore(ctx, pool, &out, false))
	assert.Regexp(t, token.APIPrefix(a)+`  a@x\.test  read  \d{4}-`, out.String())
	assert.Regexp(t, token.APIPrefix(b)+`  b@x\.test  write  \d{4}-`, out.String())
	assert.NotContains(t, out.String(), "c@x.test", "revoked tokens are not listed")
	assert.NotContains(t, out.String(), a[9:])
	assert.Equal(t, 2, count(`revoked_at IS NULL`), "listing revokes nothing")

	out.Reset()
	require.NoError(t, runAfterRestore(ctx, pool, &out, true))
	assert.Contains(t, out.String(), "a@x.test")
	assert.Contains(t, out.String(), "2 API token(s) revoked")
	assert.Equal(t, 2, count(`revoke_reason = 'restore' AND revoked_at IS NOT NULL`))
	assert.Equal(t, 1, count(`revoke_reason = 'user'`))

	out.Reset()
	require.NoError(t, runAfterRestore(ctx, pool, &out, false))
	assert.Contains(t, out.String(), "no active API tokens")
}

func TestRevokeTokensCommand(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	a, b := insertUser(t, pool, "a@x.test"), insertUser(t, pool, "b@x.test")
	testutil.InsertAPIToken(t, pool, a, testutil.TokenOpts{})
	testutil.InsertAPIToken(t, pool, a, testutil.TokenOpts{})
	testutil.InsertAPIToken(t, pool, b, testutil.TokenOpts{})
	_, err := pool.Exec(ctx, `INSERT INTO projects (id, key, name, created_by, event_seq) VALUES ($1, 'BIL', 'P', $2, 7)`, uuid.Must(uuid.NewV7()), a)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES ($1, $2, '\x01', now() + interval '1 day')`, uuid.Must(uuid.NewV7()), a)
	require.NoError(t, err)
	count := func(q string) int {
		var n int
		require.NoError(t, pool.QueryRow(ctx, q).Scan(&n))
		return n
	}

	// An empty --email (an unset shell variable) is an error, never "all".
	_, err = parseRevokeTokens([]string{"--email", ""})
	assert.Error(t, err)
	_, err = parseRevokeTokens([]string{"a@x.test"})
	assert.Error(t, err, "a forgotten flag is not ignored")
	none, err := parseRevokeTokens(nil)
	require.NoError(t, err)
	assert.Nil(t, none)
	email, err := parseRevokeTokens([]string{"--email", " A@x.test "})
	require.NoError(t, err)
	require.NotNil(t, email)

	var out bytes.Buffer
	unknown := "siapa@x.test"
	require.Error(t, runRevokeTokens(ctx, pool, &out, &unknown))
	assert.Equal(t, 3, count(`SELECT count(*) FROM api_tokens WHERE revoked_at IS NULL`))

	// One user, even a deactivated one.
	_, err = pool.Exec(ctx, `UPDATE users SET deactivated_at = now() WHERE id = $1`, a)
	require.NoError(t, err)
	require.NoError(t, runRevokeTokens(ctx, pool, &out, email))
	assert.Contains(t, out.String(), "2 API token(s) of a@x.test revoked")
	assert.Equal(t, 2, count(`SELECT count(*) FROM api_tokens WHERE revoke_reason = 'admin' AND revoked_by IS NULL`))
	assert.Equal(t, 1, count(`SELECT count(*) FROM api_tokens WHERE revoked_at IS NULL`))

	out.Reset()
	require.NoError(t, runRevokeTokens(ctx, pool, &out, nil))
	assert.Contains(t, out.String(), "1 API token(s) revoked")
	assert.Zero(t, count(`SELECT count(*) FROM api_tokens WHERE revoked_at IS NULL`))

	assert.Equal(t, 7, count(`SELECT event_seq::int FROM projects`), "the event seq is not advanced")
	assert.Equal(t, 1, count(`SELECT count(*) FROM sessions`), "sessions are not touched")
}

// A backup may bring back a webhook that was deleted because its URL leaked:
// after a restore all of them wait for an admin.
func TestAfterRestorePausesWebhooks(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	owner := insertUser(t, pool, "a@x.test")
	testutil.InsertAPIToken(t, pool, owner, testutil.TokenOpts{})
	var out bytes.Buffer
	require.NoError(t, runAfterRestore(ctx, pool, &out, false))
	assert.Contains(t, out.String(), "no webhooks")

	_, err := pool.Exec(ctx, `WITH p AS (INSERT INTO projects (id, key, name, created_by, event_seq) VALUES (gen_random_uuid(), 'BIL', 'P', $1, 7) RETURNING id)
		INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		SELECT gen_random_uuid(), p.id, $1, 'https://x.example.com/RAHASIA', 'whsec_x', s, 5 FROM p, unnest(ARRAY['active','failing']) s`, owner)
	require.NoError(t, err)
	out.Reset()
	require.NoError(t, runAfterRestore(ctx, pool, &out, false))
	s := out.String()
	assert.Contains(t, s, "2 webhook(s) paused")
	assert.NotContains(t, s, "RAHASIA")
	assert.Less(t, strings.Index(s, "event seq of"), strings.Index(s, "webhook(s) paused"))
	assert.Less(t, strings.Index(s, "webhook(s) paused"), strings.Index(s, "active API token(s)"))
	var n int
	require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM webhooks w JOIN projects p ON p.id = w.project_id
		WHERE w.state = 'paused' AND w.paused_reason = 'restore' AND w.last_seq = p.event_seq
		  AND w.gap_from_seq = 6 AND w.gap_to_seq = p.event_seq AND w.gap_reason = 'restore' AND NOT w.gap_notified`).Scan(&n))
	assert.Equal(t, 2, n)
}
