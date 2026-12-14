package db_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/projects"
	"pmapp/internal/testutil"
)

// TestSystemProjectMigration: 0029 adds the hidden project of the general
// pages without touching anybody's project, the previous image keeps creating
// projects on it, and down keeps whatever was written there.
func TestSystemProjectMigration(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	before := versionBefore(t, 29)
	require.NoError(t, db.MigrateTo(url, before))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	exec := func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}
	str := func(q string, args ...any) (s string) {
		require.NoError(t, conn.QueryRow(ctx, q, args...).Scan(&s))
		return s
	}
	u := uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	oldInsert := `INSERT INTO projects (id, key, name, created_by) VALUES ($1, $2, $3, $4)`
	require.NoError(t, exec(oldInsert, uuid.Must(uuid.NewV7()), "HALUMUM", "Halaman umum", u), "somebody's own project of that key and name")
	require.NoError(t, exec(oldInsert, uuid.Must(uuid.NewV7()), "HALUMUM2", "Lain", u))

	require.NoError(t, db.Migrate(url))
	system := `SELECT concat_ws('/', key, name, is_private, is_system) FROM projects WHERE id = $1`
	assert.Equal(t, "HALUMUM3/Halaman umum/f/t", str(system, projects.SystemID))
	assert.Equal(t, "1", str(`SELECT count(*)::text FROM projects WHERE is_system`))
	assert.Equal(t, "Halaman umum/f", str(`SELECT concat_ws('/', name, is_system) FROM projects WHERE key = 'HALUMUM'`))
	assert.Equal(t, "7", str(`SELECT count(*)::text FROM statuses WHERE project_id = $1`, projects.SystemID), "an ordinary project for the previous image")
	require.NoError(t, exec(oldInsert, uuid.Must(uuid.NewV7()), "BARU", "Baru", u), "the previous image's insert")
	assert.Equal(t, "23514", sqlState(exec(`INSERT INTO projects (id, key, name) VALUES ($1, 'KOSONG', 'x')`, uuid.Must(uuid.NewV7()))), "only the system project has no creator")
	assert.Equal(t, "23505", sqlState(exec(`UPDATE projects SET is_system = true WHERE key = 'BARU'`)), "one system project")

	for _, change := range []string{"is_private = true", "archived_at = now()", "auto_archive_days = 30"} {
		assert.Equal(t, "23514", sqlState(exec(`UPDATE projects SET `+change+` WHERE id = $1`, projects.SystemID)), change)
	}

	// Down with something written there: it stays, as an ordinary project.
	page := uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO pages (id, project_id, title, sort_key, created_by, updated_by) VALUES ($1, $2, 'Notulen', 'a0', $3, $3)`, page, projects.SystemID, u))
	require.NoError(t, db.MigrateTo(url, before))
	assert.Equal(t, "1", str(`SELECT count(*)::text FROM pages WHERE project_id = $1`, projects.SystemID))
	assert.Equal(t, u.String(), str(`SELECT created_by::text FROM projects WHERE id = $1`, projects.SystemID))

	// Up again takes the same project back, private settings and all undone.
	require.NoError(t, exec(`UPDATE projects SET is_private = true, archived_at = now(), name = 'Diubah' WHERE id = $1`, projects.SystemID))
	require.NoError(t, db.Migrate(url))
	assert.Equal(t, "HALUMUM3/Halaman umum/f/t", str(system, projects.SystemID))
	assert.Equal(t, "0", str(`SELECT count(*)::text FROM projects WHERE is_system AND archived_at IS NOT NULL`))
	assert.Equal(t, "7", str(`SELECT count(*)::text FROM statuses WHERE project_id = $1`, projects.SystemID))

	// Down with nothing written there: it goes.
	require.NoError(t, exec(`DELETE FROM pages`))
	require.NoError(t, db.MigrateTo(url, before))
	assert.Equal(t, "0", str(`SELECT count(*)::text FROM projects WHERE id = $1`, projects.SystemID))
}

// A fresh install has no user yet when 0029 runs.
func TestSystemProjectOnAnEmptyDatabase(t *testing.T) {
	pool := testutil.NewTestDB(t)
	var key string
	require.NoError(t, pool.QueryRow(context.Background(), `SELECT key FROM projects WHERE id = $1 AND is_system AND created_by IS NULL`, projects.SystemID).Scan(&key))
	assert.Equal(t, "HALUMUM", key)
}
