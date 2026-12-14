package db_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/projects"
	"pmapp/internal/testutil"
)

// productionVersion is the schema of the deployment 3c was built on: pages,
// public page links and the system project of the general pages.
const productionVersion = 29

// TestIntegrationMigrationsOverProduction applies the token, webhook,
// import and stakeholder migrations to a database at 0029 with rows of everything that
// deployment added, takes them down to 0029 and up again. golang-migrate
// skips a number below the database's version without a word, so every
// migration added after that deployment must be above it.
func TestIntegrationMigrationsOverProduction(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	require.NoError(t, db.MigrateTo(url, productionVersion))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	exec := func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}
	str := func(q string, args ...any) string {
		t.Helper()
		var s string
		require.NoError(t, conn.QueryRow(ctx, q, args...).Scan(&s))
		return s
	}

	u, p := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'BIL', 'B', $2)`, p, u))
	require.NoError(t, exec(`INSERT INTO pages (id, project_id, title, sort_key, created_by, updated_by, share_token, share_token_hash, shared_by, shared_at)
		VALUES ($1, $2, 'Notulen', 'a0', $3, $3, 'tok', sha256('tok'), $3, now())`, uuid.Must(uuid.NewV7()), projects.SystemID, u))
	require.NoError(t, exec(`INSERT INTO project_events (project_id, seq, type, actor_user_id, payload) VALUES ($1, 1, 'page.created', $2, '{}')`, p, u))
	kept := func() string {
		t.Helper()
		return str(`SELECT md5(
			(SELECT string_agg(concat_ws('|', id, key, name, is_system), E'\n' ORDER BY id) FROM projects) ||
			(SELECT string_agg(concat_ws('|', id, project_id, title, share_token), E'\n' ORDER BY id) FROM pages) ||
			(SELECT string_agg(concat_ws('|', project_id, seq, type, actor_user_id, payload), E'\n' ORDER BY project_id, seq) FROM project_events))`)
	}
	added := func() string {
		t.Helper()
		return str(`SELECT concat_ws('/',
			(SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('api_tokens', 'api_token_projects', 'webhooks', 'webhook_deliveries', 'stakeholders')),
			(SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
				AND (table_name, column_name) IN (('project_events', 'actor_kind'), ('project_events', 'actor_via'), ('work_items', 'import_source'), ('work_items', 'import_ref'))),
			(SELECT count(*) FROM pg_proc WHERE proname = 'pm_principal_project_ids'))`)
	}
	before := kept()
	require.Equal(t, "0/0/0", added())

	require.NoError(t, db.Migrate(url))
	assert.Equal(t, "5/4/1", added(), "no migration was skipped")
	assert.Equal(t, "33", str(`SELECT version::text FROM schema_migrations WHERE NOT dirty`))
	assert.Equal(t, before, kept(), "up changes no row")

	// Down with rows in the new tables: they go with them.
	require.NoError(t, exec(`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, pw_fingerprint, scope, all_projects, expires_at)
		VALUES (gen_random_uuid(), $1, 'skrip', sha256('t'), 'pm_abcdef', sha256('x'), 'read', true, now() + interval '30 days')`, u))
	require.NoError(t, exec(`INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		VALUES (gen_random_uuid(), $1, $2, 'https://x.example.com', 's', 'active', 1)`, p, u))

	require.NoError(t, db.MigrateTo(url, productionVersion))
	assert.Equal(t, "0/0/0", added(), "down leaves nothing")
	assert.Equal(t, before, kept(), "down changes no row")

	require.NoError(t, db.Migrate(url))
	assert.Equal(t, "5/4/1", added())
	assert.Equal(t, before, kept())
}
