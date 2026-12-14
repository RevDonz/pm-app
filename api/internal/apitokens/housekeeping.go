package apitokens

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db/dbq"
)

// Retention is how long a token's row (with its IPs) is kept after it was
// revoked or expired (G67); the settings page lists ended tokens as long.
const Retention = 30 * 24 * time.Hour

// Housekeep deletes the tokens that ended more than Retention before now and
// returns how many.
func Housekeep(ctx context.Context, pool *pgxpool.Pool, now time.Time) (int64, error) {
	n, err := dbq.New(pool).DeleteStaleTokens(ctx, pgtype.Timestamptz{Time: now.Add(-Retention), Valid: true})
	if err != nil {
		return 0, fmt.Errorf("api tokens: housekeep: %w", err)
	}
	return n, nil
}

// ActiveToken is one active token as `api admin after-restore` prints it.
type ActiveToken struct {
	Prefix, OwnerEmail, Scope string
	CreatedAt                 time.Time
}

// ListActive returns every active token, newest first.
func ListActive(ctx context.Context, pool *pgxpool.Pool) ([]ActiveToken, error) {
	rows, err := dbq.New(pool).ListActiveTokens(ctx)
	if err != nil {
		return nil, fmt.Errorf("api tokens: list active: %w", err)
	}
	out := make([]ActiveToken, len(rows))
	for i, r := range rows {
		out[i] = ActiveToken{Prefix: r.TokenPrefix, OwnerEmail: r.UserEmail, Scope: r.Scope, CreatedAt: r.CreatedAt.Time.UTC()}
	}
	return out, nil
}

// RevokeAll revokes every active token with reason (api_tokens.revoke_reason)
// and returns how many.
func RevokeAll(ctx context.Context, pool *pgxpool.Pool, reason string) (int64, error) {
	n, err := dbq.New(pool).RevokeAllTokens(ctx, reason)
	if err != nil {
		return 0, fmt.Errorf("api tokens: revoke all: %w", err)
	}
	return n, nil
}

// ErrUserNotFound is returned by RevokeAllOfUser for an unknown email.
var ErrUserNotFound = errors.New("no user with that email")

// RevokeAllOfUser revokes every active token of the user with that email,
// active or deactivated, with reason and returns how many.
func RevokeAllOfUser(ctx context.Context, pool *pgxpool.Pool, email, reason string) (int64, error) {
	q := dbq.New(pool)
	u, err := q.GetUserByEmailAny(ctx, email)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrUserNotFound
	}
	if err != nil {
		return 0, fmt.Errorf("api tokens: user by email: %w", err)
	}
	n, err := q.RevokeUserTokens(ctx, dbq.RevokeUserTokensParams{UserID: u.ID, Reason: reason})
	if err != nil {
		return 0, fmt.Errorf("api tokens: revoke user: %w", err)
	}
	return n, nil
}
