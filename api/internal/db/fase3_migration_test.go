package db_test

import (
	"context"
	"errors"
	"os"
	"regexp"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/projects"
	"pmapp/internal/testutil"
)

// TestFase3MigrationsOnLiveData applies the Fase 3 migrations over Fase 2
// shaped rows (spec §5.0.2), takes them down again and back up, and checks
// that no row is lost on the way. One test for every Fase 3 migration: later
// tasks add their blocks here (3a R2, pre-flight X-2).
//
//   - 0024 drops users.email_notifications with its sync trigger; down puts
//     the column back, backfilled from email_notify_kinds, and re-creates the
//     trigger of 0013.
//   - 0025 widens saved_views.layout to five values; down turns the new ones
//     into 'list' before restoring the old CHECK.
//   - 0026 (3a T5, R3) holds the overview index only if EXPLAIN on the fase3
//     seed asked for it; the index exists iff the up file creates it, and
//     down drops it.
//   - 0027 (3b, Pages) adds its rows here when it merges.
//   - 0028 (public page links) and 0029 (the system project of the general
//     pages) have their own tests (page_share_, system_project_migration).
//   - 0030 (tokens) and 0031 (webhooks, who acted on an event) add tables and
//     nullable columns: down drops them with their rows and keeps every Fase
//     2 row, events written with a kind included.
//   - 0032 adds the import source and ref; down keeps the imported tasks.
//
// The step from a database at 0029 (what production runs) to 0030+ and back
// is TestIntegrationMigrationsOverProduction.
func TestFase3MigrationsOnLiveData(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	fase2 := versionBefore(t, 24)
	require.NoError(t, db.MigrateTo(url, fase2))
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
	tables := []string{"users", "projects", "statuses", "work_items", "notifications", "saved_views", "project_events"}
	counts := func() map[string]int {
		t.Helper()
		out := map[string]int{}
		for _, tbl := range tables {
			// Without what 0029 adds itself: the system project and its statuses.
			where := ""
			switch tbl {
			case "projects":
				where = ` WHERE id <> '` + projects.SystemID.String() + `'`
			case "statuses":
				where = ` WHERE project_id <> '` + projects.SystemID.String() + `'`
			}
			out[tbl] = one(`SELECT count(*) FROM ` + tbl + where)
		}
		return out
	}

	// Fase 2 data: a user on the default kinds and one who turned email off.
	on, off := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	p, s := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	it1, it2 := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	board, list := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'on@x.test', 'On', 'on', 'x', 'admin', '#fff')`, on))
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color, email_notify_kinds) VALUES ($1, 'off@x.test', 'Off', 'off', 'x', 'member', '#000', '{}')`, off))
	require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'BIL', 'B', $2)`, p, on))
	require.NoError(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'To Do', 'unstarted', 0, '#999')`, s, p))
	require.NoError(t, exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
		VALUES ($1, $3, 1, 'task', 'Satu', $4, 'none', 'a0', $5), ($2, $3, 2, 'bug', 'Dua', $4, 'high', 'a1', $5)`, it1, it2, p, s, on))
	require.NoError(t, exec(`INSERT INTO notifications (id, user_id, item_id, kind, actor_user_id) VALUES ($1, $2, $3, 'mentioned', $4)`,
		uuid.Must(uuid.NewV7()), off, it1, on))
	require.NoError(t, exec(`INSERT INTO saved_views (id, project_id, scope, owner_user_id, name, filter, layout, updated_by)
		VALUES ($1, $3, 'shared', $4, 'Papan', '{"v":1,"filters":{}}', 'board', $4), ($2, $3, 'personal', $4, 'Daftar', '{"v":1,"filters":{}}', 'list', $4)`,
		board, list, p, on))
	require.NoError(t, exec(`INSERT INTO project_events (project_id, seq, type, entity_id, version, actor_user_id, payload)
		VALUES ($1, 1, 'item.created', $2, 1, $3, '{}'), ($1, 2, 'view.created', $4, 1, $3, '{}')`, p, it1, on, board))
	var legacyOn, legacyOff bool
	require.NoError(t, conn.QueryRow(ctx, `SELECT email_notifications FROM users WHERE id=$1`, on).Scan(&legacyOn))
	require.NoError(t, conn.QueryRow(ctx, `SELECT email_notifications FROM users WHERE id=$1`, off).Scan(&legacyOff))
	require.True(t, legacyOn)
	require.False(t, legacyOff)
	before := counts()

	// Up.
	require.NoError(t, db.Migrate(url))
	assert.Equal(t, before, counts(), "up keeps every row")
	assert.Zero(t, one(`SELECT count(*) FROM information_schema.columns WHERE table_name='users' AND column_name='email_notifications'`))
	assert.Zero(t, one(`SELECT count(*) FROM pg_trigger WHERE tgname='users_email_notifications_sync'`))
	assert.Zero(t, one(`SELECT count(*) FROM pg_proc WHERE proname='users_email_notifications_sync'`))
	assert.Error(t, exec(`SELECT email_notifications FROM users`))
	// Users keep working without the column; flip both users' kinds so the
	// down backfill below is visible (and not just the column default).
	require.NoError(t, exec(`UPDATE users SET email_notify_kinds='{}' WHERE id=$1`, on))
	require.NoError(t, exec(`UPDATE users SET email_notify_kinds='{commented}' WHERE id=$1`, off))

	newViews := map[string]uuid.UUID{}
	for _, layout := range []string{"spreadsheet", "calendar", "gantt"} {
		id := uuid.Must(uuid.NewV7())
		newViews[layout] = id
		require.NoError(t, exec(`INSERT INTO saved_views (id, project_id, scope, owner_user_id, name, filter, layout, updated_by)
			VALUES ($1, $2, 'personal', $3, $4, '{"v":1,"filters":{}}', $5, $3)`, id, p, on, "Tampilan "+layout, layout), layout)
	}
	err = exec(`INSERT INTO saved_views (id, project_id, scope, owner_user_id, name, filter, layout, updated_by)
		VALUES ($1, $2, 'personal', $3, 'Garis', '{"v":1,"filters":{}}', 'timeline', $3)`, uuid.Must(uuid.NewV7()), p, on)
	var pgErr *pgconn.PgError
	require.True(t, errors.As(err, &pgErr), "%v", err)
	assert.Equal(t, "23514", pgErr.Code, "check_violation")
	assert.Equal(t, "saved_views_layout_check", pgErr.ConstraintName)

	// 0030-0032: one row of everything Fase 3 stores.
	tok, hook, imported := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix, pw_fingerprint, scope, all_projects, expires_at)
		VALUES ($1, $2, 'skrip', sha256('t'), 'pm_abcdef', sha256('x'), 'read', false, now() + interval '30 days')`, tok, on))
	require.NoError(t, exec(`INSERT INTO api_token_projects (token_id, project_id) VALUES ($1, $2)`, tok, p))
	require.NoError(t, exec(`INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		VALUES ($1, $2, $3, 'https://x.test/h', 's', 'active', 2)`, hook, p, on))
	require.NoError(t, exec(`INSERT INTO webhook_deliveries (id, webhook_id, delivery_id, seq, event_type, attempt, duration_ms)
		VALUES ($1, $2, 'd', 2, 'view.created', 1, 5)`, uuid.Must(uuid.NewV7()), hook))
	require.NoError(t, exec(`INSERT INTO project_events (project_id, seq, type, entity_id, version, actor_user_id, payload, actor_kind, actor_via)
		VALUES ($1, 3, 'item.updated', $2, 2, $3, '{"title":"Satu"}', 'member', 'api')`, p, it1, on))
	require.NoError(t, exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by, import_source, import_ref)
		VALUES ($1, $2, 3, 'task', 'Dari Jira', $3, 'none', 'a2', $4, 'jira', 'ABC-1')`, imported, p, s, on))
	after := counts()
	assert.Equal(t, before["saved_views"]+3, after["saved_views"])
	assert.Equal(t, before["work_items"]+1, after["work_items"])
	assert.Equal(t, before["project_events"]+1, after["project_events"])
	// content is every Fase 2 column of the tasks and events that 0031 and
	// 0032 alter.
	content := func() string {
		t.Helper()
		var h string
		require.NoError(t, conn.QueryRow(ctx, `SELECT md5(
			(SELECT string_agg(concat_ws('|', id, number, type, title, status_id, priority, sort_key, created_by, created_at, updated_at, version), E'\n' ORDER BY id) FROM work_items) ||
			(SELECT string_agg(concat_ws('|', project_id, seq, type, entity_id, version, client_mutation_id, actor_user_id, payload, created_at), E'\n' ORDER BY project_id, seq) FROM project_events))`).Scan(&h))
		return h
	}
	fase3Content := content()
	fase3Tables := func() int {
		t.Helper()
		return one(`SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('api_tokens', 'api_token_projects', 'webhooks', 'webhook_deliveries')`)
	}
	fase3Columns := func() int {
		t.Helper()
		return one(`SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
			AND (table_name, column_name) IN (('project_events', 'actor_kind'), ('project_events', 'actor_via'), ('work_items', 'import_source'), ('work_items', 'import_ref'))`)
	}
	principalFn := func() int {
		t.Helper()
		return one(`SELECT count(*) FROM pg_proc WHERE proname = 'pm_principal_project_ids'`)
	}
	assert.Equal(t, []int{4, 4, 1}, []int{fase3Tables(), fase3Columns(), principalFn()})

	// Down to Fase 2.
	require.NoError(t, db.MigrateTo(url, fase2))
	assert.Equal(t, after, counts(), "down keeps every row")
	assert.Equal(t, fase3Content, content(), "down changes no task and no event")
	assert.Equal(t, []int{0, 0, 0}, []int{fase3Tables(), fase3Columns(), principalFn()}, "0030-0032 down leave nothing")
	layoutOf := func(id uuid.UUID) string {
		t.Helper()
		var l string
		require.NoError(t, conn.QueryRow(ctx, `SELECT layout FROM saved_views WHERE id=$1`, id).Scan(&l))
		return l
	}
	assert.Equal(t, "board", layoutOf(board))
	assert.Equal(t, "list", layoutOf(list))
	for layout, id := range newViews {
		assert.Equal(t, "list", layoutOf(id), "a %s view opens as list in Fase 2", layout)
	}
	assert.Error(t, exec(`UPDATE saved_views SET layout='gantt' WHERE id=$1`, board), "the old CHECK is back")

	flag := func(id uuid.UUID) bool {
		t.Helper()
		var b bool
		require.NoError(t, conn.QueryRow(ctx, `SELECT email_notifications FROM users WHERE id=$1`, id).Scan(&b))
		return b
	}
	assert.False(t, flag(on), "backfilled from the empty kinds")
	assert.True(t, flag(off), "backfilled from {commented}")
	assert.Zero(t, one(`SELECT count(*) FROM users WHERE email_notifications IS DISTINCT FROM (cardinality(email_notify_kinds) > 0)`))
	var nullable, def string
	require.NoError(t, conn.QueryRow(ctx, `SELECT is_nullable, column_default FROM information_schema.columns
		WHERE table_name='users' AND column_name='email_notifications'`).Scan(&nullable, &def))
	assert.Equal(t, "NO", nullable)
	assert.Equal(t, "true", def)
	assert.Equal(t, 1, one(`SELECT count(*) FROM pg_trigger WHERE tgname='users_email_notifications_sync'`))
	// The re-created trigger keeps the boolean in step for a Fase 1.1 image.
	require.NoError(t, exec(`UPDATE users SET email_notify_kinds='{assigned}', email_notifications=false WHERE id=$1`, on))
	assert.True(t, flag(on), "trigger present after down")
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color, email_notify_kinds)
		VALUES ($1, 'new@x.test', 'New', 'new', 'x', 'member', '#000', '{}')`, uuid.Must(uuid.NewV7())))
	var newFlag bool
	require.NoError(t, conn.QueryRow(ctx, `SELECT email_notifications FROM users WHERE email='new@x.test'`).Scan(&newFlag))
	assert.False(t, newFlag, "the trigger fires on insert too")
	require.NoError(t, exec(`DELETE FROM users WHERE email='new@x.test'`))

	// Up again.
	require.NoError(t, db.Migrate(url))
	assert.Equal(t, after, counts(), "up again keeps every row")
	assert.Equal(t, fase3Content, content(), "up again changes no task and no event")
	assert.Equal(t, []int{4, 4, 1}, []int{fase3Tables(), fase3Columns(), principalFn()})
	assert.Zero(t, one(`SELECT count(*) FROM api_tokens`)+one(`SELECT count(*) FROM webhooks`), "tokens and webhooks do not survive a down")
	assert.Equal(t, 1, one(`SELECT count(*) FROM work_items WHERE id = $1 AND import_ref IS NULL`, imported), "the task stays, its ref does not")
	assert.Zero(t, one(`SELECT count(*) FROM information_schema.columns WHERE table_name='users' AND column_name='email_notifications'`))
	require.NoError(t, exec(`UPDATE saved_views SET layout='gantt' WHERE id=$1`, list))

	// 0026 on its own: down to 0025 and up again keeps every row; the
	// candidate index is there iff the migration creates it.
	creates := upCreatesIndex(t, "migrations/0026_analytics_indexes.up.sql")
	index := func() int {
		t.Helper()
		return one(`SELECT count(*) FROM pg_indexes WHERE indexname = 'work_items_project_created_idx'`)
	}
	want := 0
	if creates {
		want = 1
	}
	assert.Equal(t, want, index(), "after up")
	require.NoError(t, db.MigrateTo(url, 25))
	assert.Equal(t, after, counts(), "0026 down keeps every row")
	assert.Zero(t, index(), "0026 down drops the index")
	require.NoError(t, db.MigrateTo(url, 26))
	assert.Equal(t, 26, one(`SELECT version FROM schema_migrations`))
	assert.Equal(t, after, counts(), "0026 up again keeps every row")
	assert.Equal(t, want, index(), "after up again")
	require.NoError(t, db.Migrate(url))
}

// upCreatesIndex reports whether the migration file, without its comments,
// has a CREATE INDEX statement.
func upCreatesIndex(t *testing.T, path string) bool {
	t.Helper()
	b, err := os.ReadFile(path)
	require.NoError(t, err)
	sql := regexp.MustCompile(`(?m)--.*$`).ReplaceAllString(string(b), "")
	return regexp.MustCompile(`(?i)\bCREATE\s+(UNIQUE\s+)?INDEX\b`).MatchString(sql)
}
