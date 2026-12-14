package db_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/pages"
	"pmapp/internal/testutil"
)

// TestPageShareMigration: 0028 only adds, so the previous image keeps writing
// pages on it; no page is public after it; down removes it and keeps the pages.
func TestPageShareMigration(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	before := versionBefore(t, 28)
	require.NoError(t, db.MigrateTo(url, before))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	exec := func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}
	u, p, page := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'SHR', 'P', $2)`, p, u))
	oldInsert := `INSERT INTO pages (id, project_id, title, sort_key, created_by, updated_by) VALUES ($1, $2, 'Lama', 'a0', $3, $3)`
	require.NoError(t, exec(oldInsert, page, p, u))

	// after-restore runs before the api migrates an older dump.
	pool, err := pgxpool.New(ctx, url)
	require.NoError(t, err)
	defer pool.Close()
	ended, err := pages.EndAllShares(ctx, pool)
	require.NoError(t, err)
	assert.Zero(t, ended)

	require.NoError(t, db.Migrate(url))
	var n int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM pages WHERE share_token IS NULL AND share_token_hash IS NULL`).Scan(&n))
	assert.Equal(t, 1, n)
	require.NoError(t, exec(oldInsert, uuid.Must(uuid.NewV7()), p, u), "the previous image's insert")
	require.NoError(t, exec(`UPDATE pages SET deleted_at = now() WHERE id = $1`, page), "the previous image's delete")

	assert.Equal(t, "23514", sqlState(exec(`UPDATE pages SET share_token = 'a' WHERE id = $1`, page)), "token and hash go together")
	require.NoError(t, exec(`UPDATE pages SET share_token = 'a', share_token_hash = '\x01' WHERE id = $1`, page))
	assert.Equal(t, "23505", sqlState(exec(`UPDATE pages SET share_token = 'a', share_token_hash = '\x01' WHERE id <> $1`, page)), "one page per link")

	require.NoError(t, db.MigrateTo(url, before))
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM pages`).Scan(&n))
	assert.Equal(t, 2, n)
	assert.Error(t, exec(`SELECT share_token FROM pages`))
	require.NoError(t, db.Migrate(url))
}
