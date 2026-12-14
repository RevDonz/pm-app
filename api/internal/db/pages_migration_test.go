package db_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/testutil"
)

// sqlState returns err's SQLSTATE, or "" when err is not a Postgres error.
func sqlState(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code
	}
	return ""
}

// pagesFixture seeds a user, a project, a status and one item on a migrated
// database and returns their ids.
type pagesFixture struct{ user, project, item uuid.UUID }

func newPagesFixture(t *testing.T, pool *pgxpool.Pool) pagesFixture {
	t.Helper()
	ctx := context.Background()
	f := pagesFixture{user: uuid.Must(uuid.NewV7()), project: uuid.Must(uuid.NewV7()), item: uuid.Must(uuid.NewV7())}
	status := uuid.Must(uuid.NewV7())
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'p@x.test', 'P', 'p', 'x', 'admin', '#fff')`, []any{f.user}},
		{`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'PGS', 'Pages', $2)`, []any{f.project, f.user}},
		{`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'Backlog', 'backlog', 0, '#999')`, []any{status, f.project}},
		{`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
			VALUES ($1, $2, 1, 'task', 'Item', $3, 'none', 'a0', $4)`, []any{f.item, f.project, status, f.user}},
	} {
		_, err := pool.Exec(ctx, q.sql, q.args...)
		require.NoError(t, err)
	}
	return f
}

// insertPage inserts a live page with the given title and content_text.
func insertPage(t *testing.T, pool *pgxpool.Pool, f pagesFixture, title, text string) uuid.UUID {
	t.Helper()
	id := uuid.Must(uuid.NewV7())
	_, err := pool.Exec(context.Background(),
		`INSERT INTO pages (id, project_id, title, sort_key, content_text, created_by, updated_by) VALUES ($1, $2, $3, 'a0', $4, $5, $5)`,
		id, f.project, title, text, f.user)
	require.NoError(t, err)
	return id
}

// TestPagesMigrationOnLiveData applies 0027 over Fase 2 rows: every seeded
// row survives, notifications.item_id becomes nullable with page_id NULL on
// the old rows, a page notification can be written; down deletes only page
// notifications, restores item_id NOT NULL and drops the page tables; up
// runs again. (3c T24 adds the 0027 rows to TestFase3MigrationsOnLiveData,
// preflight X-2; this is the lane's own test.)
func TestPagesMigrationOnLiveData(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	// 0023 on this lane's base; 0026 once 3a's 0024–0026 are merged in (X-1).
	before := versionBefore(t, 27)
	require.NoError(t, db.MigrateTo(url, before))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	exec := func(q string, args ...any) error {
		_, err := conn.Exec(ctx, q, args...)
		return err
	}
	count := func(q string, args ...any) int {
		t.Helper()
		var n int
		require.NoError(t, conn.QueryRow(ctx, q, args...).Scan(&n))
		return n
	}
	itemIDNullable := func() string {
		t.Helper()
		var s string
		require.NoError(t, conn.QueryRow(ctx, `SELECT is_nullable FROM information_schema.columns
			WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name = 'item_id'`).Scan(&s))
		return s
	}

	u, p, s, it := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	nRead, nUnread, view := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, u))
	require.NoError(t, exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'PAG', 'P', $2)`, p, u))
	require.NoError(t, exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'Backlog', 'backlog', 0, '#999')`, s, p))
	require.NoError(t, exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
		VALUES ($1, $2, 1, 'task', 'Item', $3, 'none', 'a0', $4)`, it, p, s, u))
	require.NoError(t, exec(`INSERT INTO notifications (id, user_id, item_id, kind, actor_user_id, read_at) VALUES ($1, $2, $3, 'assigned', $2, now())`, nRead, u, it))
	require.NoError(t, exec(`INSERT INTO notifications (id, user_id, item_id, kind, actor_user_id) VALUES ($1, $2, $3, 'mentioned', $2)`, nUnread, u, it))
	require.NoError(t, exec(`INSERT INTO saved_views (id, project_id, scope, owner_user_id, name, filter, layout) VALUES ($1, $2, 'shared', $3, 'V', '{}', 'board')`, view, p, u))
	for seq := 1; seq <= 3; seq++ {
		require.NoError(t, exec(`INSERT INTO project_events (project_id, seq, type, entity_id, version, actor_user_id, payload) VALUES ($1, $2, 'item.updated', $3, $2, $4, '{}')`, p, seq, it, u))
	}
	seeded := func() {
		t.Helper()
		assert.Equal(t, 1, count(`SELECT count(*) FROM work_items WHERE id = $1`, it))
		assert.Equal(t, 1, count(`SELECT count(*) FROM notifications WHERE id = $1 AND item_id = $2 AND read_at IS NOT NULL`, nRead, it))
		assert.Equal(t, 1, count(`SELECT count(*) FROM notifications WHERE id = $1 AND item_id = $2 AND read_at IS NULL`, nUnread, it))
		assert.Equal(t, 1, count(`SELECT count(*) FROM saved_views WHERE id = $1`, view))
		assert.Equal(t, 3, count(`SELECT count(*) FROM project_events WHERE project_id = $1`, p))
	}
	assert.Equal(t, "NO", itemIDNullable())

	require.NoError(t, db.Migrate(url))
	seeded()
	assert.Equal(t, "YES", itemIDNullable())
	assert.Equal(t, 2, count(`SELECT count(*) FROM notifications WHERE page_id IS NULL`))
	indexes := []string{"pages_tree_idx", "pages_search_idx", "pages_title_trgm_idx", "pages_deleted_idx",
		"pages_delete_batch_idx", "pages_parent_idx", "page_revisions_page_idx", "page_revisions_created_idx",
		"collab_grants_page_idx", "collab_grants_session_idx", "notifications_page_idx", "notifications_page_mention_idx"}
	assert.Equal(t, len(indexes), count(`SELECT count(*) FROM pg_indexes WHERE indexname = ANY($1)`, indexes))

	assert.Equal(t, 1, count(`SELECT count(*) FROM pg_attribute WHERE attrelid = 'pages'::regclass AND attname = 'ydoc_state' AND attstorage = 'e'`), "STORAGE EXTERNAL")
	assert.Equal(t, 1, count(`SELECT count(*) FROM pg_class c JOIN pg_class tt ON tt.oid = c.reltoastrelid WHERE c.oid = 'pages'::regclass
		AND c.reloptions = '{autovacuum_vacuum_scale_factor=0.02}' AND tt.reloptions = '{autovacuum_vacuum_scale_factor=0.02}'`))
	assert.Equal(t, 4, count(`SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND (table_name, column_name) IN
		(('pages', 'last_content_event_at'), ('pages', 'last_hourly_revision_at'), ('pages', 'last_shrink_revision_at'), ('page_revisions', 'shrink'))`))

	page, pn := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	require.NoError(t, exec(`INSERT INTO pages (id, project_id, title, sort_key, created_by) VALUES ($1, $2, 'Rapat', 'a0', $3)`, page, p, u))
	require.NoError(t, exec(`INSERT INTO notifications (id, user_id, page_id, kind, actor_user_id) VALUES ($1, $2, $3, 'page_mentioned', $2)`, pn, u, page))
	// Down must also cope with populated page tables.
	require.NoError(t, exec(`INSERT INTO pages (id, project_id, parent_id, title, sort_key) VALUES ($1, $2, $3, 'Anak', 'a0')`, uuid.Must(uuid.NewV7()), p, page))
	require.NoError(t, exec(`INSERT INTO page_revisions (id, page_id, project_id, content_text, editor_ids, created_at) VALUES ($1, $2, $3, 'lama', ARRAY[$4::uuid], now())`, uuid.Must(uuid.NewV7()), page, p, u))
	require.NoError(t, exec(`INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at) VALUES ($1, $2, $3, $4, $5, 'write', now() + interval '12 hours')`, uuid.Must(uuid.NewV7()), page, p, u, uuid.Must(uuid.NewV7())))
	require.NoError(t, exec(`INSERT INTO page_mention_log (page_id, user_id, notified_at, emailed_at) VALUES ($1, $2, now(), now())`, page, u))

	// Down: page notifications go, item notifications stay, item_id is NOT NULL again.
	require.NoError(t, db.MigrateTo(url, before))
	seeded()
	assert.Equal(t, 0, count(`SELECT count(*) FROM notifications WHERE id = $1`, pn))
	assert.Equal(t, 2, count(`SELECT count(*) FROM notifications`))
	assert.Equal(t, "NO", itemIDNullable())
	assert.Error(t, exec(`SELECT page_id FROM notifications`))
	for _, tbl := range []string{"pages", "page_revisions", "page_mention_log", "collab_grants"} {
		assert.Equal(t, 0, count(`SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename = $1`, tbl), tbl)
	}
	assert.Equal(t, 0, count(`SELECT count(*) FROM pg_indexes WHERE indexname = ANY($1)`, indexes))

	require.NoError(t, db.Migrate(url))
	seeded()
	assert.Equal(t, "YES", itemIDNullable())
}

// TestNotificationTargetCheck: a notification targets exactly one of an item
// or a page.
func TestNotificationTargetCheck(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newPagesFixture(t, pool)
	page := insertPage(t, pool, f, "Halaman", "")
	ins := func(item, page any) error {
		_, err := pool.Exec(context.Background(),
			`INSERT INTO notifications (id, user_id, item_id, page_id, kind) VALUES ($1, $2, $3, $4, 'page_mentioned')`,
			uuid.Must(uuid.NewV7()), f.user, item, page)
		return err
	}
	assert.Equal(t, "23514", sqlState(ins(nil, nil)), "no target")
	assert.Equal(t, "23514", sqlState(ins(f.item, page)), "two targets")
	assert.NoError(t, ins(f.item, nil))
	assert.NoError(t, ins(nil, page))
}

// TestPageDeleteCascades: purging a page removes its notifications,
// revisions, grants and mention-log rows, and detaches (not deletes) its
// sub-pages, whose parent lookup is served by pages_parent_idx.
func TestPageDeleteCascades(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	f := newPagesFixture(t, pool)
	parent := insertPage(t, pool, f, "Induk", "")
	child := uuid.Must(uuid.NewV7())
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO pages (id, project_id, parent_id, title, sort_key) VALUES ($1, $2, $3, 'Anak', 'a0')`, []any{child, f.project, parent}},
		{`INSERT INTO notifications (id, user_id, page_id, kind, actor_user_id) VALUES ($1, $2, $3, 'page_mentioned', $2)`, []any{uuid.Must(uuid.NewV7()), f.user, parent}},
		{`INSERT INTO notifications (id, user_id, item_id, kind) VALUES ($1, $2, $3, 'assigned')`, []any{uuid.Must(uuid.NewV7()), f.user, f.item}},
		{`INSERT INTO page_revisions (id, page_id, project_id, created_at) VALUES ($1, $2, $3, now())`, []any{uuid.Must(uuid.NewV7()), parent, f.project}},
		{`INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at) VALUES ($1, $2, $3, $4, $5, 'read', now() + interval '1 hour')`, []any{uuid.Must(uuid.NewV7()), parent, f.project, f.user, uuid.Must(uuid.NewV7())}},
		{`INSERT INTO page_mention_log (page_id, user_id, notified_at) VALUES ($1, $2, now())`, []any{parent, f.user}},
		{`DELETE FROM pages WHERE id = $1`, []any{parent}},
	} {
		_, err := pool.Exec(ctx, q.sql, q.args...)
		require.NoError(t, err, q.sql)
	}
	for _, tbl := range []string{"page_revisions", "collab_grants", "page_mention_log"} {
		var n int
		require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM `+tbl).Scan(&n))
		assert.Zero(t, n, tbl)
	}
	var pageNotes, itemNotes int
	require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FILTER (WHERE page_id IS NOT NULL), count(*) FILTER (WHERE item_id IS NOT NULL) FROM notifications`).Scan(&pageNotes, &itemNotes))
	assert.Zero(t, pageNotes)
	assert.Equal(t, 1, itemNotes)
	var parentOfChild *uuid.UUID
	require.NoError(t, pool.QueryRow(ctx, `SELECT parent_id FROM pages WHERE id = $1`, child).Scan(&parentOfChild))
	assert.Nil(t, parentOfChild, "a sub-page survives its parent's purge, detached")
}

// TestPageParentNotSelf: a page cannot be its own parent.
func TestPageParentNotSelf(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newPagesFixture(t, pool)
	id := insertPage(t, pool, f, "Halaman", "")
	_, err := pool.Exec(context.Background(), `UPDATE pages SET parent_id = id WHERE id = $1`, id)
	var pgErr *pgconn.PgError
	require.ErrorAs(t, err, &pgErr)
	assert.Equal(t, "23514", pgErr.Code)
	assert.Equal(t, "pages_parent_not_self", pgErr.ConstraintName)
}

// TestPageTitleCheck: the title CHECK counts characters, not bytes (P10).
func TestPageTitleCheck(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newPagesFixture(t, pool)
	_, err := pool.Exec(context.Background(),
		`INSERT INTO pages (id, project_id, title, sort_key) VALUES ($1, $2, $3, 'a0')`,
		uuid.Must(uuid.NewV7()), f.project, strings.Repeat("a", 201))
	assert.Equal(t, "23514", sqlState(err))
	insertPage(t, pool, f, strings.Repeat("é", 200), "")
}

// TestPageSearchVecWeights: the title is indexed with 'simple' at weight A,
// the content with 'indonesian' (stemmed) at weight C.
func TestPageSearchVecWeights(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newPagesFixture(t, pool)
	id := insertPage(t, pool, f, "Rapat Mingguan", "pekerjaan diperbaiki")
	var titleHit, contentHit bool
	var titleRank, contentRank float32
	require.NoError(t, pool.QueryRow(context.Background(), `SELECT
			search_vec @@ to_tsquery('simple', 'rapat'), search_vec @@ to_tsquery('indonesian', 'perbaiki'),
			ts_rank(search_vec, to_tsquery('simple', 'rapat')), ts_rank(search_vec, to_tsquery('indonesian', 'perbaiki'))
		FROM pages WHERE id = $1`, id).Scan(&titleHit, &contentHit, &titleRank, &contentRank))
	assert.True(t, titleHit)
	assert.True(t, contentHit, "'diperbaiki' stems like 'perbaiki'")
	assert.Greater(t, titleRank, contentRank)
}

// TestPageSearchVecStopsAt128KiB: left(content_text, 131072) bounds what the
// generated column indexes, behind the Go limit (G70).
func TestPageSearchVecStopsAt128KiB(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newPagesFixture(t, pool)
	id := insertPage(t, pool, f, "Panjang", strings.Repeat("a ", 65536)+"zebra")
	var hit bool
	require.NoError(t, pool.QueryRow(context.Background(),
		`SELECT search_vec @@ to_tsquery('indonesian', 'zebra') FROM pages WHERE id = $1`, id).Scan(&hit))
	assert.False(t, hit, "text past 131072 characters is not indexed")
}

// TestCollabGrantUniquePerSession: one grant per (page, user, session);
// collab-token upserts on it and refreshes the mode (P4).
func TestCollabGrantUniquePerSession(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	f := newPagesFixture(t, pool)
	page := insertPage(t, pool, f, "Halaman", "")
	session := uuid.Must(uuid.NewV7())
	expires := time.Now().Add(12 * time.Hour)
	ins := `INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`
	_, err := pool.Exec(ctx, ins, uuid.Must(uuid.NewV7()), page, f.project, f.user, session, "read", expires)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, ins, uuid.Must(uuid.NewV7()), page, f.project, f.user, session, "write", expires)
	assert.Equal(t, "23505", sqlState(err))

	_, err = pool.Exec(ctx, ins+` ON CONFLICT (page_id, user_id, session_id) DO UPDATE SET mode = EXCLUDED.mode, expires_at = EXCLUDED.expires_at`,
		uuid.Must(uuid.NewV7()), page, f.project, f.user, session, "write", expires)
	require.NoError(t, err)
	var mode string
	var n int
	require.NoError(t, pool.QueryRow(ctx, `SELECT max(mode), count(*) FROM collab_grants WHERE page_id = $1`, page).Scan(&mode, &n))
	assert.Equal(t, "write", mode)
	assert.Equal(t, 1, n)

	_, err = pool.Exec(ctx, ins, uuid.Must(uuid.NewV7()), page, f.project, f.user, uuid.Must(uuid.NewV7()), "admin", expires)
	assert.Equal(t, "23514", sqlState(err), "mode is read or write")
}
