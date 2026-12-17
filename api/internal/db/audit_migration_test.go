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

// TestAuditMigration: 0036 only adds (the previous image does not know the
// table and keeps working), refuses to let anything but the retention door
// change it, and down removes it with its functions and index.
func TestAuditMigration(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	before := versionBefore(t, 36)
	require.NoError(t, db.MigrateTo(url, before))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	exec := func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}
	count := func(q string) (n int) {
		require.NoError(t, conn.QueryRow(ctx, q).Scan(&n))
		return n
	}
	u := uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	require.Equal(t, 0, count(`SELECT count(*) FROM pg_tables WHERE tablename = 'audit_events'`))

	require.NoError(t, db.Migrate(url))
	assert.Equal(t, 1, count(`SELECT count(*) FROM pg_tables WHERE tablename = 'audit_events'`))
	// The previous image's statements still work on this schema.
	require.NoError(t, exec(`UPDATE users SET name = 'V' WHERE id = $1`, u))

	id := uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO audit_events (id, actor_user_id, action, target_type) VALUES ($1, $2, 'member.role_changed', 'user')`, id, u))
	assert.Equal(t, "23514", sqlState(exec(`INSERT INTO audit_events (id, action) VALUES (gen_random_uuid(), 'no dot')`)), "an action is dotted")
	assert.Equal(t, "23514", sqlState(exec(`INSERT INTO audit_events (id, action, actor_ip) VALUES (gen_random_uuid(), 'token.created', '10.0.0.1')`)), "an ip only on auth events")
	assert.Equal(t, "42501", sqlState(exec(`UPDATE audit_events SET action = 'x.y'`)), "append-only")
	assert.Equal(t, "42501", sqlState(exec(`DELETE FROM audit_events`)))
	// A user is never deleted with history behind it, and a deletion would not reach the log.
	require.NoError(t, exec(`DELETE FROM sessions WHERE user_id = $1`, u))
	assert.Equal(t, 1, count(`SELECT count(*) FROM audit_events`))

	require.NoError(t, db.MigrateTo(url, before))
	assert.Equal(t, 0, count(`SELECT count(*) FROM pg_tables WHERE tablename = 'audit_events'`))
	assert.Equal(t, 0, count(`SELECT count(*) FROM pg_proc WHERE proname IN ('audit_prune', 'audit_events_guard')`))
	assert.Equal(t, 0, count(`SELECT count(*) FROM pg_indexes WHERE indexname = 'activities_created_idx'`))
	assert.Equal(t, 1, count(`SELECT count(*) FROM users`), "down keeps every other row")

	require.NoError(t, db.Migrate(url))
	assert.Equal(t, 0, count(`SELECT count(*) FROM audit_events`))
}
