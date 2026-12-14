package analytics_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sort"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/analytics"
	"pmapp/internal/apitokens"
	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

// now is 10.00 WIB on Saturday 12 Dec 2026.
var now = time.Date(2026, 12, 12, 3, 0, 0, 0, time.UTC)

type env struct {
	t     *testing.T
	pool  *pgxpool.Pool
	h     http.Handler
	sess  *auth.Sessions
	admin uuid.UUID
	c     *http.Cookie
	st    map[uuid.UUID]map[string]uuid.UUID // project -> status name -> id
	n     map[uuid.UUID]int
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool, sess: auth.NewSessions(pool), st: map[uuid.UUID]map[string]uuid.UUID{}, n: map[uuid.UUID]int{}}
	e.h = server.New(server.Deps{Pool: pool, BaseURL: baseURL, Now: func() time.Time { return now },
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
	        VALUES ($1, $2, $3, $3, 'x', $4, '#000')`, u, handle+"@a.test", handle, role)
	return u
}

func (e *env) cookie(user uuid.UUID) *http.Cookie {
	e.t.Helper()
	raw, err := e.sess.Create(context.Background(), user)
	require.NoError(e.t, err)
	return &http.Cookie{Name: "pm_session", Value: raw}
}

// project creates a public or private project whose only member is the admin.
func (e *env) project(key, name string, private bool) uuid.UUID {
	e.t.Helper()
	p := newID()
	e.exec(`INSERT INTO projects (id, key, name, emoji, is_private, created_by) VALUES ($1, $2, $3, '📦', $4, $5)`,
		p, key, name, private, e.admin)
	e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, p, e.admin)
	e.statuses(p)
	return p
}

// statuses gives p one status per category plus a second done status, named
// after their category ("done2" for the second one).
func (e *env) statuses(p uuid.UUID) {
	e.st[p] = map[string]uuid.UUID{}
	for i, c := range []string{"backlog", "unstarted", "started", "review", "awaiting_confirmation", "done", "done2", "cancelled"} {
		id := newID()
		cat := c
		if c == "done2" {
			cat = "done"
		}
		e.exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1, $2, $3, $4, $5, '#000')`,
			id, p, c, cat, i)
		e.st[p][c] = id
	}
}

// item inserts an item of p in status st created at created; set is extra
// SQL assignments applied afterwards (e.g. "archived_at = now()").
func (e *env) item(p uuid.UUID, st string, created time.Time, set string, args ...any) uuid.UUID {
	e.t.Helper()
	id := newID()
	e.n[p]++
	e.exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, sort_key, created_by, created_at, updated_at)
	        VALUES ($1, $2, $3, 'task', 'tugas', $4, $5, $6, $7, $7)`,
		id, p, e.n[p], e.st[p][st], fmt.Sprintf("a%06d", e.n[p]), e.admin, created)
	if set != "" {
		e.exec(`UPDATE work_items SET `+set+` WHERE id = $1`, append([]any{id}, args...)...)
	}
	return id
}

// hist writes a status-history row of item (in p) into status st.
func (e *env) hist(p, item uuid.UUID, st, source string, at time.Time) {
	e.t.Helper()
	cat := st
	if st == "done2" {
		cat = "done"
	}
	e.exec(`INSERT INTO item_status_history (id, project_id, item_id, to_status_id, to_status_name, to_category, actor_user_id, source, at)
	        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, newID(), p, item, e.st[p][st], st, cat, e.admin, source, at)
}

func get(h http.Handler, c *http.Cookie, path string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.Header.Set("Origin", baseURL)
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

type row struct {
	ID      uuid.UUID `json:"id"`
	Key     string    `json:"key"`
	Name    string    `json:"name"`
	Emoji   string    `json:"emoji"`
	Open    int       `json:"open"`
	Overdue int       `json:"overdue"`
	Created int       `json:"created"`
	Done    int       `json:"done"`
	// Progress, as of now (not the range).
	ProgressDone  int `json:"progress_done"`
	ProgressTotal int `json:"progress_total"`
}

type overviewResp struct {
	Range struct {
		From   string `json:"from"`
		To     string `json:"to"`
		Bucket string `json:"bucket"`
	} `json:"range"`
	GeneratedAt string `json:"generated_at"`
	Totals      struct {
		Open    int `json:"open"`
		Overdue int `json:"overdue"`
		Created int `json:"created"`
		Done    int `json:"done"`

		ProgressDone  int `json:"progress_done"`
		ProgressTotal int `json:"progress_total"`
	} `json:"totals"`
	Projects []row `json:"projects"`
}

func overview(t *testing.T, h http.Handler, c *http.Cookie, query string) overviewResp {
	t.Helper()
	rec := get(h, c, "/api/analytics/overview"+query)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var out overviewResp
	dec := json.NewDecoder(bytes.NewReader(rec.Body.Bytes()))
	dec.DisallowUnknownFields() // R11: exactly the documented keys
	require.NoError(t, dec.Decode(&out), rec.Body.String())
	require.NotNil(t, out.Projects, "projects is an array, never null: %s", rec.Body.String())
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

// TestOverviewDefinitions pins spec §5.5 / G11 / G15 on one hand-built
// project, range 1..10 Dec 2026 (WIB), today 12 Dec.
func TestOverviewDefinitions(t *testing.T) {
	e := newEnv(t)
	p := e.project("DEF", "Definisi", false)
	empty := e.project("KSG", "Kosong", false)
	fromT := time.Date(2026, 11, 30, 17, 0, 0, 0, time.UTC) // 1 Dec 00:00 WIB
	toT := time.Date(2026, 12, 10, 17, 0, 0, 0, time.UTC)   // 11 Dec 00:00 WIB (exclusive)
	d := func(days int) time.Time { return fromT.Add(time.Duration(days) * 24 * time.Hour) }
	const yesterday, today = "2026-12-11", "2026-12-12"

	// create -> done: created 1, done 1. Done and due yesterday: not overdue.
	a := e.item(p, "done", d(1), "due_date = $2", yesterday)
	e.hist(p, a, "unstarted", "create", d(1))
	e.hist(p, a, "done", "move", d(2))
	doneEdges(e, p, fromT, toT)
	// The first row is already done: counted (G11, "baris pertama dihitung").
	f := e.item(p, "done", d(4), "")
	e.hist(p, f, "done", "create", d(4))
	// Intake pending and deleted items contribute nothing at all.
	pend := e.item(p, "backlog", d(1), "intake_state = 'pending', due_date = $2", yesterday)
	e.hist(p, pend, "done", "create", d(1))
	del := e.item(p, "unstarted", d(1), "deleted_at = $2, due_date = $3", d(5), yesterday)
	e.hist(p, del, "unstarted", "create", d(1))
	e.hist(p, del, "done", "move", d(2))
	snz := e.item(p, "unstarted", d(1), "intake_state = 'snoozed', intake_snoozed_until = $2", today)
	e.hist(p, snz, "done", "create", d(1))
	// Archived item (open category): created and done count, open does not.
	arc := e.item(p, "unstarted", d(1), "archived_at = $2, due_date = $3", d(6), yesterday)
	e.hist(p, arc, "unstarted", "create", d(1))
	e.hist(p, arc, "done", "move", d(2))
	e.hist(p, arc, "unstarted", "move", d(3))
	// Open items.
	e.item(p, "started", d(-40), "due_date = $2", yesterday)                                   // open, overdue
	e.item(p, "unstarted", d(5), "due_date = $2", today)                                       // open, due today: not overdue; created
	e.item(p, "backlog", toT, "")                                                              // open; created at to_t: not created
	e.item(p, "awaiting_confirmation", fromT, "")                                              // open (awaiting counts as open); created at from
	e.item(p, "unstarted", fromT.Add(-time.Second), "intake_state = 'accepted'")               // accepted intake counts: open; not created
	e.item(p, "cancelled", d(1), "due_date = $2", yesterday)                                   // created; cancelled is neither open nor overdue
	e.item(p, "review", d(-100), "due_date = $2", time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)) // open, overdue

	out := overview(t, e.h, e.c, "?from=2026-12-01&to=2026-12-10")
	assert.Equal(t, "2026-12-01", out.Range.From)
	assert.Equal(t, "2026-12-10", out.Range.To)
	assert.Equal(t, "day", out.Range.Bucket)
	assert.Equal(t, "2026-12-12T03:00:00Z", out.GeneratedAt)
	require.Len(t, out.Projects, 2)
	got := out.Projects[0]
	assert.Equal(t, row{ID: p, Key: "DEF", Name: "Definisi", Emoji: "📦", Open: 6, Overdue: 2, Created: 6, Done: 9, ProgressDone: 10, ProgressTotal: 17}, got)
	assert.Equal(t, row{ID: empty, Key: "KSG", Name: "Kosong", Emoji: "📦"}, out.Projects[1], "a project with no items has a zero row")
	assert.Equal(t, 6, out.Totals.Open)
	assert.Equal(t, 2, out.Totals.Overdue)
	assert.Equal(t, 6, out.Totals.Created)
	assert.Equal(t, 9, out.Totals.Done)

	// The default range (R9) is the 90 days up to today.
	def := overview(t, e.h, e.c, "")
	assert.Equal(t, "2026-09-14", def.Range.From)
	assert.Equal(t, "2026-12-12", def.Range.To)
	assert.Equal(t, "week", def.Range.Bucket)
	// The range moves the "created" and "done" columns only.
	narrow := overview(t, e.h, e.c, "?from=2026-12-02&to=2026-12-02")
	assert.Equal(t, row{ID: p, Key: "DEF", Name: "Definisi", Emoji: "📦", Open: 6, Overdue: 2, Created: 3, Done: 2, ProgressDone: 10, ProgressTotal: 17}, narrow.Projects[0],
		"2 Dec WIB: created a, arc and the cancelled item (pending, snoozed, deleted excluded); done b's and k's first")

	rec := get(e.h, e.c, "/api/analytics/overview?from=2026-12-10&to=2026-12-01")
	require.Equal(t, http.StatusUnprocessableEntity, rec.Code)
	assert.Equal(t, apiErr{"invalid_range", "Rentang maksimal 366 hari."}, errOf(t, rec))
	assert.Equal(t, http.StatusUnauthorized, get(e.h, nil, "/api/analytics/overview").Code)
}

// doneEdges writes the G11 edge items b, c, k, r1, r2, g, h and i of p for a
// range [fromT, toT): 6 "done" (b 2, c 1, k 2, h 1) and 1 "cancelled" (k)
// transitions inside it. Shared by TestOverviewDefinitions and
// TestAnalyticsParityWithOverview.
func doneEdges(e *env, p uuid.UUID, fromT, toT time.Time) {
	e.t.Helper()
	d := func(days int) time.Time { return fromT.Add(time.Duration(days) * 24 * time.Hour) }
	// done -> started -> done: counts 2 (first done's predecessor is backlog).
	b := e.item(p, "done", d(-30), "")
	e.hist(p, b, "backlog", "create", d(-30))
	e.hist(p, b, "done", "move", d(1))
	e.hist(p, b, "started", "move", d(2))
	e.hist(p, b, "done", "move", d(3))
	// reassign rows: never counted and never a predecessor (F27/F30).
	c := e.item(p, "done2", d(-30), "")
	e.hist(p, c, "started", "create", d(-30))
	e.hist(p, c, "done", "reassign", d(1)) // not counted
	e.hist(p, c, "done", "move", d(2))     // predecessor is "started", not the reassign: counted
	e.hist(p, c, "done2", "reassign", d(3))
	// done -> cancelled -> done: counts 2 (a cancelled predecessor is not done).
	k := e.item(p, "done", d(-30), "")
	e.hist(p, k, "started", "create", d(-30))
	e.hist(p, k, "done", "move", d(1))
	e.hist(p, k, "cancelled", "move", d(2))
	e.hist(p, k, "done", "move", d(3))
	// Only a reassign row into done in the range: nothing counted.
	r1 := e.item(p, "done", d(-30), "")
	e.hist(p, r1, "started", "create", d(-30))
	e.hist(p, r1, "done", "reassign", d(1))
	// done (before the range), reassign into started, move into done: the
	// predecessor is the earlier done, not the reassign row, so not counted.
	r2 := e.item(p, "done", d(-30), "")
	e.hist(p, r2, "started", "create", d(-30))
	e.hist(p, r2, "done", "move", d(-5))
	e.hist(p, r2, "started", "reassign", d(1))
	e.hist(p, r2, "done", "move", d(2))
	// A done transition at from-1s (outside), then done -> done2 inside: the
	// predecessor outside the range is still read, so not counted.
	g := e.item(p, "done2", d(-10), "")
	e.hist(p, g, "started", "create", d(-10))
	e.hist(p, g, "done", "move", fromT.Add(-time.Second))
	e.hist(p, g, "done2", "move", d(1))
	// Done exactly at from: counted (predecessor outside the range is "started").
	h := e.item(p, "done", d(-10), "")
	e.hist(p, h, "started", "create", d(-10))
	e.hist(p, h, "done", "move", fromT)
	// Done exactly at to_t (11 Dec 00:00 WIB): outside, not counted.
	i := e.item(p, "done", d(-10), "")
	e.hist(p, i, "started", "create", d(-10))
	e.hist(p, i, "done", "move", toT)
}

// TestOverviewFollowsVisibilityFixture: every fixture user sees exactly the
// projects f.Expect allows (plus a second public one), never an archived
// project, ordered open DESC, name, id (R11).
func TestOverviewFollowsVisibilityFixture(t *testing.T) {
	e := newEnv(t)
	f := testutil.NewVisFixture(t, e.pool)
	twin := e.project("VPB2", "Public", false) // same name as f.Public: the tie is broken by id
	arch := e.project("VARC", "Arsip", false)
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, arch)
	for _, p := range f.Projects() {
		e.statuses(p)
	}
	open := map[uuid.UUID]int{f.Public: 2, f.Private: 2, f.Flipped: 1, twin: 2, arch: 5}
	for p, n := range open {
		for range n {
			e.item(p, "started", now.Add(-time.Hour), "")
		}
	}
	visible := func(u, p uuid.UUID) bool {
		if p == twin {
			return true
		}
		return f.Expect(u, p)
	}
	name := map[uuid.UUID]string{f.Public: "Public", f.Private: "Private", f.Flipped: "Flipped", twin: "Public"}
	for _, u := range f.Users() {
		var want []uuid.UUID
		for _, p := range append(f.Projects(), twin) {
			if visible(u, p) {
				want = append(want, p)
			}
		}
		sort.Slice(want, func(i, j int) bool {
			a, b := want[i], want[j]
			if open[a] != open[b] {
				return open[a] > open[b]
			}
			if name[a] != name[b] {
				return name[a] < name[b]
			}
			return bytes.Compare(a[:], b[:]) < 0
		})
		out := overview(t, e.h, e.cookie(u), "")
		var got []uuid.UUID
		total := 0
		for _, r := range out.Projects {
			got = append(got, r.ID)
			assert.Equal(t, open[r.ID], r.Open)
			total += r.Open
		}
		assert.Equal(t, want, got, "user %s", u)
		assert.Equal(t, total, out.Totals.Open)
		assert.NotContains(t, got, arch, "archived project omitted")
	}
}

func TestOverviewPlanInlinesVisibility(t *testing.T) {
	pool := testutil.NewTestDB(t)
	fromT := time.Date(2026, 9, 13, 17, 0, 0, 0, time.UTC)
	toT := time.Date(2026, 12, 12, 17, 0, 0, 0, time.UTC)
	today := pgtype.Date{Time: time.Date(2026, 12, 12, 0, 0, 0, 0, time.UTC), Valid: true}
	plan := testutil.Explain(t, pool, dbq.AnalyticsOverviewSQL, newID(), nil, fromT, toT, today)
	testutil.RequireInlinedVisibility(t, plan)
	assert.NotContains(t, plan, "api_tokens", "a session folds the token branch away")
	plan = testutil.Explain(t, pool, dbq.AnalyticsOverviewSQL, newID(), newID(), fromT, toT, today)
	testutil.RequireInlinedVisibility(t, plan)
	assert.Contains(t, plan, "api_tokens")
}

// TestOverviewHonoursTheToken: the overview follows the request principal,
// not the bare owner, both in LoadOverview and over HTTP.
func TestOverviewHonoursTheToken(t *testing.T) {
	e := newEnv(t)
	a, b := e.project("AA", "Satu", false), e.project("BB", "Dua", true)
	for _, p := range []uuid.UUID{a, b} {
		e.item(p, "started", now.Add(-time.Hour), "")
	}
	rg, he := analytics.ParseRange(nil, now)
	require.Nil(t, he)
	store := apitokens.NewStore(e.pool)
	seen := func(u auth.User) []uuid.UUID {
		t.Helper()
		out, err := analytics.LoadOverview(t.Context(), dbq.New(e.pool), u, rg, now)
		require.NoError(t, err)
		assert.EqualValues(t, len(out.Projects), out.Totals.Open, "one open item per project")
		ids := []uuid.UUID{}
		for _, p := range out.Projects {
			ids = append(ids, p.ID)
		}
		return ids
	}
	assert.ElementsMatch(t, []uuid.UUID{a, b}, seen(auth.User{ID: e.admin}), "session")
	for name, c := range map[string]struct {
		only, want []uuid.UUID
	}{
		"all projects": {nil, []uuid.UUID{a, b}},
		"one project":  {[]uuid.UUID{b}, []uuid.UUID{b}},
		"no project":   {[]uuid.UUID{}, []uuid.UUID{}},
	} {
		raw := testutil.InsertAPIToken(t, e.pool, e.admin, testutil.TokenOpts{Scope: "read", ProjectIDs: c.only})
		u, err := store.LookupToken(t.Context(), raw)
		require.NoError(t, err)
		assert.ElementsMatch(t, c.want, seen(u), name)
		req := httptest.NewRequest(http.MethodGet, "/api/analytics/overview", nil)
		req.Header.Set("Authorization", "Bearer "+raw)
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		require.Equal(t, http.StatusOK, rec.Code, "%s: %s", name, rec.Body.String())
		var out analytics.OverviewAnalytics
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
		ids := []uuid.UUID{}
		for _, p := range out.Projects {
			ids = append(ids, p.ID)
		}
		assert.ElementsMatch(t, c.want, ids, "%s: over HTTP", name)
	}
}

func TestAnalyticsRateLimitPerUser(t *testing.T) {
	e := newEnv(t)
	e.project("RL", "Limit", false)
	u := e.user("rl", "member")
	c := e.cookie(u)
	require.Equal(t, 30, analytics.PerMinute)
	for i := 0; i < analytics.PerMinute; i++ {
		require.Equal(t, http.StatusOK, get(e.h, c, "/api/analytics/overview").Code, "request %d", i)
	}
	rec := get(e.h, c, "/api/analytics/overview")
	require.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Equal(t, apiErr{"rate_limited", "Terlalu banyak permintaan. Coba lagi sebentar lagi."}, errOf(t, rec))
	assert.Equal(t, http.StatusOK, get(e.h, e.c, "/api/analytics/overview").Code, "per user: another user is not limited")
}

func TestAnalyticsTimeoutIs503(t *testing.T) {
	e := newEnv(t)
	e.project("TO", "Timeout", false)
	h := analytics.NewHandlers(e.pool, e.sess).WithClock(func() time.Time { return now }).
		WithStatementTimeout(100 * time.Millisecond)
	r := chi.NewRouter()
	r.Route("/api", h.Mount)
	require.Equal(t, http.StatusOK, get(r, e.c, "/api/analytics/overview").Code)

	ctx := context.Background()
	lock, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = lock.Rollback(ctx) }()
	_, err = lock.Exec(ctx, `LOCK TABLE item_status_history IN ACCESS EXCLUSIVE MODE`)
	require.NoError(t, err)

	start := time.Now()
	rec := get(r, e.c, "/api/analytics/overview")
	require.Equal(t, http.StatusServiceUnavailable, rec.Code, rec.Body.String())
	assert.Less(t, time.Since(start), 3*time.Second)
	assert.Equal(t, apiErr{"analytics_timeout", "Analitik terlalu lama dihitung. Persempit rentang atau filter."}, errOf(t, rec))
	for _, leak := range []string{"statement", "cancel", "SELECT", "SQLSTATE", "57014"} {
		assert.NotContains(t, rec.Body.String(), leak)
	}
	require.NoError(t, lock.Rollback(ctx))
	assert.Equal(t, http.StatusOK, get(r, e.c, "/api/analytics/overview").Code, "the pool recovers")
}

func TestAnalyticsErrors(t *testing.T) {
	assert.Equal(t, &httpx.Error{Status: 429, Code: "rate_limited", Message: "Terlalu banyak permintaan. Coba lagi sebentar lagi."},
		analytics.ErrRateLimited())
	assert.Equal(t, &httpx.Error{Status: 503, Code: "analytics_timeout", Message: "Analitik terlalu lama dihitung. Persempit rentang atau filter."},
		analytics.ErrTimeout())
}

// G55: the production handlers bound every statement at 5 s.
func TestAnalyticsStatementTimeoutIs5s(t *testing.T) {
	h := analytics.NewHandlers(nil, nil)
	assert.Equal(t, "SET LOCAL statement_timeout = '5s'", analytics.StatementTimeoutSQL(h))
	assert.Equal(t, "SET LOCAL statement_timeout = '100ms'", analytics.SetTimeoutSQL(100*time.Millisecond))
	assert.Equal(t, "SET LOCAL statement_timeout = '100ms'", analytics.StatementTimeoutSQL(h.WithStatementTimeout(100*time.Millisecond)))
	// 0 would disable the timeout: anything under 1 ms becomes 1 ms.
	for _, d := range []time.Duration{0, 500 * time.Microsecond, -time.Second} {
		assert.Equal(t, "SET LOCAL statement_timeout = '1ms'", analytics.StatementTimeoutSQL(h.WithStatementTimeout(d)), "%s", d)
	}
}

// blockHistory holds an ACCESS EXCLUSIVE lock on item_status_history on its
// own connection (not from the pool) until the returned release is called.
func blockHistory(t *testing.T, pool *pgxpool.Pool) (release func()) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, pool.Config().ConnString())
	require.NoError(t, err)
	tx, err := conn.Begin(ctx)
	require.NoError(t, err)
	_, err = tx.Exec(ctx, `LOCK TABLE item_status_history IN ACCESS EXCLUSIVE MODE`)
	require.NoError(t, err)
	done := false
	release = func() {
		if !done {
			done = true
			_ = tx.Rollback(ctx)
			_ = conn.Close(ctx)
		}
	}
	t.Cleanup(release)
	return release
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		require.True(t, time.Now().Before(deadline), "timed out waiting for %s", what)
		time.Sleep(10 * time.Millisecond)
	}
}

// TestAnalyticsConcurrencyCap: at most MaxConcurrent (4) analytics queries run
// at once over every user; one more gets 503 analytics_timeout after SlotWait
// instead of queueing for a pool connection.
func TestAnalyticsConcurrencyCap(t *testing.T) {
	e := newEnv(t)
	e.project("CC", "Konkurensi", false)
	// Its own pool, sized explicitly: the MaxConcurrent blocked queries plus
	// the extra request's session lookup need more connections than pgx's
	// default pool (max(4, NumCPU)) has on a host with <= 4 CPUs, where the
	// test would otherwise deadlock on the pool instead of reaching the cap.
	cfg := e.pool.Config()
	cfg.MaxConns = int32(analytics.MaxConcurrent) + 4
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	h := analytics.NewHandlers(pool, auth.NewSessions(pool)).WithClock(func() time.Time { return now }).
		WithLimiter(httpx.NewRateLimiter(1000)).WithStatementTimeout(20 * time.Second)
	require.Equal(t, 4, analytics.MaxConcurrent)
	require.Equal(t, analytics.MaxConcurrent, analytics.Slots(h))
	r := chi.NewRouter()
	r.Route("/api", h.Mount)

	release := blockHistory(t, e.pool)
	codes := make(chan int, analytics.MaxConcurrent)
	for i := range analytics.MaxConcurrent {
		c := e.cookie(e.user(fmt.Sprintf("cc%d", i), "member")) // different users: the cap is global
		go func() { codes <- get(r, c, "/api/analytics/overview").Code }()
	}
	waitFor(t, "every slot taken", func() bool { return analytics.InFlight(h) == analytics.MaxConcurrent })

	start := time.Now()
	rec := get(r, e.c, "/api/analytics/overview")
	require.Equal(t, http.StatusServiceUnavailable, rec.Code, rec.Body.String())
	waited := time.Since(start)
	assert.GreaterOrEqual(t, waited, analytics.SlotWait, "waits for a slot first")
	assert.Less(t, waited, analytics.SlotWait+2*time.Second, "then gives up, no queue")
	assert.Equal(t, apiErr{"analytics_timeout", "Analitik terlalu lama dihitung. Persempit rentang atau filter."}, errOf(t, rec))
	assert.Equal(t, "1", rec.Header().Get("Retry-After"))

	release()
	for range analytics.MaxConcurrent {
		assert.Equal(t, http.StatusOK, <-codes)
	}
	assert.Zero(t, analytics.InFlight(h), "slots are given back")
	assert.Equal(t, http.StatusOK, get(r, e.c, "/api/analytics/overview").Code)
}

// TestAnalyticsClientGoneIsNotLogged: a request cancelled by its client while
// the query runs (pgx cancels it: SQLSTATE 57014 or a context error) is
// neither reported as a statement timeout nor as a 500, and is logged only
// at debug level.
func TestAnalyticsClientGoneIsNotLogged(t *testing.T) {
	e := newEnv(t)
	e.project("CG", "Pergi", false)
	h := analytics.NewHandlers(e.pool, e.sess).WithClock(func() time.Time { return now })
	r := chi.NewRouter()
	r.Route("/api", h.Mount)
	var logs bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(old) })

	blockHistory(t, e.pool)
	ctx, cancel := context.WithCancel(context.Background())
	req := httptest.NewRequest(http.MethodGet, "/api/analytics/overview", nil).WithContext(ctx)
	req.AddCookie(e.c)
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() { r.ServeHTTP(rec, req); close(done) }()
	waitFor(t, "the query to start", func() bool { return analytics.InFlight(h) == 1 })
	time.Sleep(50 * time.Millisecond) // into the blocked statement
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("handler did not return after the client went away")
	}
	assert.Empty(t, rec.Body.String(), "nothing written for a client that is gone")
	assert.Empty(t, logs.String(), "no warn/error log for a client that is gone")
	assert.Zero(t, analytics.InFlight(h))
}
