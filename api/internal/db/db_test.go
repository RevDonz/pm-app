package db_test

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/testutil"
)

func TestOnCommitRunsOnlyAfterCommit(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()

	var committed, rolledBack bool
	err := db.WithTx(ctx, pool, func(c context.Context, _ pgx.Tx) error {
		db.OnCommit(c, func() { committed = true })
		assert.False(t, committed, "must not run before commit")
		return nil
	})
	require.NoError(t, err)
	assert.True(t, committed)

	boom := errors.New("boom")
	err = db.WithTx(ctx, pool, func(c context.Context, _ pgx.Tx) error {
		db.OnCommit(c, func() { rolledBack = true })
		return boom
	})
	require.ErrorIs(t, err, boom)
	assert.False(t, rolledBack, "must be dropped on rollback")

	// Outside a WithTx, OnCommit is a harmless no-op.
	db.OnCommit(ctx, func() { t.Fatal("must not run") })
}

func TestMigrateUpDownUp(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	require.NoError(t, db.Migrate(url))
	require.NoError(t, db.Migrate(url), "second up is a no-op")
	require.NoError(t, db.MigrateDownAll(url))
	require.NoError(t, db.Migrate(url))
}

func TestSortKeyCollationIsC(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	q := dbq.New(pool)

	var userID, projectID, statusID uuid.UUID
	require.NoError(t, pool.QueryRow(ctx,
		`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
		 VALUES ($1, 'a@x.test', 'A', 'a', 'x', 'admin', '#fff') RETURNING id`, uuid.Must(uuid.NewV7())).Scan(&userID))
	require.NoError(t, pool.QueryRow(ctx,
		`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'TST', 'Test', $2) RETURNING id`,
		uuid.Must(uuid.NewV7()), userID).Scan(&projectID))
	require.NoError(t, pool.QueryRow(ctx,
		`INSERT INTO statuses (id, project_id, name, category, position, color)
		 VALUES ($1, $2, 'Backlog', 'backlog', 0, '#999') RETURNING id`, uuid.Must(uuid.NewV7()), projectID).Scan(&statusID))

	for i, k := range []string{"a0", "Zz", "a0V"} {
		_, err := pool.Exec(ctx,
			`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
			 VALUES ($1, $2, $3, 'task', 'T', $4, 'none', $5, $6)`,
			uuid.Must(uuid.NewV7()), projectID, i+1, statusID, k, userID)
		require.NoError(t, err)
	}
	rows, err := pool.Query(ctx, `SELECT sort_key FROM work_items WHERE project_id = $1 ORDER BY sort_key, id`, projectID)
	require.NoError(t, err)
	got, err := pgx.CollectRows(rows, pgx.RowTo[string])
	require.NoError(t, err)
	assert.Equal(t, []string{"Zz", "a0", "a0V"}, got)

	seq, err := q.GetProjectEventSeq(ctx, projectID)
	require.NoError(t, err)
	assert.Equal(t, int64(0), seq)
}
