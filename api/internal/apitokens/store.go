// Package apitokens stores personal API tokens (spec §5.8) and resolves a raw
// bearer token to its principal. Only token_hash (SHA-256) is stored.
package apitokens

import (
	"context"
	"crypto/sha256"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/token"
)

// Store reads and writes api_tokens. It is the auth.TokenLookup of the api.
type Store struct {
	pool  *pgxpool.Pool
	usage *usageState
}

func NewStore(pool *pgxpool.Pool) *Store { return &Store{pool: pool, usage: newUsageState()} }

// Fingerprint is the pw_fingerprint of a token made while the owner's
// password_hash was passwordHash: SHA-256 of the hash string's bytes, equal to
// SQL sha256(convert_to(password_hash, 'UTF8')).
func Fingerprint(passwordHash string) []byte {
	h := sha256.Sum256([]byte(passwordHash))
	return h[:]
}

// LookupToken resolves raw to its owner with effective role member and the
// token's grant. A value that fails the format or checksum is
// auth.ErrTokenInvalid without any query; so is an unknown or revoked token,
// a deactivated owner, or a password changed since the token was made. A live
// token past expires_at is auth.ErrTokenExpired. One query (spec §8). The
// returned error never contains raw.
func (s *Store) LookupToken(ctx context.Context, raw string) (auth.User, error) {
	if !token.ValidAPI(raw) {
		return auth.User{}, auth.ErrTokenInvalid
	}
	row, err := dbq.New(s.pool).GetTokenPrincipal(ctx, token.Hash(raw))
	if errors.Is(err, pgx.ErrNoRows) {
		return auth.User{}, auth.ErrTokenInvalid
	}
	if err != nil {
		return auth.User{}, err
	}
	if !row.ExpiresAt.Valid || !time.Now().Before(row.ExpiresAt.Time) {
		return auth.User{}, auth.ErrTokenExpired
	}
	return auth.User{
		ID: row.UserID, Email: row.Email, Name: row.Name, Handle: row.Handle,
		Role:        "member", // G80: a token never carries the owner's admin role
		AvatarColor: row.AvatarColor, Theme: row.Theme,
		EmailNotifications: auth.LegacyEmailFlag(row.EmailNotifyKinds), EmailNotifyKinds: auth.NonNilKinds(row.EmailNotifyKinds),
		Token: &auth.TokenGrant{ID: row.ID, Scope: row.Scope, AllProjects: row.AllProjects, ProjectIDs: row.ProjectIds},
	}, nil
}
