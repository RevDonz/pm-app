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

// TestWebhooksMigrationOnLiveData applies 0029 over an existing event log:
// no row is changed or rewritten (old events keep actor_kind NULL), the Fase
// 2 image's INSERT keeps working on the new schema, down drops both tables
// and both columns without touching an event, and up runs again. Task 24 adds
// 0029 to TestFase3MigrationsOnLiveData of lane 3a as well.
func TestWebhooksMigrationOnLiveData(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	before := versionBefore(t, 29)
	require.NoError(t, db.MigrateTo(url, before))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	exec := func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}
	one := func(q string, args ...any) int {
		t.Helper()
		var n int
		require.NoError(t, conn.QueryRow(ctx, q, args...).Scan(&n))
		return n
	}
	// fase2Insert is InsertProjectEvent of the Fase 2 image, verbatim.
	fase2Insert := func(p uuid.UUID, seq int, actor *uuid.UUID) error {
		return exec(`INSERT INTO project_events (project_id, seq, type, entity_id, version, client_mutation_id, actor_user_id, payload)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, p, seq, "item.updated", uuid.Must(uuid.NewV7()), 1, nil, actor, []byte(`{"title":"x"}`))
	}
	// logHash covers every Fase 2 column of every event.
	logHash := func() string {
		t.Helper()
		var h string
		require.NoError(t, conn.QueryRow(ctx, `SELECT md5(string_agg(concat_ws('|', project_id, seq, type, entity_id, version,
			client_mutation_id, actor_user_id, payload, created_at), E'\n' ORDER BY project_id, seq)) FROM project_events`).Scan(&h))
		return h
	}
	filenode := func() int { return one(`SELECT pg_relation_filenode('project_events')::int`) }

	u, p := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'BIL', 'B', $2)`, p, u))
	require.NoError(t, fase2Insert(p, 1, &u))
	require.NoError(t, fase2Insert(p, 2, nil))
	log, node := logHash(), filenode()

	require.NoError(t, db.Migrate(url))
	assert.Equal(t, log, logHash(), "up changes no event")
	assert.Equal(t, node, filenode(), "up does not rewrite project_events")
	assert.Equal(t, 2, one(`SELECT count(*) FROM project_events WHERE actor_kind IS NULL AND actor_via IS NULL`), "no backfill")
	assert.Equal(t, 2, one(`SELECT count(*) FROM pg_indexes
		WHERE indexname IN ('webhooks_project_idx', 'webhook_deliveries_recent_idx')`))
	assert.Equal(t, 2, one(`SELECT count(*) FROM pg_indexes WHERE tablename = 'webhooks'`),
		"the primary key and project_id only: the worker rewrites the other columns on every delivery")
	assert.Equal(t, 1, one(`SELECT count(*) FROM pg_class WHERE relname = 'webhooks' AND 'fillfactor=70' = ANY (reloptions)`))
	// After an image rollback Fase 2 writes into this schema.
	require.NoError(t, fase2Insert(p, 3, &u))
	require.NoError(t, exec(`INSERT INTO project_events (project_id, seq, type, actor_kind, actor_via) VALUES ($1, 4, 'x', 'member', 'api')`, p))
	require.NoError(t, exec(`INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		VALUES ($1, $2, $3, 'https://x.test/h', 's', 'active', 4)`, uuid.Must(uuid.NewV7()), p, u))
	log = logHash()

	require.NoError(t, db.MigrateTo(url, before))
	assert.Equal(t, log, logHash(), "down keeps every event")
	assert.Error(t, exec(`SELECT 1 FROM webhooks`))
	assert.Error(t, exec(`SELECT 1 FROM webhook_deliveries`))
	assert.Zero(t, one(`SELECT count(*) FROM information_schema.columns WHERE table_name = 'project_events' AND column_name LIKE 'actor\_%' AND column_name <> 'actor_user_id'`))
	require.NoError(t, fase2Insert(p, 5, nil))
	log = logHash()

	require.NoError(t, db.Migrate(url))
	assert.Equal(t, log, logHash(), "up again keeps every event")
	assert.Equal(t, 5, one(`SELECT count(*) FROM project_events WHERE actor_kind IS NULL`), "kind and via do not survive a down")
	assert.Zero(t, one(`SELECT count(*) FROM webhooks`))
}
