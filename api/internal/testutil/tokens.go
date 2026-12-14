package testutil

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/token"
)

// TokenOpts configures InsertAPIToken.
type TokenOpts struct {
	Scope      string      // "read" or "write"; "" = write
	ProjectIDs []uuid.UUID // nil = all projects; non-nil (even empty) = only these
	ExpiresAt  time.Time   // zero = now + 90 days
}

// InsertAPIToken writes a live personal API token for userID straight into
// api_tokens (with its api_token_projects rows) and returns the raw token.
// pw_fingerprint is computed in SQL from the user's current password_hash, so
// the token is valid until that changes. Uses only the token package and SQL
// (3c F-7: testutil must not import packages whose tests import testutil).
func InsertAPIToken(t testing.TB, pool *pgxpool.Pool, userID uuid.UUID, o TokenOpts) string {
	t.Helper()
	ctx := context.Background()
	if o.Scope == "" {
		o.Scope = "write"
	}
	if o.ExpiresAt.IsZero() {
		o.ExpiresAt = time.Now().Add(90 * 24 * time.Hour)
	}
	raw, hash := token.NewAPI()
	id := uuid.Must(uuid.NewV7())
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("insert api token: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	tag, err := tx.Exec(ctx, `
		INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, pw_fingerprint, scope, all_projects, expires_at)
		SELECT $1, u.id, 'test token', $3, $4, sha256(convert_to(u.password_hash, 'UTF8')), $5, $6, $7
		FROM users u WHERE u.id = $2`,
		id, userID, hash, token.APIPrefix(raw), o.Scope, o.ProjectIDs == nil, o.ExpiresAt)
	if err != nil {
		t.Fatalf("insert api token: %v", err)
	}
	if tag.RowsAffected() != 1 {
		t.Fatalf("insert api token: user %s not found", userID)
	}
	for _, p := range o.ProjectIDs {
		if _, err := tx.Exec(ctx, `INSERT INTO api_token_projects (token_id, project_id) VALUES ($1, $2)`, id, p); err != nil {
			t.Fatalf("insert api token project: %v", err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("insert api token: %v", err)
	}
	return raw
}
