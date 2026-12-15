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
	"pmapp/internal/taskshare"
	"pmapp/internal/testutil"
)

// TestTaskShareMigration: 0034 only adds, so the previous image keeps writing
// tasks on it; no task is public after it; down removes it and keeps the tasks.
func TestTaskShareMigration(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	before := versionBefore(t, 34)
	require.NoError(t, db.MigrateTo(url, before))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	exec := func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}
	u, p, s, item := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'SHR', 'P', $2)`, p, u))
	require.NoError(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'Todo', 'unstarted', 1, '#fff')`, s, p))
	oldInsert := `INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
		VALUES ($1, $2, $3, 'task', 'Lama', $4, 'none', 'a0', $5)`
	require.NoError(t, exec(oldInsert, item, p, 1, s, u))

	// after-restore runs before the api migrates an older dump.
	pool, err := pgxpool.New(ctx, url)
	require.NoError(t, err)
	defer pool.Close()
	ended, err := taskshare.EndAll(ctx, pool)
	require.NoError(t, err)
	assert.Zero(t, ended)

	require.NoError(t, db.Migrate(url))
	var n int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM work_items WHERE share_token IS NULL AND share_token_hash IS NULL`).Scan(&n))
	assert.Equal(t, 1, n)
	require.NoError(t, exec(oldInsert, uuid.Must(uuid.NewV7()), p, 2, s, u), "the previous image's insert")
	require.NoError(t, exec(`UPDATE work_items SET deleted_at = now() WHERE id = $1`, item), "the previous image's delete")

	assert.Equal(t, "23514", sqlState(exec(`UPDATE work_items SET share_token = 'a' WHERE id = $1`, item)), "token and hash go together")
	require.NoError(t, exec(`UPDATE work_items SET share_token = 'a', share_token_hash = '\x01' WHERE id = $1`, item))
	assert.Equal(t, "23505", sqlState(exec(`UPDATE work_items SET share_token = 'a', share_token_hash = '\x01' WHERE id <> $1`, item)), "one task per link")

	require.NoError(t, db.MigrateTo(url, before))
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM work_items`).Scan(&n))
	assert.Equal(t, 2, n)
	assert.Error(t, exec(`SELECT share_token FROM work_items`))
	require.NoError(t, db.Migrate(url))
}
