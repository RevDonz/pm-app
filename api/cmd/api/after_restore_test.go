package main

import (
	"bytes"
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/testutil"
	"pmapp/internal/token"
)

func TestAfterRestoreListsAndRevokesTokens(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	user := func(email string) uuid.UUID {
		id := uuid.Must(uuid.NewV7())
		_, err := pool.Exec(ctx, `INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
			VALUES ($1, $2, $3, $3, 'h', 'member', '#000')`, id, email, email[:1])
		require.NoError(t, err)
		return id
	}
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
