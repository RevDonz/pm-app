package db_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/items"
	"pmapp/internal/testutil"
)

// TestMultiRequestersMigration: 0035 backfills the single requester of every
// task, keeps the old columns (the previous image reads and writes them
// as before), and down keeps the tasks.
func TestMultiRequestersMigration(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	before := versionBefore(t, 35)
	require.NoError(t, db.MigrateTo(url, before))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	exec := func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}
	u, p, s := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'MRQ', 'P', $2)`, p, u))
	require.NoError(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'Todo', 'unstarted', 1, '#fff')`, s, p))
	insert := func(n int, name, email *string) uuid.UUID {
		id := uuid.Must(uuid.NewV7())
		require.NoError(t, exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by, requester_name, requester_email)
			VALUES ($1, $2, $3, 'task', 'T', $4, 'none', 'a0', $5, $6, $7)`, id, p, n, s, u, name, email))
		return id
	}
	str := func(v string) *string { return &v }
	named := insert(1, str("Sari"), str("sari@kantor.id"))
	unnamed := insert(2, nil, str("Budi@Kantor.id"))
	nameOnly := insert(3, str("Tanpa email"), nil)
	none := insert(4, nil, nil)
	conf := uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO confirmations (id, item_id, round, status, expires_at, resolved_at) VALUES ($1, $2, 1, 'confirmed', now(), now())`, conf, named))
	pending := uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO confirmations (id, item_id, round, status, expires_at) VALUES ($1, $2, 1, 'pending', now() + interval '1 day')`, pending, unnamed))

	require.NoError(t, db.Migrate(url))
	rows := func(item uuid.UUID) (n int, name, email string) {
		require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM item_requesters WHERE item_id=$1`, item).Scan(&n))
		if n > 0 {
			require.NoError(t, conn.QueryRow(ctx, `SELECT name, email::text FROM item_requesters WHERE item_id=$1 AND position=0`, item).Scan(&name, &email))
		}
		return
	}
	n, name, email := rows(named)
	assert.Equal(t, 1, n)
	assert.Equal(t, "Sari", name)
	assert.Equal(t, "sari@kantor.id", email)
	n, name, email = rows(unnamed)
	assert.Equal(t, 1, n)
	assert.Equal(t, "budi", name, "no name: the part before the @")
	assert.Equal(t, "budi@kantor.id", email, "citext folds the case")
	n, _, _ = rows(nameOnly)
	assert.Zero(t, n, "a name without an email is not a requester")
	n, _, _ = rows(none)
	assert.Zero(t, n)
	var acks int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM confirmation_acks WHERE confirmation_id=$1 AND email='sari@kantor.id'`, conf).Scan(&acks))
	assert.Equal(t, 1, acks, "a finished round was answered by its requester")
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM confirmation_acks WHERE confirmation_id=$1`, pending).Scan(&acks))
	assert.Zero(t, acks, "a pending round has no answers yet")

	// The previous image keeps working: it writes the mirror columns only.
	require.NoError(t, exec(`UPDATE work_items SET requester_email = 'lain@kantor.id' WHERE id = $1`, named))
	require.NoError(t, exec(`UPDATE confirmations SET status = 'confirmed', resolved_at = now() WHERE id = $1`, pending))
	assert.Equal(t, "23505", sqlState(exec(`INSERT INTO item_requesters (id, item_id, name, email, position) VALUES ($1, $2, 'X', 'SARI@kantor.id', 1)`, uuid.New(), named)), "one row per address and task")

	// Back on the new image: the list follows what the previous one wrote.
	fresh := insert(5, str("Baru"), str("baru@kantor.id")) // created by the previous image: no list yet
	tx, err := conn.Begin(ctx)
	require.NoError(t, err)
	touched, err := items.ReconcileRequesters(ctx, tx)
	require.NoError(t, err)
	require.NoError(t, tx.Commit(ctx))
	assert.Equal(t, 3, touched, "a new task, and a changed first requester (removed, added)")
	n, _, email = rows(fresh)
	assert.Equal(t, 1, n)
	assert.Equal(t, "baru@kantor.id", email)
	n, _, email = rows(named)
	assert.Equal(t, 1, n)
	assert.Equal(t, "lain@kantor.id", email)

	require.NoError(t, db.MigrateTo(url, before))
	var count int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM work_items`).Scan(&count))
	assert.Equal(t, 5, count)
	assert.Error(t, exec(`SELECT 1 FROM item_requesters`))
	require.NoError(t, db.Migrate(url))
}
