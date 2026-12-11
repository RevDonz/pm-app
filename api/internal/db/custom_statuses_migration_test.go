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

// customStatusesConn migrates a fresh DB to just before 0014 and returns a
// connection plus an exec helper.
func customStatusesConn(t *testing.T) (string, *pgx.Conn, func(q string, args ...any) error) {
	t.Helper()
	url := testutil.NewEmptyDBURL(t)
	require.NoError(t, db.MigrateTo(url, versionBefore(t, 14)))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	t.Cleanup(func() { conn.Close(ctx) })
	return url, conn, func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}
}

// TestMigrationDedupesStatusNames: 0014 never fails on data. The second and
// later case-insensitive duplicates of a project (order position, id) get the
// smallest free " n" suffix (n ≥ 2, free case-insensitively in the project);
// other projects are untouched; then the unique index exists and holds.
func TestMigrationDedupesStatusNames(t *testing.T) {
	url, conn, exec := customStatusesConn(t)
	ctx := context.Background()

	u := uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	proj := func(key string) uuid.UUID {
		id := uuid.Must(uuid.NewV7())
		require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, $2, $2, $3)`, id, key, u))
		return id
	}
	status := func(p uuid.UUID, name string, pos int) uuid.UUID {
		id := uuid.Must(uuid.NewV7())
		require.NoError(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, $3, 'started', $4, '#999999')`, id, p, name, pos))
		return id
	}
	a, b, c := proj("AAA"), proj("BBB"), proj("CCC")
	done1, done2 := status(a, "Done", 0), status(a, "Done", 1)
	qa, qaLower, qa2 := status(b, "QA", 0), status(b, "qa", 1), status(b, "QA 2", 2)
	other := status(c, "Done", 0) // same name in another project: untouched

	require.NoError(t, db.Migrate(url))

	name := func(id uuid.UUID) string {
		var n string
		require.NoError(t, conn.QueryRow(ctx, `SELECT name FROM statuses WHERE id=$1`, id).Scan(&n))
		return n
	}
	assert.Equal(t, "Done", name(done1))
	assert.Equal(t, "Done 2", name(done2))
	assert.Equal(t, "QA", name(qa))
	assert.Equal(t, "qa 3", name(qaLower), "QA 2 is taken case-insensitively, so 3")
	assert.Equal(t, "QA 2", name(qa2))
	assert.Equal(t, "Done", name(other))

	var def string
	require.NoError(t, conn.QueryRow(ctx, `SELECT indexdef FROM pg_indexes WHERE indexname='statuses_project_name_idx'`).Scan(&def))
	assert.Contains(t, def, "UNIQUE")
	assert.Contains(t, def, "lower(name)")
	assert.Error(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'DONE', 'done', 9, '#999999')`, uuid.Must(uuid.NewV7()), a))
	assert.NoError(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'Done 3', 'done', 9, '#999999')`, uuid.Must(uuid.NewV7()), a))
}

// TestMigration0014DownKeepsReassignRows: 0014 lets history rows carry
// source 'reassign'; down turns them into 'move' (so the old CHECK holds),
// drops the index and keeps renamed names. Up again works.
func TestMigration0014DownKeepsReassignRows(t *testing.T) {
	url, conn, exec := customStatusesConn(t)
	ctx := context.Background()
	require.NoError(t, db.Migrate(url))

	u, p, s, it := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'BIL', 'B', $2)`, p, u))
	require.NoError(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'To Do', 'unstarted', 0, '#999999')`, s, p))
	require.NoError(t, exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
		VALUES ($1, $2, 1, 'task', 'T', $3, 'none', 'a0', $4)`, it, p, s, u))
	hist := uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO item_status_history (id, project_id, item_id, from_status_id, to_status_id, to_status_name, to_category, actor_user_id, source, at)
		VALUES ($1, $2, $3, $4, $4, 'To Do', 'unstarted', $5, 'reassign', now())`, hist, p, it, s, u))
	assert.Error(t, exec(`INSERT INTO item_status_history (id, project_id, item_id, to_status_id, to_status_name, to_category, source, at)
		VALUES ($1, $2, $3, $4, 'To Do', 'unstarted', 'bogus', now())`, uuid.Must(uuid.NewV7()), p, it, s))

	require.NoError(t, db.MigrateTo(url, versionBefore(t, 14)))
	var src string
	require.NoError(t, conn.QueryRow(ctx, `SELECT source FROM item_status_history WHERE id=$1`, hist).Scan(&src))
	assert.Equal(t, "move", src)
	assert.Error(t, exec(`UPDATE item_status_history SET source='reassign' WHERE id=$1`, hist), "the old CHECK is back")
	var idx int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE indexname='statuses_project_name_idx'`).Scan(&idx))
	assert.Zero(t, idx)

	require.NoError(t, db.Migrate(url))
	require.NoError(t, exec(`UPDATE item_status_history SET source='reassign' WHERE id=$1`, hist))
}
