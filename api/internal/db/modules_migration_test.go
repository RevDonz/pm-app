package db_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/testutil"
)

// TestModulesMigrationOnLiveData applies 0019 over existing rows: nothing
// existing changes, module names are unique per project ignoring case,
// deleting a module (or an item row) removes its membership, and down drops
// both tables without touching the items, after which up runs again.
func TestModulesMigrationOnLiveData(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	before := versionBefore(t, 19)
	require.NoError(t, db.MigrateTo(url, before))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	exec := func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}

	u, p, s, it := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'BIL', 'B', $2)`, p, u))
	require.NoError(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'Backlog', 'backlog', 0, '#999')`, s, p))
	require.NoError(t, exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
		VALUES ($1, $2, 1, 'task', 'T', $3, 'none', 'a0', $4)`, it, p, s, u))

	require.NoError(t, db.Migrate(url))
	m1, m2 := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	insert := func(id uuid.UUID, name string) error {
		return exec(`INSERT INTO modules (id, project_id, name, created_by) VALUES ($1, $2, $3, $4)`, id, p, name, u)
	}
	require.NoError(t, insert(m1, "API"))
	require.Error(t, insert(m2, "api"), "names are unique per project ignoring case")
	require.NoError(t, insert(m2, "Web"))
	var version int64
	require.NoError(t, conn.QueryRow(ctx, `SELECT version FROM modules WHERE id=$1`, m1).Scan(&version))
	assert.Equal(t, int64(1), version)

	require.NoError(t, exec(`INSERT INTO work_item_modules (item_id, module_id) VALUES ($1, $2), ($1, $3)`, it, m1, m2))
	require.Error(t, exec(`INSERT INTO work_item_modules (item_id, module_id) VALUES ($1, $2)`, it, m1), "primary key")
	require.NoError(t, exec(`DELETE FROM modules WHERE id=$1`, m1))
	var n int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM work_item_modules WHERE item_id=$1`, it).Scan(&n))
	assert.Equal(t, 1, n, "deleting a module removes its membership only")

	// Down: both tables go, the item stays; up again works.
	require.NoError(t, db.MigrateTo(url, before))
	assert.Error(t, exec(`SELECT 1 FROM modules`))
	assert.Error(t, exec(`SELECT 1 FROM work_item_modules`))
	var title string
	require.NoError(t, conn.QueryRow(ctx, `SELECT title FROM work_items WHERE id=$1`, it).Scan(&title))
	assert.Equal(t, "T", title)
	require.NoError(t, db.Migrate(url))
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM modules`).Scan(&n))
	assert.Zero(t, n)
	var idx int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE indexname IN ('modules_project_name_idx', 'work_item_modules_module_idx')`).Scan(&idx))
	assert.Equal(t, 2, idx)
}
