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

// TestCyclesMigrationOnLiveData applies 0018 over existing rows: items get a
// NULL cycle_id, the cycle CHECK and FKs hold, item_scope_history accepts a
// cycle id with no FK (history outlives a cycle) but only the six sources,
// and down removes the tables and the column without touching the items,
// after which up runs again.
func TestCyclesMigrationOnLiveData(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	before := versionBefore(t, 18)
	require.NoError(t, db.MigrateTo(url, before))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	exec := func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}
	id := func() uuid.UUID { return uuid.Must(uuid.NewV7()) }

	u, p, s, it := id(), id(), id(), id()
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'BIL', 'B', $2)`, p, u))
	require.NoError(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'Backlog', 'backlog', 0, '#999')`, s, p))
	require.NoError(t, exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
		VALUES ($1, $2, 1, 'task', 'T', $3, 'none', 'a0', $4)`, it, p, s, u))

	require.NoError(t, db.Migrate(url))
	var cyc *uuid.UUID
	require.NoError(t, conn.QueryRow(ctx, `SELECT cycle_id FROM work_items WHERE id=$1`, it).Scan(&cyc))
	assert.Nil(t, cyc, "existing items are in no cycle")

	c1 := id()
	insert := func(id uuid.UUID, start, end string) error {
		return exec(`INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by) VALUES ($1, $2, 'S', $3, $4, $5)`, id, p, start, end, u)
	}
	require.Error(t, insert(id(), "2026-12-15", "2026-12-14"), "end_date >= start_date")
	require.NoError(t, insert(c1, "2026-12-14", "2026-12-14"))
	var version int64
	require.NoError(t, conn.QueryRow(ctx, `SELECT version FROM cycles WHERE id=$1`, c1).Scan(&version))
	assert.Equal(t, int64(1), version)

	require.Error(t, exec(`UPDATE work_items SET cycle_id=$2 WHERE id=$1`, it, id()), "cycle_id references cycles")
	require.NoError(t, exec(`UPDATE work_items SET cycle_id=$2 WHERE id=$1`, it, c1))
	require.Error(t, exec(`DELETE FROM cycles WHERE id=$1`, c1), "a cycle with items cannot be deleted before they are detached")

	scope := func(cycleID uuid.UUID, source string) error {
		return exec(`INSERT INTO item_scope_history (id, project_id, item_id, cycle_id, estimate_points, source, at)
			VALUES ($1, $2, $3, $4, 3, $5, now())`, id(), p, it, cycleID, source)
	}
	for _, src := range []string{"create", "patch", "cycle_delete", "carry_over", "item_delete", "intake_accept"} {
		require.NoError(t, scope(c1, src), src)
	}
	require.Error(t, scope(c1, "move"), "source CHECK")
	require.NoError(t, scope(id(), "patch"), "no FK on cycle_id")
	var removed bool
	require.NoError(t, conn.QueryRow(ctx, `SELECT bool_or(removed) FROM item_scope_history`).Scan(&removed))
	assert.False(t, removed, "removed defaults to false")

	// Down: tables and column go, the item stays; up again works.
	require.NoError(t, db.MigrateTo(url, before))
	assert.Error(t, exec(`SELECT 1 FROM cycles`))
	assert.Error(t, exec(`SELECT 1 FROM item_scope_history`))
	assert.Error(t, exec(`SELECT cycle_id FROM work_items`))
	var title string
	require.NoError(t, conn.QueryRow(ctx, `SELECT title FROM work_items WHERE id=$1`, it).Scan(&title))
	assert.Equal(t, "T", title)
	require.NoError(t, db.Migrate(url))
	var idx int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE indexname IN
		('cycles_project_idx', 'work_items_cycle_idx', 'item_scope_history_cycle_idx', 'item_scope_history_item_at_idx')`).Scan(&idx))
	assert.Equal(t, 4, idx)
}
