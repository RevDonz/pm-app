package db_test

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/testutil"
)

// TestEmailNotifyKindsBackfill seeds users with both boolean values at the
// version before 0010, applies 0010 and checks the backfill, the CHECK, and
// that down restores the boolean.
func TestEmailNotifyKindsBackfill(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	require.NoError(t, db.MigrateTo(url, versionBefore(t, 10)))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)

	for _, u := range []struct {
		id, email string
		on        bool
	}{
		{"00000000-0000-7000-8000-000000000001", "on@x.test", true},
		{"00000000-0000-7000-8000-000000000002", "off@x.test", false},
	} {
		_, err := conn.Exec(ctx, `INSERT INTO users (id,email,name,handle,password_hash,role,avatar_color,email_notifications)
			VALUES ($1,$2,'U',$3,'x','member','#000',$4)`, u.id, u.email, u.email[:2], u.on)
		require.NoError(t, err)
	}

	// Up to before 0024, which drops the boolean this test reads back below.
	require.NoError(t, db.MigrateTo(url, versionBefore(t, 24)))
	kinds := func(email string) []string {
		var k []string
		require.NoError(t, conn.QueryRow(ctx, `SELECT email_notify_kinds FROM users WHERE email=$1`, email).Scan(&k))
		return k
	}
	assert.Equal(t, []string{"assigned", "mentioned", "requester_replied"}, kinds("on@x.test"))
	assert.Equal(t, []string{}, kinds("off@x.test"))

	_, err = conn.Exec(ctx, `UPDATE users SET email_notify_kinds='{sms}' WHERE email='on@x.test'`)
	require.Error(t, err, "CHECK rejects unknown kinds")

	// Down: the boolean is restored from the kinds, and the column is gone.
	_, err = conn.Exec(ctx, `UPDATE users SET email_notify_kinds='{commented}' WHERE email='off@x.test'`)
	require.NoError(t, err)
	require.NoError(t, db.MigrateTo(url, versionBefore(t, 10)))
	var on, off bool
	require.NoError(t, conn.QueryRow(ctx, `SELECT email_notifications FROM users WHERE email='on@x.test'`).Scan(&on))
	require.NoError(t, conn.QueryRow(ctx, `SELECT email_notifications FROM users WHERE email='off@x.test'`).Scan(&off))
	assert.True(t, on)
	assert.True(t, off)
	_, err = conn.Exec(ctx, `SELECT email_notify_kinds FROM users`)
	require.Error(t, err)

	// And up again.
	require.NoError(t, db.Migrate(url))
}
