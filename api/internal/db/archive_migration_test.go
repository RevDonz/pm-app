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

// TestArchiveMigrationOnLiveData applies 0016 over existing rows: the new
// columns are null (nothing archived, auto-archive off), the CHECK accepts
// only 7/14/30/60/90, and down removes the three columns without touching the
// rows, after which up runs again.
func TestArchiveMigrationOnLiveData(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	before := versionBefore(t, 16)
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
	require.NoError(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'Done', 'done', 0, '#999')`, s, p))
	require.NoError(t, exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
		VALUES ($1, $2, 1, 'task', 'T', $3, 'none', 'a0', $4)`, it, p, s, u))

	require.NoError(t, db.Migrate(url))
	var archived, unarchived *string
	require.NoError(t, conn.QueryRow(ctx, `SELECT archived_at::text, unarchived_at::text FROM work_items WHERE id=$1`, it).Scan(&archived, &unarchived))
	assert.Nil(t, archived)
	assert.Nil(t, unarchived)
	var days *int16
	require.NoError(t, conn.QueryRow(ctx, `SELECT auto_archive_days FROM projects WHERE id=$1`, p).Scan(&days))
	assert.Nil(t, days, "auto-archive is off by default")
	for _, ok := range []int{7, 14, 30, 60, 90} {
		require.NoError(t, exec(`UPDATE projects SET auto_archive_days=$2 WHERE id=$1`, p, ok))
	}
	for _, bad := range []int{0, 10, 365} {
		require.Error(t, exec(`UPDATE projects SET auto_archive_days=$2 WHERE id=$1`, p, bad), "%d", bad)
	}
	require.NoError(t, exec(`UPDATE projects SET auto_archive_days=NULL WHERE id=$1`, p))
	var idx int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE indexname='work_items_archived_idx'`).Scan(&idx))
	assert.Equal(t, 1, idx)
	require.NoError(t, exec(`UPDATE work_items SET archived_at=now(), unarchived_at=now() WHERE id=$1`, it))

	// Down: the columns go, the rows stay; up again works.
	require.NoError(t, db.MigrateTo(url, before))
	assert.Error(t, exec(`SELECT archived_at FROM work_items`))
	assert.Error(t, exec(`SELECT unarchived_at FROM work_items`))
	assert.Error(t, exec(`SELECT auto_archive_days FROM projects`))
	var title string
	require.NoError(t, conn.QueryRow(ctx, `SELECT title FROM work_items WHERE id=$1`, it).Scan(&title))
	assert.Equal(t, "T", title)
	require.NoError(t, db.Migrate(url))
	require.NoError(t, conn.QueryRow(ctx, `SELECT archived_at::text FROM work_items WHERE id=$1`, it).Scan(&archived))
	assert.Nil(t, archived, "a re-applied 0016 starts with nothing archived")
}
