package db_test

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/testutil"
)

// TestEmailNotificationsTriggerFollowsKinds: the legacy boolean is derived from
// email_notify_kinds by a trigger (0013), whatever the writer says. The
// column and trigger exist until 0024 drops them, so the test runs there.
func TestEmailNotificationsTriggerFollowsKinds(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	require.NoError(t, db.MigrateTo(url, versionBefore(t, 24)))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)

	_, err = conn.Exec(ctx, `INSERT INTO users (id,email,name,handle,password_hash,role,avatar_color)
		VALUES ('00000000-0000-7000-8000-000000000001','a@x.test','A','aa','x','member','#000')`)
	require.NoError(t, err)
	flag := func() bool {
		var b bool
		require.NoError(t, conn.QueryRow(ctx, `SELECT email_notifications FROM users WHERE email='a@x.test'`).Scan(&b))
		return b
	}
	assert.True(t, flag(), "default kinds -> true")

	_, err = conn.Exec(ctx, `UPDATE users SET email_notify_kinds='{}' WHERE email='a@x.test'`)
	require.NoError(t, err)
	assert.False(t, flag())

	_, err = conn.Exec(ctx, `UPDATE users SET email_notify_kinds='{commented}' WHERE email='a@x.test'`)
	require.NoError(t, err)
	assert.True(t, flag())

	// A writer that sets both inconsistently (old image) is overridden.
	_, err = conn.Exec(ctx, `UPDATE users SET email_notify_kinds='{}', email_notifications=true WHERE email='a@x.test'`)
	require.NoError(t, err)
	assert.False(t, flag())

	// Down drops the trigger; the column stays.
	require.NoError(t, db.MigrateTo(url, versionBefore(t, 13)))
	_, err = conn.Exec(ctx, `UPDATE users SET email_notify_kinds='{commented}' WHERE email='a@x.test'`)
	require.NoError(t, err)
	assert.False(t, flag(), "no trigger after down")
	var n int
	require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM pg_trigger WHERE tgname='users_email_notifications_sync'`).Scan(&n))
	assert.Zero(t, n)
	require.NoError(t, db.Migrate(url))
}

// TestQueriesDoNotReferenceLegacyEmailFlag: Fase 2 code never reads or writes it.
func TestQueriesDoNotReferenceLegacyEmailFlag(t *testing.T) {
	files, err := filepath.Glob("queries/*.sql")
	require.NoError(t, err)
	require.NotEmpty(t, files)
	count := 0
	for _, f := range files {
		b, err := os.ReadFile(f)
		require.NoError(t, err)
		count += strings.Count(string(b), "email_notifications")
	}
	assert.Zero(t, count)
}
