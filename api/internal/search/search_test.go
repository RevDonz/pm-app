package search_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/search"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

// ---------------------------------------------------------------- helpers

type env struct {
	t      *testing.T
	pool   *pgxpool.Pool
	h      http.Handler
	sess   *auth.Sessions
	admin  uuid.UUID
	c      *http.Cookie // the admin's session
	status map[uuid.UUID]uuid.UUID
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool, sess: auth.NewSessions(pool), status: map[uuid.UUID]uuid.UUID{}}
	e.h = server.New(server.Deps{Pool: pool, BaseURL: baseURL,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}})
	e.admin = e.user("admin", "admin")
	e.c = e.cookie(e.admin)
	return e
}

func newID() uuid.UUID { return uuid.Must(uuid.NewV7()) }

func (e *env) exec(sql string, args ...any) {
	e.t.Helper()
	_, err := e.pool.Exec(context.Background(), sql, args...)
	require.NoError(e.t, err, sql)
}

func (e *env) user(handle, role string) uuid.UUID {
	e.t.Helper()
	u := newID()
	e.exec(`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
	        VALUES ($1, $2, $3, $3, 'x', $4, '#000')`, u, handle+"@s.test", handle, role)
	return u
}

func (e *env) cookie(user uuid.UUID) *http.Cookie {
	e.t.Helper()
	raw, err := e.sess.Create(context.Background(), user)
	require.NoError(e.t, err)
	return &http.Cookie{Name: "pm_session", Value: raw}
}

// project creates a project (with one To Do status) whose members are the
// admin and members.
func (e *env) project(key string, private bool, members ...uuid.UUID) uuid.UUID {
	e.t.Helper()
	p := newID()
	e.exec(`INSERT INTO projects (id, key, name, emoji, is_private, created_by) VALUES ($1, $2, $3, '📦', $4, $5)`,
		p, key, "Proyek "+key, private, e.admin)
	for _, u := range append([]uuid.UUID{e.admin}, members...) {
		e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, p, u)
	}
	e.ensureStatus(p)
	return p
}

func (e *env) ensureStatus(p uuid.UUID) uuid.UUID {
	if s, ok := e.status[p]; ok {
		return s
	}
	s := newID()
	e.exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'To Do', 'unstarted', 1, '#000')`, s, p)
	e.status[p] = s
	return s
}

// item inserts item number n of project p; set is extra SQL assignments
// applied afterwards (e.g. "archived_at = now()").
func (e *env) item(p uuid.UUID, n int, title, desc, set string) uuid.UUID {
	e.t.Helper()
	id := newID()
	e.exec(`INSERT INTO work_items (id, project_id, number, type, title, description_text, status_id, sort_key, created_by)
	        VALUES ($1, $2, $3, 'task', $4, $5, $6, $7, $8)`,
		id, p, n, title, desc, e.ensureStatus(p), fmt.Sprintf("a%06d", n), e.admin)
	if set != "" {
		e.exec(`UPDATE work_items SET `+set+` WHERE id = $1`, id)
	}
	return id
}

func (e *env) comment(item uuid.UUID, body string) uuid.UUID {
	e.t.Helper()
	id := newID()
	e.exec(`INSERT INTO comments (id, item_id, kind, author_user_id, body_text) VALUES ($1, $2, 'member', $3, $4)`,
		id, item, e.admin, body)
	return id
}

func (e *env) get(c *http.Cookie, path string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("GET", path, nil)
	req.Header.Set("Origin", baseURL)
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

type segment struct {
	Text string `json:"text"`
	Hit  bool   `json:"hit"`
}

type result struct {
	Item struct {
		ID          uuid.UUID `json:"id"`
		ProjectID   uuid.UUID `json:"project_id"`
		Key         string    `json:"key"`
		Number      int       `json:"number"`
		Title       string    `json:"title"`
		IntakeState *string   `json:"intake_state"`
	} `json:"item"`
	Project struct {
		ID    uuid.UUID `json:"id"`
		Key   string    `json:"key"`
		Name  string    `json:"name"`
		Emoji string    `json:"emoji"`
	} `json:"project"`
	Match   string    `json:"match"`
	Snippet []segment `json:"snippet"`
}

type searchResp struct {
	Results []result `json:"results"`
}

// search calls GET /api/search with the given query parameters and requires 200.
func (e *env) search(c *http.Cookie, params url.Values) []result {
	e.t.Helper()
	rec := e.get(c, "/api/search?"+params.Encode())
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var out searchResp
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out), rec.Body.String())
	require.NotNil(e.t, out.Results, "results is an array, never null: %s", rec.Body.String())
	return out.Results
}

func (e *env) q(c *http.Cookie, q string, kv ...string) []result {
	e.t.Helper()
	v := url.Values{"q": {q}}
	for i := 0; i+1 < len(kv); i += 2 {
		v.Set(kv[i], kv[i+1])
	}
	return e.search(c, v)
}

func keys(rs []result) []string {
	out := make([]string, len(rs))
	for i, r := range rs {
		out[i] = r.Item.Key
	}
	return out
}

func sortedKeys(rs []result) []string {
	out := keys(rs)
	sort.Strings(out)
	return out
}

type apiErr struct{ Code, Message string }

func errOf(t *testing.T, rec *httptest.ResponseRecorder) apiErr {
	t.Helper()
	var b struct {
		Error apiErr `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error
}

// ---------------------------------------------------------------- migration

func TestIndonesianConfigAndTrigramAvailable(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	var cfg string
	require.NoError(t, pool.QueryRow(ctx, `SELECT cfgname FROM pg_ts_config WHERE cfgname = 'indonesian'`).Scan(&cfg))
	assert.Equal(t, "indonesian", cfg)
	var ext string
	require.NoError(t, pool.QueryRow(ctx, `SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'`).Scan(&ext))
	assert.Equal(t, "pg_trgm", ext)
	var vec string
	require.NoError(t, pool.QueryRow(ctx, `SELECT to_tsvector('indonesian','pekerjaan diperbaiki menyelesaikan')::text`).Scan(&vec))
	assert.Equal(t, "'baik':2 'kerja':1 'selesai':3", vec)
	for _, idx := range []string{"work_items_search_idx", "comments_search_idx", "work_items_title_trgm_idx"} {
		var n int
		require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE indexname = $1`, idx).Scan(&n))
		assert.Equal(t, 1, n, idx)
	}
}

// versionBefore is the highest migration number below v.
func versionBefore(t *testing.T, v uint) uint {
	t.Helper()
	entries, err := os.ReadDir("../db/migrations")
	require.NoError(t, err)
	re := regexp.MustCompile(`^(\d+)_.*\.up\.sql$`)
	var best uint
	for _, e := range entries {
		m := re.FindStringSubmatch(e.Name())
		if m == nil {
			continue
		}
		n, err := strconv.ParseUint(m[1], 10, 32)
		require.NoError(t, err)
		if uint(n) < v && uint(n) > best {
			best = uint(n)
		}
	}
	require.NotZero(t, best)
	return best
}

// TestSearchMigrationOnLiveDataAndExtensionGuard applies 0022 over existing
// rows (the generated columns are filled), then down/up: down drops pg_trgm
// only when 0022 created it (ruling F15).
func TestSearchMigrationOnLiveDataAndExtensionGuard(t *testing.T) {
	before := versionBefore(t, 22)
	ctx := context.Background()
	hasTrgm := func(conn *pgx.Conn) bool {
		var n int
		require.NoError(t, conn.QueryRow(ctx, `SELECT count(*) FROM pg_extension WHERE extname = 'pg_trgm'`).Scan(&n))
		return n == 1
	}
	hasCol := func(conn *pgx.Conn, table string) bool {
		var n int
		require.NoError(t, conn.QueryRow(ctx,
			`SELECT count(*) FROM information_schema.columns WHERE table_name = $1 AND column_name = 'search_vec'`, table).Scan(&n))
		return n == 1
	}

	t.Run("created by 0022", func(t *testing.T) {
		u := testutil.NewEmptyDBURL(t)
		require.NoError(t, db.MigrateTo(u, before))
		conn, err := pgx.Connect(ctx, u)
		require.NoError(t, err)
		defer conn.Close(ctx)
		usr, p, s, it, cm := newID(), newID(), newID(), newID(), newID()
		for _, q := range []struct {
			sql  string
			args []any
		}{
			{`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color) VALUES ($1, 'u@x.test', 'U', 'u', 'x', 'admin', '#fff')`, []any{usr}},
			{`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'BIL', 'B', $2)`, []any{p, usr}},
			{`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, 'To Do', 'unstarted', 0, '#999')`, []any{s, p}},
			{`INSERT INTO work_items (id, project_id, number, type, title, description_text, status_id, sort_key, created_by)
			  VALUES ($1, $2, 1, 'task', 'Login gagal', 'Pekerjaan diperbaiki', $3, 'a0', $4)`, []any{it, p, s, usr}},
			{`INSERT INTO comments (id, item_id, kind, body_text) VALUES ($1, $2, 'system', 'menyelesaikan')`, []any{cm, it}},
		} {
			_, err := conn.Exec(ctx, q.sql, q.args...)
			require.NoError(t, err)
		}
		require.False(t, hasTrgm(conn))

		require.NoError(t, db.Migrate(u))
		require.True(t, hasTrgm(conn))
		var wv, cv string
		require.NoError(t, conn.QueryRow(ctx, `SELECT search_vec::text FROM work_items WHERE id = $1`, it).Scan(&wv))
		assert.Equal(t, "'baik':4C 'gagal':2A 'kerja':3C 'login':1A", wv)
		require.NoError(t, conn.QueryRow(ctx, `SELECT search_vec::text FROM comments WHERE id = $1`, cm).Scan(&cv))
		assert.Equal(t, "'selesai':1", cv)

		require.NoError(t, db.MigrateTo(u, before))
		assert.False(t, hasTrgm(conn), "down drops the extension it created")
		assert.False(t, hasCol(conn, "work_items"))
		assert.False(t, hasCol(conn, "comments"))
		var title string
		require.NoError(t, conn.QueryRow(ctx, `SELECT title FROM work_items WHERE id = $1`, it).Scan(&title))
		assert.Equal(t, "Login gagal", title, "rows survive down")
		require.NoError(t, db.Migrate(u), "up again")
		assert.True(t, hasCol(conn, "work_items"))
	})

	t.Run("pre-existing extension survives down", func(t *testing.T) {
		u := testutil.NewEmptyDBURL(t)
		require.NoError(t, db.MigrateTo(u, before))
		conn, err := pgx.Connect(ctx, u)
		require.NoError(t, err)
		defer conn.Close(ctx)
		_, err = conn.Exec(ctx, `CREATE EXTENSION pg_trgm`)
		require.NoError(t, err)
		require.NoError(t, db.Migrate(u))
		require.NoError(t, db.MigrateTo(u, before))
		assert.True(t, hasTrgm(conn), "an extension 0022 did not create is kept")
		assert.False(t, hasCol(conn, "work_items"))
		require.NoError(t, db.Migrate(u))
	})
}

// ---------------------------------------------------------------- pure functions

func TestBuildPrefixQuery(t *testing.T) {
	for in, want := range map[string]string{
		"login gagal":   "login & gagal:*",
		"a&b|c:*":       "a & b & c:*",
		"BIL-142":       "BIL & 142:*",
		"!!!":           "",
		"":              "",
		"  naïve  café": "naïve & café:*",
		"(foo":          "foo:*",
		"'; DROP--":     "DROP:*",
		"🙂":             "",
	} {
		assert.Equal(t, want, search.BuildPrefixQuery(in), "%q", in)
	}
}

func TestSplitSnippet(t *testing.T) {
	assert.Equal(t, []search.Segment{{Text: "Pekerjaan ", Hit: false}, {Text: "diperbaiki", Hit: true}, {Text: " kemarin", Hit: false}},
		search.SplitSnippet("Pekerjaan \u0001diperbaiki\u0002 kemarin"))
	assert.Equal(t, []search.Segment{{Text: "a", Hit: true}, {Text: " ", Hit: false}, {Text: "b", Hit: true}},
		search.SplitSnippet("\u0001a\u0002 \u0001b\u0002"))
	assert.Equal(t, []search.Segment{{Text: "x ", Hit: false}, {Text: "y", Hit: true}},
		search.SplitSnippet("x \u0001y"), "an unclosed marker runs to the end")
	assert.Equal(t, []search.Segment{{Text: "xy", Hit: false}}, search.SplitSnippet("x\u0002y"), "a stray close is dropped")
	assert.Nil(t, search.SplitSnippet(""))
}

// ---------------------------------------------------------------- visibility

func visEnv(t *testing.T) (*env, testutil.VisFixture) {
	e := newEnv(t)
	return e, testutil.NewVisFixture(t, e.pool)
}

func TestSearchVisibilityMatrix(t *testing.T) {
	e, f := visEnv(t)
	for _, p := range f.Projects() {
		e.item(p, 1, "rahasia aktif", "", "")
		e.item(p, 2, "rahasia arsip", "", "archived_at = now()")
		e.item(p, 3, "rahasia intake", "", "intake_state = 'pending'")
		it := e.item(p, 4, "biasa saja", "laporan rahasia di deskripsi", "")
		e.comment(it, "rahasia komentar")
	}
	queries := map[string][]string{
		"active":   {"rahasia", "rahas", "1", "4", "komentar", "deskripsi", "ahasi"},
		"archived": {"rahasia", "2", "arsip"},
		"intake":   {"rahasia", "3", "intake"},
	}
	for _, user := range f.Users() {
		c := e.cookie(user)
		want := map[uuid.UUID]bool{}
		for _, p := range f.Projects() {
			if f.Expect(user, p) {
				want[p] = true
			}
		}
		for scope, qs := range queries {
			for _, q := range qs {
				got := map[uuid.UUID]bool{}
				for _, r := range e.q(c, q, "scope", scope) {
					got[r.Item.ProjectID] = true
					assert.Equal(t, r.Item.ProjectID, r.Project.ID)
				}
				assert.Equal(t, want, got, "user %s scope %s q %q", user, scope, q)
				// project_id only narrows: an invisible project yields nothing.
				for _, p := range f.Projects() {
					rs := e.q(c, q, "scope", scope, "project_id", p.String())
					if !f.Expect(user, p) {
						assert.Empty(t, rs, "user %s project %s q %q", user, p, q)
					}
					for _, r := range rs {
						assert.Equal(t, p, r.Item.ProjectID)
					}
				}
			}
		}
	}
}

func TestSearchCommentSnippetVisibility(t *testing.T) {
	e, f := visEnv(t)
	it := e.item(f.Private, 1, "biasa", "", "")
	e.comment(it, "kata sandi bocor")
	for _, user := range []uuid.UUID{f.NonMember, f.AdminNonMember, f.Removed} {
		c := e.cookie(user)
		for _, q := range []string{"sandi", "bocor", "kata sandi", "sand"} {
			rec := e.get(c, "/api/search?"+url.Values{"q": {q}}.Encode())
			require.Equal(t, 200, rec.Code)
			assert.JSONEq(t, `{"results":[],"pages":[]}`, rec.Body.String(), "user %s q %q", user, q)
			assert.NotContains(t, rec.Body.String(), "bocor")
		}
	}
	rs := e.q(e.cookie(f.Member), "sandi")
	require.Len(t, rs, 1)
	assert.Equal(t, "comment", rs[0].Match)
	assert.Contains(t, rs[0].Snippet, segment{Text: "sandi", Hit: true})
}

func TestSearchPlanInlinesVisibility(t *testing.T) {
	e := newEnv(t)
	for _, q := range []string{"login gagal", "BIL-142", "142"} {
		plan := testutil.Explain(t, e.pool, search.SearchSQL, search.SearchArgs(e.admin, q, nil)...)
		testutil.RequireInlinedVisibility(t, plan)
	}
	pid := newID()
	plan := testutil.Explain(t, e.pool, search.SearchSQL, search.SearchArgs(e.admin, "login", &pid)...)
	testutil.RequireInlinedVisibility(t, plan)
	plan = testutil.Explain(t, e.pool, search.LookupSQL, search.LookupArgs(e.admin, "BIL-142")...)
	testutil.RequireInlinedVisibility(t, plan)
}

// TestSearchAndLookupPlansInlinePrincipal: the search and lookup SQL run on
// pm_principal_project_ids, inlined for a session (no api_tokens in the plan:
// the NULL token folds away) and for a token (with api_tokens, evaluated once
// per query, not per project row).
func TestSearchAndLookupPlansInlinePrincipal(t *testing.T) {
	e := newEnv(t)
	require.Contains(t, search.SearchSQL, "pm_principal_project_ids")
	require.Contains(t, search.LookupSQL, "pm_principal_project_ids")
	require.NotContains(t, search.SearchSQL, "pm_visible_project_ids")
	require.NotContains(t, search.LookupSQL, "pm_visible_project_ids")
	session := auth.User{ID: e.admin}
	tok := auth.User{ID: e.admin, Role: "member", Token: &auth.TokenGrant{ID: newID(), Scope: auth.ScopeRead}}
	for name, p := range map[string]auth.User{"session": session, "token": tok} {
		plans := map[string]string{}
		for _, q := range []string{"login gagal", "BIL-142", "142"} {
			plans["search "+q] = testutil.Explain(t, e.pool, search.SearchSQL, search.SearchArgsFor(p, q, nil)...)
		}
		plans["lookup"] = testutil.Explain(t, e.pool, search.LookupSQL, search.LookupArgsFor(p, "BIL-142")...)
		for what, plan := range plans {
			testutil.RequireInlinedVisibility(t, plan)
			reads := strings.Contains(plan, "api_tokens")
			assert.Equal(t, p.Token != nil, reads, "%s %s: api_tokens in plan = %v\n%s", name, what, reads, plan)
			if p.Token != nil {
				// the correlated form probed api_token_projects by project, per row
				assert.NotContains(t, plan, "api_token_projects_project_idx", "%s %s: token branch correlated per project\n%s", name, what, plan)
			}
		}
	}
}

// TestSearchPlanUsesIndexes: on enough rows every matcher reads its index
// (UNION ALL branches, not one OR that forces a sequential scan).
func TestSearchPlanUsesIndexes(t *testing.T) {
	e := newEnv(t)
	p := e.project("PERF", false)
	e.exec(`INSERT INTO work_items (id, project_id, number, type, title, description_text, status_id, sort_key, created_by)
	        SELECT gen_random_uuid(), $1, g, 'task', 'judul nomor ' || g, 'deskripsi panjang ' || md5(g::text), $2, 'a' || g, $3
	        FROM generate_series(1, 3000) g`, p, e.ensureStatus(p), e.admin)
	e.exec(`INSERT INTO comments (id, item_id, kind, body_text)
	        SELECT gen_random_uuid(), id, 'system', 'komentar ' || md5(number::text) FROM work_items`)
	e.exec(`VACUUM ANALYZE work_items`)
	e.exec(`VACUUM ANALYZE comments`)
	plan := testutil.Explain(t, e.pool, search.SearchSQL, search.SearchArgs(e.admin, "zzqx unik", nil)...)
	for _, idx := range []string{"work_items_search_idx", "comments_search_idx", "work_items_title_trgm_idx"} {
		assert.Contains(t, plan, idx, plan)
	}
	plan = testutil.Explain(t, e.pool, search.SearchSQL, search.SearchArgs(e.admin, "PERF-7", nil)...)
	assert.Contains(t, plan, "work_items_project_id_number_key", plan)
}

// ---------------------------------------------------------------- matching

func TestSearchKeyExact(t *testing.T) {
	e := newEnv(t)
	tk := e.project("TK", false)
	uk := e.project("UK", false)
	other := e.user("other", "member")
	hidden := newID()
	e.exec(`INSERT INTO projects (id, key, name, is_private, created_by) VALUES ($1, 'HID', 'H', true, $2)`, hidden, other)
	for _, p := range []uuid.UUID{tk, uk, hidden} {
		for n := 1; n <= 3; n++ {
			e.item(p, n, fmt.Sprintf("tugas %d", n), "", "")
		}
	}
	e.item(tk, 12, "dua belas", "", "")

	for _, q := range []string{"TK-2", "tk-2"} {
		rs := e.q(e.c, q)
		require.NotEmpty(t, rs, q)
		assert.Equal(t, "TK-2", rs[0].Item.Key)
		assert.Equal(t, "key", rs[0].Match)
		assert.Equal(t, "TK", rs[0].Project.Key)
		assert.Equal(t, "Proyek TK", rs[0].Project.Name)
		assert.Equal(t, "📦", rs[0].Project.Emoji)
	}
	rs := e.q(e.c, "2")
	assert.Equal(t, []string{"TK-2", "UK-2"}, sortedKeys(rs), "number 2 in every visible project, never HID-2 or TK-12")
	for _, r := range rs {
		assert.Equal(t, "key", r.Match)
	}
	rs = e.q(e.c, "2", "project_id", uk.String())
	assert.Equal(t, []string{"UK-2"}, keys(rs))
	assert.Empty(t, e.q(e.c, "HID-2"), "a key of an invisible project")
	assert.Empty(t, e.q(e.c, "TK-99999999999"), "out-of-range number is no key")
}

func TestSearchScopes(t *testing.T) {
	e := newEnv(t)
	p := e.project("SC", false)
	q := e.project("SQ", false)
	e.item(p, 1, "alpha aktif", "", "")
	e.item(p, 2, "alpha arsip", "", "archived_at = now()")
	e.item(p, 3, "alpha pending", "", "intake_state = 'pending'")
	e.item(p, 4, "alpha snoozed", "", "intake_state = 'snoozed', intake_snoozed_until = '2030-01-01'")
	e.item(p, 5, "alpha declined", "", "intake_state = 'declined', intake_declined_at = now()")
	e.item(p, 6, "alpha accepted", "", "intake_state = 'accepted'")
	e.item(p, 7, "alpha hapus", "", "deleted_at = now()")
	e.item(p, 8, "alpha arsip hapus", "", "archived_at = now(), deleted_at = now()")
	e.item(q, 1, "alpha proyek arsip", "", "")
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, q)

	assert.Equal(t, []string{"SC-1", "SC-6"}, sortedKeys(e.q(e.c, "alpha")), "active is the default")
	assert.Equal(t, []string{"SC-1", "SC-6"}, sortedKeys(e.q(e.c, "alpha", "scope", "active")))
	assert.Equal(t, []string{"SC-2", "SQ-1"}, sortedKeys(e.q(e.c, "alpha", "scope", "archived")))
	assert.Equal(t, []string{"SC-3", "SC-4", "SC-5"}, sortedKeys(e.q(e.c, "alpha", "scope", "intake")))
	// Keys obey the scope too.
	assert.Empty(t, e.q(e.c, "SC-2"))
	assert.Equal(t, []string{"SC-2"}, keys(e.q(e.c, "SC-2", "scope", "archived")))
	assert.Empty(t, e.q(e.c, "SC-7", "scope", "archived"))
	assert.Empty(t, e.q(e.c, "SC-7"))

	rec := e.get(e.c, "/api/search?q=alpha&scope=deleted")
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_scope", errOf(t, rec).Code)
}

func TestSearchRanking(t *testing.T) {
	e := newEnv(t)
	p := e.project("RK", false)
	e.item(p, 1, "pertama", "", "updated_at = now() - interval '9 day'")
	e.item(p, 2, "rk-1 awalan judul", "", "updated_at = now() - interval '8 day'")
	e.item(p, 3, "lain", "rk 1 rk 1 rk 1 rk 1", "updated_at = now() - interval '7 day'")
	e.item(p, 4, "lain juga", "rk lalu jauh sekali kata kata kata kata 1", "updated_at = now() - interval '1 day'")
	e.item(p, 10, "tidak cocok", "", "")
	rs := e.q(e.c, "rk-1")
	assert.Equal(t, []string{"RK-1", "RK-2", "RK-3", "RK-4"}, keys(rs))
	require.Len(t, rs, 4)
	assert.Equal(t, []string{"key", "title", "description", "description"},
		[]string{rs[0].Match, rs[1].Match, rs[2].Match, rs[3].Match})

	// Title prefix beats a mid-title match; equal rank falls back to updated_at.
	e.item(p, 20, "rencana besar", "", "updated_at = now() - interval '5 day'")
	e.item(p, 21, "sebuah rencana", "", "updated_at = now()")
	e.item(p, 22, "rencana kecil", "", "updated_at = now() - interval '2 day'")
	assert.Equal(t, []string{"RK-22", "RK-20", "RK-21"}, keys(e.q(e.c, "rencana")))
}

func TestSearchSnippetSegments(t *testing.T) {
	e := newEnv(t)
	p := e.project("SN", false)
	e.item(p, 1, "tugas", "Pekerjaan diperbaiki kemarin", "")
	rec := e.get(e.c, "/api/search?q=perbaiki")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.NotContains(t, rec.Body.String(), "<")
	var out searchResp
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	require.Len(t, out.Results, 1)
	assert.Equal(t, "description", out.Results[0].Match)
	assert.Equal(t, []segment{{"Pekerjaan ", false}, {"diperbaiki", true}, {" kemarin", false}}, out.Results[0].Snippet)

	// Key and title matches carry no snippet; markers in the text never leak.
	e.item(p, 2, "judul unik", "teks \u0001aneh\u0002 di sini", "")
	rs := e.q(e.c, "judul")
	require.Len(t, rs, 1)
	assert.Equal(t, "title", rs[0].Match)
	assert.Nil(t, rs[0].Snippet)
	rs = e.q(e.c, "aneh")
	require.Len(t, rs, 1)
	for _, s := range rs[0].Snippet {
		assert.NotContains(t, s.Text, "\u0001")
		assert.NotContains(t, s.Text, "\u0002")
	}
	assert.Contains(t, rs[0].Snippet, segment{"aneh", true})
}

func TestSearchQueryLength(t *testing.T) {
	e := newEnv(t)
	p := e.project("QL", false)
	for n := 1; n <= 60; n++ {
		e.item(p, n, fmt.Sprintf("massal %d", n), "", "")
	}
	for _, bad := range []string{"/api/search?q=" + strings.Repeat("a", 201), "/api/search?q=" + url.QueryEscape("   "), "/api/search", "/api/search?q="} {
		rec := e.get(e.c, bad)
		require.Equal(t, 422, rec.Code, bad)
		assert.Equal(t, "invalid_query", errOf(t, rec).Code)
	}
	rec := e.get(e.c, "/api/search?q="+strings.Repeat("a", 201))
	assert.Equal(t, apiErr{"invalid_query", "Kata kunci terlalu panjang."}, errOf(t, rec))
	assert.Equal(t, 200, e.get(e.c, "/api/search?q="+strings.Repeat("é", 200)).Code, "200 characters, not bytes")
	assert.Equal(t, 200, e.get(e.c, "/api/search?q="+url.QueryEscape("  "+strings.Repeat("a", 200)+"  ")).Code, "trimmed first")

	assert.Len(t, e.q(e.c, "massal"), 20, "default limit")
	assert.Len(t, e.q(e.c, "massal", "limit", "99"), 50, "clamped to 50")
	assert.Len(t, e.q(e.c, "massal", "limit", "5"), 5)

	rec = e.get(e.c, "/api/search?q=massal&project_id=nope")
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_project_id", errOf(t, rec).Code)
	assert.Equal(t, 401, e.get(nil, "/api/search?q=massal").Code)
}

func TestSearchHostileQueriesNever500(t *testing.T) {
	e := newEnv(t)
	p := e.project("HQ", false)
	e.item(p, 1, "100% selesai", "", "")
	e.item(p, 2, "1000 item", "", "")
	e.item(p, 3, "naïve café", "", "")
	e.item(p, 4, "biasa", "", "")
	for _, q := range []string{`'`, `&&&`, `a:*`, `\`, `100%`, `_`, `!!!`, `(foo`, `foo | bar`, `<b>x</b>`, `🙂`, `naïve`,
		`a & | ! ( ) : * < > <-> <2>`, `%_%`, `\\%`, `''''`, `x:A`, `:*`, `-1`, `0`, `HQ-0`, `HQ-2147483648`, `1e5`} {
		rec := e.get(e.c, "/api/search?"+url.Values{"q": {q}}.Encode())
		require.Equal(t, 200, rec.Code, "%q: %s", q, rec.Body.String())
		var out searchResp
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out), q)
		require.NotNil(t, out.Results, q)
	}
	assert.Equal(t, []string{"HQ-1"}, keys(e.q(e.c, "100%")), "100% finds its title, not 1000")
	assert.Empty(t, e.q(e.c, "_"), "_ is no wildcard")
	assert.Empty(t, e.q(e.c, "%"))
	assert.Empty(t, e.q(e.c, "___"))
	assert.Equal(t, []string{"HQ-3"}, keys(e.q(e.c, "naïve")))
	// Not valid text for Postgres: rejected, never a 500.
	for _, raw := range []string{"%ff%fe", "a%00b"} {
		rec := e.get(e.c, "/api/search?q="+raw)
		require.Equal(t, 422, rec.Code, raw)
		assert.Equal(t, "invalid_query", errOf(t, rec).Code)
	}
}

// ---------------------------------------------------------------- lookup

type lookupResp struct {
	Item struct {
		ID          uuid.UUID       `json:"id"`
		Key         string          `json:"key"`
		Description json.RawMessage `json:"description"`
		ArchivedAt  *string         `json:"archived_at"`
		IntakeState *string         `json:"intake_state"`
	} `json:"item"`
	Project struct {
		ID    uuid.UUID `json:"id"`
		Key   string    `json:"key"`
		Name  string    `json:"name"`
		Emoji string    `json:"emoji"`
	} `json:"project"`
}

func (e *env) lookup(c *http.Cookie, key string) (*httptest.ResponseRecorder, lookupResp) {
	e.t.Helper()
	rec := e.get(c, "/api/items/lookup?"+url.Values{"key": {key}}.Encode())
	var out lookupResp
	if rec.Code == 200 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out), rec.Body.String())
	}
	return rec, out
}

func TestLookupAnyState(t *testing.T) {
	e := newEnv(t)
	p := e.project("LK", false)
	other := e.user("other", "member")
	hidden := newID()
	e.exec(`INSERT INTO projects (id, key, name, is_private, created_by) VALUES ($1, 'LKH', 'H', true, $2)`, hidden, other)
	e.item(hidden, 1, "rahasia", "", "")
	act := e.item(p, 1, "aktif", "", "")
	e.exec(`UPDATE work_items SET description = '{"type":"doc","content":[]}' WHERE id = $1`, act)
	arc := e.item(p, 2, "arsip", "", "archived_at = now()")
	itk := e.item(p, 3, "intake", "", "intake_state = 'declined', intake_declined_at = now()")
	e.item(p, 4, "hapus", "", "deleted_at = now()")

	rec, out := e.lookup(e.c, "LK-1")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, act, out.Item.ID)
	assert.JSONEq(t, `{"type":"doc","content":[]}`, string(out.Item.Description), "FullDTO with the description")
	assert.Equal(t, p, out.Project.ID)
	assert.Equal(t, "LK", out.Project.Key)
	assert.Equal(t, "Proyek LK", out.Project.Name)
	assert.Equal(t, "📦", out.Project.Emoji)

	rec, out = e.lookup(e.c, "lk-2")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, arc, out.Item.ID)
	assert.NotNil(t, out.Item.ArchivedAt)
	rec, out = e.lookup(e.c, "LK-3")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, itk, out.Item.ID)
	require.NotNil(t, out.Item.IntakeState)
	assert.Equal(t, "declined", *out.Item.IntakeState)

	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, p)
	rec, _ = e.lookup(e.c, "LK-1")
	assert.Equal(t, 200, rec.Code, "an archived project's items stay reachable")

	for _, k := range []string{"LK-4", "LK-99", "LKH-1", "NOPE-1", "LK", "garbage", "", "LK-99999999999"} {
		rec, _ := e.lookup(e.c, k)
		require.Equal(t, 404, rec.Code, k)
		assert.Equal(t, apiErr{"item_not_found", "Task tidak ditemukan"}, errOf(t, rec), k)
	}
	assert.Equal(t, 401, e.get(nil, "/api/items/lookup?key=LK-1").Code)
}

func TestLookupVisibilityMatrix(t *testing.T) {
	e, f := visEnv(t)
	keyOf := map[uuid.UUID]string{f.Public: "VPUB-1", f.Private: "VPRV-1", f.Flipped: "VFLP-1"}
	ids := map[uuid.UUID]uuid.UUID{}
	for _, p := range f.Projects() {
		ids[p] = e.item(p, 1, "item", "", "")
	}
	for _, user := range f.Users() {
		c := e.cookie(user)
		for _, p := range f.Projects() {
			rec, out := e.lookup(c, keyOf[p])
			if f.Expect(user, p) {
				require.Equal(t, 200, rec.Code, "user %s project %s", user, p)
				assert.Equal(t, ids[p], out.Item.ID)
			} else {
				require.Equal(t, 404, rec.Code, "user %s project %s", user, p)
				assert.NotContains(t, rec.Body.String(), ids[p].String())
			}
		}
	}
}

// ---------------------------------------------------------------- abuse limits (fix round 1)

func TestSearchRateLimit(t *testing.T) {
	e := newEnv(t)
	p := e.project("RL", false)
	e.item(p, 1, "tugas", "", "")
	u := e.user("rl", "member")
	c := e.cookie(u)
	for i := 0; i < search.PerMinute; i++ {
		require.Equal(t, 200, e.get(c, "/api/search?q=tugas").Code, "search %d", i)
	}
	rec := e.get(c, "/api/search?q=tugas")
	require.Equal(t, 429, rec.Code)
	assert.Equal(t, apiErr{"rate_limited", "Terlalu banyak permintaan. Coba lagi sebentar lagi."}, errOf(t, rec))
	assert.Equal(t, 200, e.get(e.c, "/api/search?q=tugas").Code, "per user: another user is not limited")

	for i := 0; i < search.PerMinute; i++ {
		require.Equal(t, 200, e.get(c, "/api/items/lookup?key=RL-1").Code, "lookup %d (own budget)", i)
	}
	rec = e.get(c, "/api/items/lookup?key=RL-1")
	require.Equal(t, 429, rec.Code)
	assert.Equal(t, "rate_limited", errOf(t, rec).Code)
	assert.Equal(t, 200, e.get(e.c, "/api/items/lookup?key=RL-1").Code)
}

func TestSearchStatementTimeout(t *testing.T) {
	e := newEnv(t)
	p := e.project("TO", false)
	e.exec(`INSERT INTO work_items (id, project_id, number, type, title, description_text, status_id, sort_key, created_by)
	        SELECT gen_random_uuid(), $1, g, 'task', 'judul nomor ' || g, 'judul ' || md5(g::text), $2, 'a' || g, $3
	        FROM generate_series(1, 5000) g`, p, e.ensureStatus(p), e.admin)
	require.Equal(t, 200, e.get(e.c, "/api/search?q=judul").Code, "fast enough under the real 3s timeout")

	search.SetStatementTimeout(t, "1ms")
	rec := e.get(e.c, "/api/search?q=judul")
	require.Equal(t, 503, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"search_timeout", "Pencarian terlalu lama. Coba kata kunci yang lebih spesifik."}, errOf(t, rec))
	for _, leak := range []string{"statement", "cancel", "SELECT", "SQLSTATE"} {
		assert.NotContains(t, rec.Body.String(), leak)
	}
}

func TestSearchHugeDocumentsAreCapped(t *testing.T) {
	e := newEnv(t)
	p := e.project("HD", false)
	huge := strings.Repeat("raksasa kata pengisi panjang ", 9000) // ~250 KB, the richtext ceiling
	for n := 1; n <= 5; n++ {
		it := e.item(p, n, fmt.Sprintf("dokumen %d", n), huge, "")
		e.comment(it, huge)
	}
	e.item(p, 9, "ujung", strings.Repeat("x", 9000)+" terakhirunik", "")

	start := time.Now()
	rs := e.q(e.c, "raksasa")
	assert.Less(t, time.Since(start), 10*time.Second)
	assert.Len(t, rs, 5)
	for _, r := range rs {
		n := 0
		for _, s := range r.Snippet {
			n += len(s.Text)
		}
		assert.Less(t, n, 1000, "snippet of %s stays short", r.Item.Key)
	}

	// A hit beyond the cap still finds the item; the snippet is leading text.
	rs = e.q(e.c, "terakhirunik")
	require.Len(t, rs, 1)
	assert.Equal(t, "HD-9", rs[0].Item.Key)
	assert.Equal(t, "description", rs[0].Match)
	for _, s := range rs[0].Snippet {
		assert.False(t, s.Hit)
	}
}

// ts_headline takes seconds per text for an AND of many words over a text
// that repeats them; nobody may stall searches with a planted description or
// comment.
func TestSearchHostileQueryOnPlantedText(t *testing.T) {
	planted := strings.Repeat("raksasa a ", 2000)
	for _, where := range []string{"description", "comment"} {
		e := newEnv(t)
		p := e.project("HQ", false)
		for n := 1; n <= 5; n++ {
			if where == "description" {
				e.item(p, n, "x", planted, "")
			} else {
				e.comment(e.item(p, n, "x", "", ""), planted)
			}
		}
		start := time.Now()
		rec := e.get(e.c, "/api/search?"+url.Values{"q": {strings.TrimSpace(strings.Repeat("a ", 100))}}.Encode())
		require.Equal(t, 200, rec.Code, "%s: %s", where, rec.Body.String())
		// The unbounded query ended in the 3 s statement timeout, so the 200 is
		// the proof; the clock only catches something worse.
		assert.Less(t, time.Since(start), 10*time.Second, where)
		var out searchResp
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
		require.Len(t, out.Results, 5, where)
		for _, r := range out.Results {
			assert.Equal(t, where, r.Match)
			assert.Contains(t, r.Snippet, segment{Text: "a", Hit: true})
		}
	}
}

// A search for several words needs all of them. The snippet has room for two
// passages, so it can show two words that are far apart. It need not show
// every word: where the first one is dense, both passages may go to that.
func TestSearchSnippetShowsFarApartWords(t *testing.T) {
	e := newEnv(t)
	p := e.project("FAR", false)
	far := "anggaran " + strings.Repeat("kata lain ", 300) + "kuitansi akhir"
	e.item(p, 1, "x", far, "")
	e.comment(e.item(p, 2, "x", "", ""), far)
	e.item(p, 3, "x", "anggaran saja", "")
	e.comment(e.item(p, 4, "x", "", ""), "kuitansi saja")
	e.page(p, "x", far, "")
	e.page(p, "y", "anggaran saja", "")
	hits := func(ss []segment) (out []string) {
		n := 0
		for _, s := range ss {
			n += len(s.Text)
			if s.Hit {
				out = append(out, s.Text)
			}
		}
		assert.Less(t, n, 400, "still a snippet")
		return out
	}
	rs := e.q(e.c, "anggaran kuitansi")
	require.Equal(t, []string{"FAR-1", "FAR-2"}, sortedKeys(rs), "one word is not enough")
	for _, r := range rs {
		assert.Equal(t, []string{"anggaran", "kuitansi"}, hits(r.Snippet), r.Match)
	}
	ps := e.pages(e.c, "anggaran kuitansi")
	require.Equal(t, []string{"x"}, pageTitles(ps))
	assert.Equal(t, []string{"anggaran", "kuitansi"}, hits(ps[0].Snippet))
}

func TestAnyWord(t *testing.T) {
	for in, want := range map[string]string{
		"":                              "",
		"login:*":                       "login:*",
		"login":                         "login",
		"login & gagal:*":               "login | gagal:*",
		"a & b & a & b:*":               "a | b:*",
		"a & a:*":                       "a:*",
		"a & b & c & d & e & f & g & h": "a | b | c | d | e | f | g | h",
		"a & b & c & d & e & f & g & h & i & j:*": "a | b | c | d | e | f | g | h",
		"a & b & c & d & e & f & g & h & i & a:*": "a:* | b | c | d | e | f | g | h",
	} {
		assert.Equal(t, want, search.AnyWord(in), in)
	}
}

// lockItems makes every search wait until release.
func (e *env) lockItems() (release func()) {
	e.t.Helper()
	ctx := context.Background()
	tx, err := e.pool.Begin(ctx)
	require.NoError(e.t, err)
	e.t.Cleanup(func() { _ = tx.Rollback(ctx) }) // a failed test must not keep the lock
	_, err = tx.Exec(ctx, `LOCK TABLE work_items IN ACCESS EXCLUSIVE MODE`)
	require.NoError(e.t, err)
	return func() { require.NoError(e.t, tx.Rollback(ctx)) }
}

// waiting blocks until exactly n queries of this database wait for a lock.
func (e *env) waiting(n int) {
	e.t.Helper()
	require.Eventually(e.t, func() bool {
		var got int
		_ = e.pool.QueryRow(context.Background(), `SELECT count(*) FROM pg_locks WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`).Scan(&got)
		return got == n
	}, 10*time.Second, 5*time.Millisecond)
}

// One user runs at most two searches at once; a third waits a moment for a
// free place and is then refused. Other users are not affected.
func TestSearchInFlightPerUser(t *testing.T) {
	e := newEnv(t)
	search.SetStatementTimeout(t, "60s") // the searches wait for this test, not for 3 s
	e.item(e.project("IF", false), 1, "tugas", "", "")
	release := e.lockItems()
	codes := make(chan int, 4)
	for i := 0; i < 2; i++ {
		go func() { codes <- e.get(e.c, "/api/search?q=tugas").Code }()
	}
	e.waiting(2)
	start := time.Now()
	rec := e.get(e.c, "/api/search?q=tugas")
	require.Equal(t, 429, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"rate_limited", "Terlalu banyak permintaan. Coba lagi sebentar lagi."}, errOf(t, rec))
	// It did wait; how much longer than that is the machine's business.
	assert.GreaterOrEqual(t, time.Since(start), 900*time.Millisecond)
	assert.Less(t, time.Since(start), 10*time.Second)
	other := e.cookie(e.user("lain", "member"))
	go func() { codes <- e.get(other, "/api/search?q=tugas").Code }()
	e.waiting(3)
	go func() { codes <- e.get(e.c, "/api/search?q=tugas").Code }() // waits for a place
	release()
	for i := 0; i < 4; i++ {
		assert.Equal(t, 200, <-codes)
	}
	assert.Equal(t, 200, e.get(e.c, "/api/search?q=tugas").Code, "places are given back")
}

// The palette cancels its old search for every new letter: a cancelled
// running search gives its place to the next one at once.
func TestSearchCancelledGivesPlaceBack(t *testing.T) {
	e := newEnv(t)
	search.SetStatementTimeout(t, "60s")
	e.item(e.project("KT", false), 1, "tugas", "", "")
	release := e.lockItems()
	codes := make(chan int, 20)
	start := func(ctx context.Context) {
		req := httptest.NewRequest("GET", "/api/search?q=tugas", nil).WithContext(ctx)
		req.AddCookie(e.c)
		go func() {
			rec := httptest.NewRecorder()
			e.h.ServeHTTP(rec, req)
			codes <- rec.Code
		}()
	}
	start(context.Background())
	e.waiting(1)
	// More letters than there are places: each gets the place of the last.
	for i := 0; i < 6; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		start(ctx)
		e.waiting(2)
		cancel()
		<-codes
		e.waiting(1)
	}
	start(context.Background())
	e.waiting(2)
	release()
	assert.Equal(t, 200, <-codes)
	assert.Equal(t, 200, <-codes)
}

// TestSearchVisibilityBeforeLimit: matches in a hidden project outnumber
// (45 > 2 × limit) and outrank the one visible match on every path; the
// visible one must still come back, so visibility is applied before each
// branch's LIMIT, never after.
func TestSearchVisibilityBeforeLimit(t *testing.T) {
	e := newEnv(t)
	other := e.user("pemilik", "member")
	hidden := newID()
	e.exec(`INSERT INTO projects (id, key, name, is_private, created_by) VALUES ($1, 'HIDE', 'H', true, $2)`, hidden, other)
	e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, hidden, other)
	for n := 1; n <= 45; n++ {
		it := e.item(hidden, n, "kunci kunci kunci abcxqzrtvdef", "", "updated_at = now() + interval '1 hour'")
		e.comment(it, "bocorkan bocorkan bocorkan")
	}
	vis := e.project("VIS", false)
	it := e.item(vis, 1, "zzxqzrtvzz", "satu kunci di deskripsi", "updated_at = now() - interval '30 day'")
	e.exec(`INSERT INTO comments (id, item_id, kind, body_text, created_at) VALUES ($1, $2, 'system', 'bocorkan', now() - interval '30 day')`, newID(), it)

	for q, match := range map[string]string{"kunci": "description", "bocorkan": "comment", "xqzrtv": "title"} {
		rs := e.q(e.c, q, "limit", "20")
		require.Equal(t, []string{"VIS-1"}, keys(rs), q)
		assert.Equal(t, match, rs[0].Match, q)
	}
}

func TestSearchTrigramNeedsThreeWordChars(t *testing.T) {
	e := newEnv(t)
	p := e.project("TG", false)
	e.item(p, 1, "a---b", "", "")
	e.item(p, 2, "nilai %%% aneh", "", "")
	e.item(p, 3, "abc def", "", "")
	for _, q := range []string{"---", "%%%", "c d", "-%-"} {
		assert.Empty(t, e.q(e.c, q), "%q: fewer than 3 letters/digits, no trigram scan", q)
	}
	assert.Equal(t, []string{"TG-3"}, keys(e.q(e.c, "bc de")), "3+ letters: substring match")
}
