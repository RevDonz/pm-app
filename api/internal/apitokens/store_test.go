package apitokens_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/apitokens"
	"pmapp/internal/auth"
	"pmapp/internal/testutil"
	"pmapp/internal/token"
)

type fixture struct {
	pool  *pgxpool.Pool
	store *apitokens.Store
	t     *testing.T
}

func setup(t *testing.T) *fixture {
	t.Helper()
	pool := testutil.NewTestDB(t)
	return &fixture{pool: pool, store: apitokens.NewStore(pool), t: t}
}

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	_, err := f.pool.Exec(context.Background(), sql, args...)
	require.NoError(f.t, err, sql)
}

func (f *fixture) user(handle, role string) uuid.UUID {
	id := uuid.Must(uuid.NewV7())
	f.exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
	        VALUES ($1, $2, $3, $3, '$argon2id$v=19$fake-'||$3, $4, '#123456')`, id, handle+"@tok.test", handle, role)
	return id
}

func (f *fixture) project(key string, owner uuid.UUID) uuid.UUID {
	id := uuid.Must(uuid.NewV7())
	f.exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, $2, $2, $3)`, id, key, owner)
	return id
}

func TestLookupMalformedNeverQueries(t *testing.T) {
	s := apitokens.NewStore(nil) // any query would panic on the nil pool
	for _, raw := range []string{"pm_x", "", "Bearer pm_x", "pm_" + string(make([]byte, 49))} {
		_, err := s.LookupToken(context.Background(), raw)
		assert.ErrorIs(t, err, auth.ErrTokenInvalid, "%q", raw)
	}
	good, _ := token.NewAPI()
	bad := good[:51] + map[bool]string{true: "1", false: "0"}[good[51] == '0']
	_, err := s.LookupToken(context.Background(), bad)
	assert.ErrorIs(t, err, auth.ErrTokenInvalid, "bad checksum")
}

func TestLookupResolvesOwnerAsMember(t *testing.T) {
	f := setup(t)
	s := f.store
	owner := f.user("owner", "admin")
	p1, p2 := f.project("TKA", owner), f.project("TKB", owner)
	f.project("TKC", owner) // not granted

	raw := testutil.InsertAPIToken(t, f.pool, owner, testutil.TokenOpts{Scope: auth.ScopeRead, ProjectIDs: []uuid.UUID{p1, p2}})
	u, err := s.LookupToken(context.Background(), raw)
	require.NoError(t, err)
	assert.Equal(t, owner, u.ID)
	assert.Equal(t, "member", u.Role, "effective role of a token is member, even for an admin owner")
	assert.Equal(t, "owner", u.Name)
	assert.Equal(t, "owner@tok.test", u.Email)
	assert.NotNil(t, u.EmailNotifyKinds)
	require.NotNil(t, u.Token)
	assert.Equal(t, auth.ScopeRead, u.Token.Scope)
	assert.False(t, u.Token.AllProjects)
	assert.ElementsMatch(t, []uuid.UUID{p1, p2}, u.Token.ProjectIDs)
	assert.NotEqual(t, uuid.Nil, u.Token.ID)
	js, err := json.Marshal(u)
	require.NoError(t, err)
	assert.NotContains(t, string(js), u.Token.ID.String(), "the grant is never serialised")
	assert.NotContains(t, strings.ToLower(string(js)), "token")

	all := testutil.InsertAPIToken(t, f.pool, owner, testutil.TokenOpts{})
	u, err = s.LookupToken(context.Background(), all)
	require.NoError(t, err)
	require.NotNil(t, u.Token)
	assert.Equal(t, auth.ScopeWrite, u.Token.Scope, "default scope")
	assert.True(t, u.Token.AllProjects)
	assert.Empty(t, u.Token.ProjectIDs)

	// a valid-looking token that was never issued
	other, _ := token.NewAPI()
	_, err = s.LookupToken(context.Background(), other)
	assert.ErrorIs(t, err, auth.ErrTokenInvalid)
}

func TestLookupRejectsRevokedDeactivatedAndChangedPassword(t *testing.T) {
	f := setup(t)
	s, exec, user := f.store, f.exec, f.user
	ctx := context.Background()

	revokedOwner := user("revoked", "member")
	revoked := testutil.InsertAPIToken(t, f.pool, revokedOwner, testutil.TokenOpts{})
	_, err := s.LookupToken(ctx, revoked)
	require.NoError(t, err)
	exec(`UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user' WHERE token_hash = $1`, token.Hash(revoked))
	_, err = s.LookupToken(ctx, revoked)
	assert.ErrorIs(t, err, auth.ErrTokenInvalid, "revoked")

	deact := user("deact", "member")
	deactTok := testutil.InsertAPIToken(t, f.pool, deact, testutil.TokenOpts{})
	_, err = s.LookupToken(ctx, deactTok)
	require.NoError(t, err)
	exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, deact)
	_, err = s.LookupToken(ctx, deactTok)
	assert.ErrorIs(t, err, auth.ErrTokenInvalid, "owner deactivated")

	// Fase 2 image resetting a password writes password_hash and knows nothing about tokens.
	pw := user("pw", "member")
	pwTok := testutil.InsertAPIToken(t, f.pool, pw, testutil.TokenOpts{})
	_, err = s.LookupToken(ctx, pwTok)
	require.NoError(t, err)
	exec(`UPDATE users SET password_hash = 'x' WHERE id = $1`, pw)
	_, err = s.LookupToken(ctx, pwTok)
	assert.ErrorIs(t, err, auth.ErrTokenInvalid, "password changed")
}

func TestLookupExpired(t *testing.T) {
	f := setup(t)
	s, exec := f.store, f.exec
	owner := f.user("exp", "member")
	raw := testutil.InsertAPIToken(t, f.pool, owner, testutil.TokenOpts{ExpiresAt: time.Now().Add(time.Hour)})
	_, err := s.LookupToken(context.Background(), raw)
	require.NoError(t, err)
	exec(`UPDATE api_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1`, token.Hash(raw))
	_, err = s.LookupToken(context.Background(), raw)
	assert.ErrorIs(t, err, auth.ErrTokenExpired)

	// a revoked token that is also expired is invalid, not expired (revocation wins)
	exec(`UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user' WHERE token_hash = $1`, token.Hash(raw))
	_, err = s.LookupToken(context.Background(), raw)
	assert.ErrorIs(t, err, auth.ErrTokenInvalid)
}

// The SQL fingerprint written by InsertAPIToken (and checked by GetTokenPrincipal)
// is the one Go computes for token creation.
func TestFingerprintMatchesSQL(t *testing.T) {
	f := setup(t)
	owner := f.user("fp", "member")
	raw := testutil.InsertAPIToken(t, f.pool, owner, testutil.TokenOpts{})
	var hash string
	var fp []byte
	require.NoError(t, f.pool.QueryRow(context.Background(),
		`SELECT u.password_hash, t.pw_fingerprint FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1`,
		token.Hash(raw)).Scan(&hash, &fp))
	assert.Equal(t, fp, apitokens.Fingerprint(hash))
	assert.Len(t, apitokens.Fingerprint(hash), 32)
}
