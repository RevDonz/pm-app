package audit_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/audit"
	"pmapp/internal/testutil"
)

func count(t *testing.T, pool interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, q string, args ...any) int {
	t.Helper()
	var n int
	require.NoError(t, pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

func TestLogRollsBackWithItsTransaction(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	tx, err := pool.Begin(ctx)
	require.NoError(t, err)
	require.NoError(t, audit.Log(ctx, tx, audit.Event{Action: "project.created", TargetType: "project"}))
	require.NoError(t, tx.Rollback(ctx))
	assert.Zero(t, count(t, pool, `SELECT count(*) FROM audit_events`))

	require.NoError(t, audit.LogPool(ctx, pool, audit.Event{Action: "project.created"}))
	assert.Equal(t, 1, count(t, pool, `SELECT count(*) FROM audit_events`))
}

func TestAppendOnly(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	require.NoError(t, audit.LogPool(ctx, pool, audit.Event{Action: "project.created"}))

	for name, q := range map[string]string{
		"update":   `UPDATE audit_events SET action = 'project.deleted'`,
		"delete":   `DELETE FROM audit_events`,
		"truncate": `TRUNCATE audit_events`,
	} {
		_, err := pool.Exec(ctx, q)
		require.Error(t, err, name)
		assert.Contains(t, err.Error(), "append-only", name)
	}
	// Even with the retention switch on, a young row stays, and an update never works.
	tx, err := pool.Begin(ctx)
	require.NoError(t, err)
	_, err = tx.Exec(ctx, `SELECT set_config('audit.retention', 'on', true)`)
	require.NoError(t, err)
	_, err = tx.Exec(ctx, `DELETE FROM audit_events`)
	require.Error(t, err, "a young row is not deletable even through the door")
	_ = tx.Rollback(ctx)
	tx, err = pool.Begin(ctx)
	require.NoError(t, err)
	_, _ = tx.Exec(ctx, `SELECT set_config('audit.retention', 'on', true)`)
	_, err = tx.Exec(ctx, `UPDATE audit_events SET actor_label = 'x'`)
	require.Error(t, err, "the door never allows UPDATE")
	_ = tx.Rollback(ctx)
	assert.Equal(t, 1, count(t, pool, `SELECT count(*) FROM audit_events`))

	// A delete of a user or project never reaches it: no foreign keys.
	assert.Zero(t, count(t, pool, `SELECT count(*) FROM pg_constraint WHERE conrelid = 'audit_events'::regclass AND contype = 'f'`))
}

func TestPruneKeepsTwelveMonths(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	ins := func(age string) {
		_, err := pool.Exec(ctx, `INSERT INTO audit_events (id, at, action) VALUES ($1, now() - $2::interval, 'project.created')`, uuid.Must(uuid.NewV7()), age)
		require.NoError(t, err)
	}
	ins("13 months")
	ins("12 months 2 days")
	ins("11 months")
	ins("1 day")
	n, err := audit.Prune(ctx, pool)
	require.NoError(t, err)
	assert.EqualValues(t, 2, n)
	assert.Equal(t, 2, count(t, pool, `SELECT count(*) FROM audit_events`))
	// The door is closed again after the job.
	_, err = pool.Exec(ctx, `DELETE FROM audit_events`)
	require.Error(t, err)
}

func TestDataIsWhitelistedAndSmall(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	require.NoError(t, audit.LogPool(ctx, pool, audit.Event{
		Action: "token.created", IP: "10.0.0.1",
		Data: map[string]any{"name": "CI", "password": "rahasia123", "token": "pm_abc", "secret": "s", "body": "x", "count": 3,
			"title": strings.Repeat("a", 500), "fields": []string{"a", "b"}, "obj": map[string]any{"x": 1}},
	}))
	var raw []byte
	var ip *string
	require.NoError(t, pool.QueryRow(ctx, `SELECT data, host(actor_ip) FROM audit_events`).Scan(&raw, &ip))
	assert.Nil(t, ip, "an IP is only kept for auth events")
	var d map[string]any
	require.NoError(t, json.Unmarshal(raw, &d))
	assert.ElementsMatch(t, []string{"name", "count", "title", "fields"}, keys(d))
	assert.LessOrEqual(t, len([]rune(d["title"].(string))), 120)

	require.NoError(t, audit.LogPool(ctx, pool, audit.Event{Action: "auth.login_failed", IP: "10.0.0.1"}))
	require.NoError(t, pool.QueryRow(ctx, `SELECT host(actor_ip) FROM audit_events WHERE action = 'auth.login_failed'`).Scan(&ip))
	require.NotNil(t, ip)
	assert.Equal(t, "10.0.0.1", *ip)

	assert.Error(t, audit.LogPool(ctx, pool, audit.Event{Action: "Bad Action"}))
}

func keys(m map[string]any) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}
