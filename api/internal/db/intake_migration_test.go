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

// TestIntakeMigrationOnLiveData applies 0017 over existing rows: every item
// stays an ordinary board item (intake_state null), the CHECK accepts only
// the four states, both partial indexes exist with their predicates, and down
// removes the columns and indexes without touching the rows, after which up
// runs again.
func TestIntakeMigrationOnLiveData(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	before := versionBefore(t, 17)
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
	var state, until *string
	require.NoError(t, conn.QueryRow(ctx, `SELECT intake_state, intake_snoozed_until::text FROM work_items WHERE id=$1`, it).Scan(&state, &until))
	assert.Nil(t, state, "existing items stay on the board")
	assert.Nil(t, until)
	for _, ok := range []string{"pending", "snoozed", "declined", "accepted"} {
		// 0023 requires intake_declined_at on a declined row.
		require.NoError(t, exec(`UPDATE work_items SET intake_state=$2,
			intake_declined_at = CASE WHEN $2 = 'declined' THEN now() END WHERE id=$1`, it, ok), ok)
	}
	for _, bad := range []string{"", "open", "Pending"} {
		require.Error(t, exec(`UPDATE work_items SET intake_state=$2 WHERE id=$1`, it, bad), bad)
	}
	require.NoError(t, exec(`UPDATE work_items SET intake_state='snoozed', intake_snoozed_until='2027-01-04' WHERE id=$1`, it))
	for name, pred := range map[string]string{
		"work_items_intake_idx": "(intake_state = ANY (ARRAY['pending'::text, 'snoozed'::text]))",
		"work_items_live_idx":   "((deleted_at IS NULL) AND (archived_at IS NULL) AND ((intake_state IS NULL) OR (intake_state = 'accepted'::text)))",
	} {
		var def string
		require.NoError(t, conn.QueryRow(ctx, `SELECT indexdef FROM pg_indexes WHERE indexname=$1`, name).Scan(&def), name)
		assert.Contains(t, def, "WHERE "+pred, name)
	}

	// Down: the columns and indexes go, the rows stay; up again works.
	require.NoError(t, db.MigrateTo(url, before))
	assert.Error(t, exec(`SELECT intake_state FROM work_items`))
	assert.Error(t, exec(`SELECT intake_snoozed_until FROM work_items`))
	var idx int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE indexname IN ('work_items_intake_idx', 'work_items_live_idx')`).Scan(&idx))
	assert.Zero(t, idx)
	var title string
	require.NoError(t, conn.QueryRow(ctx, `SELECT title FROM work_items WHERE id=$1`, it).Scan(&title))
	assert.Equal(t, "T", title)
	require.NoError(t, db.Migrate(url))
	require.NoError(t, conn.QueryRow(ctx, `SELECT intake_state FROM work_items WHERE id=$1`, it).Scan(&state))
	assert.Nil(t, state, "a re-applied 0017 starts with every item on the board")
}
