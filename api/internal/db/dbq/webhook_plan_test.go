package dbq

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/testutil"
)

// The housekeeping queries run on tables that grow without webhooks having
// anything to do with it (project_events) or fast (webhook_deliveries): none
// of them may scan one.
func TestWebhookHousekeepingPlans(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	hook := uuid.New()
	// Four projects with 20,000 events each, 500 of them past the retention.
	_, err := pool.Exec(ctx, `
		WITH u AS (INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
		           VALUES (gen_random_uuid(), 'a@x.test', 'A', 'a', 'h', 'admin', '#000') RETURNING id)
		INSERT INTO projects (id, key, name, created_by, event_seq) SELECT gen_random_uuid(), 'P' || g, 'P', u.id, 20000 FROM u, generate_series(1, 4) g`)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `
		INSERT INTO project_events (project_id, seq, type, payload, created_at)
		SELECT p.id, g, 'item.updated', '{"id":"x"}', now() - CASE WHEN g <= 500 THEN interval '31 days' ELSE interval '1 day' END
		FROM projects p, generate_series(1, 20000) g WHERE NOT p.is_system`)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		SELECT $1, id, created_by, 'https://x.example.com', 's', 'active', 100 FROM projects WHERE NOT is_system LIMIT 1`, hook)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO webhook_deliveries (id, webhook_id, delivery_id, event_type, attempt, duration_ms, at)
		SELECT gen_random_uuid(), $1, 'd', 'item.updated', 1, 5, now() + g * interval '1 second' FROM generate_series(1, 20000) g`, hook)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `ANALYZE project_events, webhooks, webhook_deliveries, projects`)
	require.NoError(t, err)

	older := time.Now().Add(-30 * 24 * time.Hour)
	for _, q := range []struct {
		name, sql, index, table string
		args                    []any
	}{
		{"prune cutoffs", listEventPruneCutoffs, "project_events_created_idx", "project_events", []any{int64(200_000), older.Add(-7 * 24 * time.Hour), older}},
		{"gaps", listWebhookGaps, "project_events_pkey", "project_events", nil},
		{"trim deliveries", trimWebhookDeliveries, "webhook_deliveries_recent_idx", "webhook_deliveries", []any{hook, int32(100), int32(500)}},
	} {
		plan := testutil.Explain(t, pool, "(ANALYZE, BUFFERS) "+q.sql, q.args...)
		t.Logf("%s:\n%s", q.name, plan)
		assert.Contains(t, plan, q.index, q.name)
		assert.NotContains(t, plan, "Seq Scan on "+q.table, q.name)
	}
}
