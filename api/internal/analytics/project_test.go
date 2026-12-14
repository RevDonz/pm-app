package analytics_test

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/analytics"
	"pmapp/internal/apitokens"
	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/filter"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/testutil"
	"pmapp/internal/views"
)

func projectPath(p uuid.UUID, q url.Values) string {
	path := "/api/projects/" + p.String() + "/analytics"
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	return path
}

// report GETs the project analytics and decodes them strictly.
func report(t *testing.T, h http.Handler, c *http.Cookie, p uuid.UUID, q url.Values) analytics.Report {
	t.Helper()
	rec := get(h, c, projectPath(p, q))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var out analytics.Report
	dec := json.NewDecoder(strings.NewReader(rec.Body.String()))
	dec.DisallowUnknownFields()
	require.NoError(t, dec.Decode(&out), rec.Body.String())
	return out
}

func rangeQ(from, to string) url.Values {
	q := url.Values{}
	if from != "" {
		q.Set("from", from)
	}
	if to != "" {
		q.Set("to", to)
	}
	return q
}

// view inserts a saved view of p owned by owner with the given filter JSON.
func (e *env) view(p, owner uuid.UUID, scope, filterJSON string) uuid.UUID {
	e.t.Helper()
	id := newID()
	e.exec(`INSERT INTO saved_views (id, project_id, scope, owner_user_id, name, filter, layout, updated_by)
	        VALUES ($1, $2, $3, $4, $5, $6, 'board', $4)`, id, p, scope, owner, "V "+id.String()[:8], filterJSON)
	return id
}

func (e *env) member(p, u uuid.UUID) {
	e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, p, u)
}

func (e *env) assign(item uuid.UUID, users ...uuid.UUID) {
	for _, u := range users {
		e.exec(`INSERT INTO work_item_assignees (item_id, user_id) VALUES ($1, $2)`, item, u)
	}
}

// TestAnalyticsParityWithOverview (G11, F-8): open, overdue, created and done
// of the project endpoint equal the project's overview row for several
// ranges, with the done edges of TestOverviewDefinitions (a transition at
// each range edge, reassign rows) and archived, intake and deleted items.
func TestAnalyticsParityWithOverview(t *testing.T) {
	e := newEnv(t)
	p := e.project("PAR", "Paritas", false)
	fromT := time.Date(2026, 11, 30, 17, 0, 0, 0, time.UTC) // 1 Dec 00:00 WIB
	toT := time.Date(2026, 12, 10, 17, 0, 0, 0, time.UTC)   // 11 Dec 00:00 WIB
	d := func(days int) time.Time { return fromT.Add(time.Duration(days) * 24 * time.Hour) }
	doneEdges(e, p, fromT, toT)
	a := e.item(p, "done", d(1), "due_date = $2", "2026-12-11")
	e.hist(p, a, "unstarted", "create", d(1))
	e.hist(p, a, "done", "move", d(2))
	arc := e.item(p, "unstarted", d(1), "archived_at = $2, due_date = $3", d(6), "2026-12-11")
	e.hist(p, arc, "unstarted", "create", d(1))
	e.hist(p, arc, "done", "move", d(2))
	pend := e.item(p, "backlog", d(1), "intake_state = 'pending'")
	e.hist(p, pend, "done", "create", d(1))
	del := e.item(p, "unstarted", d(1), "deleted_at = $2", d(5))
	e.hist(p, del, "done", "move", d(2))
	e.item(p, "started", d(-40), "due_date = $2", "2026-12-11")
	e.item(p, "review", d(-100), "due_date = $2", "2026-01-01")
	e.item(p, "backlog", toT, "")
	e.item(p, "unstarted", fromT.Add(-time.Second), "intake_state = 'accepted'")
	e.item(p, "cancelled", d(1), "")

	for _, rg := range [][2]string{{"2026-12-01", "2026-12-10"}, {"2026-12-02", "2026-12-02"}, {"2026-12-01", "2026-12-01"},
		{"2026-12-10", "2026-12-11"}, {"2026-11-01", "2026-12-12"}, {"", ""}} {
		q := rangeQ(rg[0], rg[1])
		ov := overview(t, e.h, e.c, "?"+q.Encode())
		require.Len(t, ov.Projects, 1)
		row := ov.Projects[0]
		r := report(t, e.h, e.c, p, q)
		assert.Equal(t, ov.Range.From, r.Range.From)
		assert.Equal(t, [4]int{row.Open, row.Overdue, row.Created, row.Done},
			[4]int{r.Totals.Open, r.Totals.Overdue, r.Totals.Created, r.Totals.Done}, "range %v", rg)
		sum := 0
		for _, b := range r.CreatedVsDone {
			sum += b.Done
		}
		assert.Equal(t, r.Totals.Done, sum, "range %v: the series adds up to the total", rg)
	}
	full := report(t, e.h, e.c, p, rangeQ("2026-12-01", "2026-12-10"))
	assert.Equal(t, 8, full.Totals.Done, "doneEdges 6 + a + arc")
	assert.Equal(t, 1, full.Totals.Cancelled, "k")
}

// TestAnalyticsSavedViewAccess (G84): sv is a shared view of this project
// or a personal view of the caller; anything else is 404 view_not_found.
func TestAnalyticsSavedViewAccess(t *testing.T) {
	e := newEnv(t)
	p := e.project("SV", "Simpan", false)
	other := e.project("OT", "Lain", false)
	owner, peer := e.user("owner", "member"), e.user("peer", "member")
	e.member(p, owner)
	e.member(p, peer)
	oc := e.cookie(owner)
	e.item(p, "started", now.Add(-time.Hour), "type = 'bug'")
	e.item(p, "started", now.Add(-time.Hour), "")
	bugs := `{"v":1,"filters":{"type":["bug"]}}`

	shared := e.view(p, peer, "shared", bugs)
	mine := e.view(p, owner, "personal", bugs)
	theirs := e.view(p, peer, "personal", bugs)
	elsewhere := e.view(other, owner, "shared", bugs)
	sv := func(id string) url.Values { return url.Values{"sv": {id}} }

	assert.Equal(t, 2, report(t, e.h, oc, p, nil).Totals.Open)
	assert.Equal(t, 1, report(t, e.h, oc, p, sv(shared.String())).Totals.Open, "shared view of this project")
	assert.Equal(t, 1, report(t, e.h, oc, p, sv(mine.String())).Totals.Open, "own personal view")
	for name, id := range map[string]string{"another member's personal view": theirs.String(),
		"a shared view of another project": elsewhere.String(), "unknown": newID().String(), "not a uuid": "x"} {
		rec := get(e.h, oc, projectPath(p, sv(id)))
		require.Equal(t, http.StatusNotFound, rec.Code, name)
		assert.Equal(t, apiErr{"view_not_found", "Tampilan tidak ditemukan."}, errOf(t, rec), name)
	}

	// The owner removed from a private project: the project is gone for
	// them (404 project_not_found first), and SpecForUse alone refuses too.
	priv := e.project("PV", "Privat", true)
	e.member(priv, owner)
	gone := e.view(priv, owner, "personal", bugs)
	assert.Equal(t, http.StatusOK, get(e.h, oc, projectPath(priv, sv(gone.String()))).Code)
	e.exec(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, priv, owner)
	rec := get(e.h, oc, projectPath(priv, sv(gone.String())))
	require.Equal(t, http.StatusNotFound, rec.Code)
	assert.Equal(t, "project_not_found", errOf(t, rec).Code)
	_, err := views.SpecForUse(context.Background(), dbq.New(e.pool), gone, priv, auth.User{ID: owner})
	var he *httpx.Error
	require.ErrorAs(t, err, &he)
	assert.Equal(t, "view_not_found", he.Code)
	spec, err := views.SpecForUse(context.Background(), dbq.New(e.pool), shared, p, auth.User{ID: owner})
	require.NoError(t, err)
	assert.Equal(t, []string{"bug"}, spec.Filters.Type)

	// A token covers only its own projects: the owner's personal view of p
	// reads through a token for p and not through one for another project.
	for name, c := range map[string]struct {
		only uuid.UUID
		ok   bool
	}{"token for the project": {p, true}, "token for another project": {other, false}} {
		raw := testutil.InsertAPIToken(t, e.pool, owner, testutil.TokenOpts{ProjectIDs: []uuid.UUID{c.only}})
		u, err := apitokens.NewStore(e.pool).LookupToken(t.Context(), raw)
		require.NoError(t, err)
		_, err = views.SpecForUse(t.Context(), dbq.New(e.pool), mine, p, u)
		if c.ok {
			assert.NoError(t, err, name)
			continue
		}
		require.ErrorAs(t, err, &he, name)
		assert.Equal(t, "view_not_found", he.Code, name)
	}
}

// TestAnalyticsFilterLimits (G55, R7): at most 8 KiB, strictly parsed, and
// not together with sv; unknown ids are not an error (as on the board).
func TestAnalyticsFilterLimits(t *testing.T) {
	e := newEnv(t)
	p := e.project("FL", "Filter", false)
	e.item(p, "started", now.Add(-time.Hour), "")
	base := `{"v":1,"filters":{}}`
	exact := base + strings.Repeat(" ", analytics.MaxFilterBytes-len(base))
	require.Len(t, exact, 8192)
	assert.Equal(t, 1, report(t, e.h, e.c, p, url.Values{"filter": {exact}}).Totals.Open, "8192 bytes is allowed")
	assert.Equal(t, 0, report(t, e.h, e.c, p, url.Values{"filter": {`{"v":1,"filters":{"label_ids":["` + newID().String() + `"]}}`}}).Totals.Open,
		"an unknown id matches nothing")
	for name, q := range map[string]url.Values{
		"8193 bytes":     {"filter": {exact + " "}},
		"malformed JSON": {"filter": {`{"v":1,`}},
		"unknown field":  {"filter": {`{"v":1,"filters":{"colour":["red"]}}`}},
		"version 2":      {"filter": {`{"v":2,"filters":{}}`}},
		"filter and sv":  {"filter": {base}, "sv": {newID().String()}},
	} {
		rec := get(e.h, e.c, projectPath(p, q))
		require.Equal(t, http.StatusUnprocessableEntity, rec.Code, name)
		assert.Equal(t, apiErr{"invalid_filter", "Filter tidak valid."}, errOf(t, rec), name)
	}
	rec := get(e.h, e.c, projectPath(p, rangeQ("2026-12-10", "2026-12-01")))
	require.Equal(t, http.StatusUnprocessableEntity, rec.Code)
	assert.Equal(t, apiErr{"invalid_range", "Rentang maksimal 366 hari."}, errOf(t, rec))
}

// TestAnalyticsVisibilityMatrix: projects.Require on the full user; a hidden
// project, an unknown id and a malformed id answer byte-identical 404s.
func TestAnalyticsVisibilityMatrix(t *testing.T) {
	e := newEnv(t)
	f := testutil.NewVisFixture(t, e.pool)
	for _, p := range f.Projects() {
		e.statuses(p)
	}
	for _, u := range f.Users() {
		c := e.cookie(u)
		unknown := get(e.h, c, projectPath(newID(), nil))
		require.Equal(t, http.StatusNotFound, unknown.Code)
		assert.Equal(t, apiErr{"project_not_found", "Proyek tidak ditemukan"}, errOf(t, unknown))
		bad := get(e.h, c, "/api/projects/bukan-uuid/analytics")
		assert.Equal(t, unknown.Code, bad.Code)
		assert.Equal(t, unknown.Body.String(), bad.Body.String())
		assert.Equal(t, unknown.Header(), bad.Header())
		for _, p := range f.Projects() {
			rec := get(e.h, c, projectPath(p, nil))
			if f.Expect(u, p) {
				assert.Equal(t, http.StatusOK, rec.Code, "user %s project %s", u, p)
				continue
			}
			assert.Equal(t, unknown.Code, rec.Code, "user %s project %s", u, p)
			assert.Equal(t, unknown.Body.String(), rec.Body.String())
			assert.Equal(t, unknown.Header(), rec.Header())
		}
	}
	assert.Equal(t, http.StatusUnauthorized, get(e.h, nil, projectPath(f.Public, nil)).Code)
}

// TestAnalyticsByAssigneeKeepsFormerMembers: an assignee removed from the
// project and a deactivated one keep their names.
func TestAnalyticsByAssigneeKeepsFormerMembers(t *testing.T) {
	e := newEnv(t)
	p := e.project("FM", "Mantan", true)
	left, off := e.user("keluar", "member"), e.user("nonaktif", "member")
	e.member(p, left)
	e.member(p, off)
	it := e.item(p, "started", now.Add(-time.Hour), "")
	e.assign(it, left, off)
	e.item(p, "started", now.Add(-time.Hour), "")
	e.exec(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, p, left)
	e.exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, off)

	r := report(t, e.h, e.c, p, nil)
	got := map[string]int{}
	for _, a := range r.ByAssignee {
		got[a.Name] = a.Open
	}
	assert.Equal(t, map[string]int{"keluar": 1, "nonaktif": 1, "Tanpa penerima": 1}, got)
}

func keysOf(t *testing.T, v any) []string {
	t.Helper()
	m, ok := v.(map[string]any)
	require.True(t, ok, "%v is an object", v)
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func firstOf(t *testing.T, v any) any {
	t.Helper()
	a, ok := v.([]any)
	require.True(t, ok, "%v is an array", v)
	require.NotEmpty(t, a)
	return a[0]
}

// TestAnalyticsResponseShape: the JSON keys of spec §5.5, at every level.
func TestAnalyticsResponseShape(t *testing.T) {
	e := newEnv(t)
	p := e.project("SH", "Bentuk", false)
	budi := e.user("budi", "member")
	e.member(p, budi)
	l := newID()
	e.exec(`INSERT INTO labels (id, project_id, name, color) VALUES ($1, $2, 'backend', '#1760b8')`, l, p)
	it := e.item(p, "started", now.Add(-48*time.Hour), "estimate_points = 3")
	e.assign(it, budi)
	e.exec(`INSERT INTO work_item_labels (item_id, label_id) VALUES ($1, $2)`, it, l)
	dn := e.item(p, "done", now.Add(-48*time.Hour), "")
	e.hist(p, dn, "done", "move", time.Date(2026, 11, 24, 2, 0, 0, 0, time.UTC))
	// An ended cycle (23 Nov - 6 Dec) with it (open) and dn (done on 24 Nov), 3 points each.
	cy := newID()
	e.exec(`INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by) VALUES ($1, $2, 'Sprint 1', '2026-11-23', '2026-12-06', $3)`, cy, p, e.admin)
	for _, x := range []uuid.UUID{it, dn} {
		e.exec(`INSERT INTO item_scope_history (id, project_id, item_id, cycle_id, estimate_points, source, at) VALUES ($1, $2, $3, $4, 3, 'patch', '2026-11-23T02:00:00Z')`,
			newID(), p, x, cy)
	}

	rec := get(e.h, e.c, projectPath(p, rangeQ("2026-12-01", "2026-12-12")))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var body map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, []string{"by_assignee", "by_category", "by_label", "by_status", "created_vs_done", "generated_at", "progress", "range", "totals", "velocity"}, keysOf(t, body))
	assert.Equal(t, []string{"bucket", "from", "to"}, keysOf(t, body["range"]))
	assert.Equal(t, []string{"done", "modules", "total"}, keysOf(t, body["progress"]))
	assert.Equal(t, []string{"cancelled", "created", "done", "open", "overdue"}, keysOf(t, body["totals"]))
	assert.Equal(t, []string{"category", "count"}, keysOf(t, firstOf(t, body["by_category"])))
	assert.Equal(t, []string{"category", "count", "name", "status_id"}, keysOf(t, firstOf(t, body["by_status"])))
	assert.Equal(t, []string{"done", "name", "open", "open_points", "user_id"}, keysOf(t, firstOf(t, body["by_assignee"])))
	assert.Equal(t, []string{"color", "label_id", "name", "open"}, keysOf(t, firstOf(t, body["by_label"])))
	assert.Equal(t, []string{"cancelled", "created", "done", "start"}, keysOf(t, firstOf(t, body["created_vs_done"])))
	assert.Equal(t, []string{"average_last_3", "cycles", "metric"}, keysOf(t, body["velocity"]))
	assert.Equal(t, []string{"committed", "completed", "end_date", "id", "name", "start_date"}, keysOf(t, firstOf(t, body["velocity"].(map[string]any)["cycles"])))
	assert.Equal(t, "2026-12-12T03:00:00Z", body["generated_at"])
	vel := body["velocity"].(map[string]any)
	assert.Equal(t, "points", vel["metric"])
	assert.Equal(t, 3.0, vel["average_last_3"], "velocity ignores the filter and the range (R10)")
}

// TestAnalyticsLimiterSharedByBothEndpoints (G84): one per-user budget over
// the overview and the project endpoint together.
func TestAnalyticsLimiterSharedByBothEndpoints(t *testing.T) {
	e := newEnv(t)
	p := e.project("LS", "Bersama", false)
	u := e.user("ls", "member")
	c := e.cookie(u)
	for i := range analytics.PerMinute {
		path := "/api/analytics/overview"
		if i%2 == 1 {
			path = projectPath(p, nil)
		}
		require.Equal(t, http.StatusOK, get(e.h, c, path).Code, "request %d", i)
	}
	rec := get(e.h, c, projectPath(p, nil))
	require.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Equal(t, apiErr{"rate_limited", "Terlalu banyak permintaan. Coba lagi sebentar lagi."}, errOf(t, rec))
	assert.Equal(t, http.StatusTooManyRequests, get(e.h, c, "/api/analytics/overview").Code)
	// The limiter runs before the visibility check: a hidden project is
	// limited the same way, so the 429 is no oracle.
	assert.Equal(t, http.StatusTooManyRequests, get(e.h, c, projectPath(newID(), nil)).Code)
}

// TestAnalyticsProjectConcurrencyCapAndTimeout: the project endpoint takes
// the same MaxConcurrent slots as the overview, and a statement timeout is
// 503 analytics_timeout.
func TestAnalyticsProjectConcurrencyCapAndTimeout(t *testing.T) {
	e := newEnv(t)
	p := e.project("PC", "Slot", false)
	cfg := e.pool.Config()
	cfg.MaxConns = int32(analytics.MaxConcurrent) + 4
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	h := analytics.NewHandlers(pool, auth.NewSessions(pool)).WithClock(func() time.Time { return now }).
		WithLimiter(httpx.NewRateLimiter(1000)).WithStatementTimeout(20 * time.Second)
	r := chi.NewRouter()
	r.Route("/api", h.Mount)

	release := blockHistory(t, e.pool)
	codes := make(chan int, analytics.MaxConcurrent)
	for i := range analytics.MaxConcurrent {
		c := e.cookie(e.user(fmt.Sprintf("pc%d", i), "member"))
		path := projectPath(p, nil)
		if i == 0 {
			path = "/api/analytics/overview" // one slot pool for both endpoints
		}
		go func() { codes <- get(r, c, path).Code }()
	}
	waitFor(t, "every slot taken", func() bool { return analytics.InFlight(h) == analytics.MaxConcurrent })
	rec := get(r, e.c, projectPath(p, nil))
	require.Equal(t, http.StatusServiceUnavailable, rec.Code, rec.Body.String())
	assert.Equal(t, "analytics_timeout", errOf(t, rec).Code)
	release()
	for range analytics.MaxConcurrent {
		assert.Equal(t, http.StatusOK, <-codes)
	}
	assert.Zero(t, analytics.InFlight(h))

	short := analytics.NewHandlers(pool, auth.NewSessions(pool)).WithClock(func() time.Time { return now }).
		WithStatementTimeout(100 * time.Millisecond)
	sr := chi.NewRouter()
	sr.Route("/api", short.Mount)
	release = blockHistory(t, e.pool)
	defer release()
	start := time.Now()
	rec = get(sr, e.c, projectPath(p, nil))
	require.Equal(t, http.StatusServiceUnavailable, rec.Code, rec.Body.String())
	assert.Less(t, time.Since(start), 3*time.Second)
	assert.Equal(t, apiErr{"analytics_timeout", "Analitik terlalu lama dihitung. Persempit rentang atau filter."}, errOf(t, rec))
}

// TestAnalyticsHistoryThinningIsLossless: ListAnalyticsHistory returns only
// the rows into done/cancelled in the range and their immediate predecessors
// (also from before the range). Compute on them equals Compute on every raw
// non-reassign row of the item set, for random histories with reassign rows, rows sharing one
// timestamp and rows on the range edges, of board, archived, pending and
// deleted items (the query returns the last two kinds' rows; Compute must
// ignore them).
func TestAnalyticsHistoryThinningIsLossless(t *testing.T) {
	e := newEnv(t)
	p := e.project("THN", "Tipis", false)
	ctx := context.Background()
	fromT, toT := wibDate("2026-12-01"), wibDate("2026-12-11")
	rnd := rand.New(rand.NewPCG(7, 11))
	names := []string{"backlog", "unstarted", "started", "review", "done", "done2", "cancelled"}
	times := []time.Time{fromT.Add(-48 * time.Hour), fromT.Add(-time.Second), fromT, fromT.Add(time.Hour), fromT.Add(30 * time.Hour),
		fromT.Add(30 * time.Hour), fromT.Add(100 * time.Hour), toT.Add(-time.Second), toT, toT.Add(time.Hour)}
	for i := range 60 {
		set := []string{"", "", "", "archived_at = now()", "intake_state = 'pending'", "deleted_at = now()"}[i%6]
		it := e.item(p, "started", fromT.Add(-72*time.Hour), set)
		at := rnd.Perm(len(times))[:2+rnd.IntN(len(times)-2)]
		sort.Ints(at)
		for _, j := range at {
			src := "move"
			if rnd.IntN(5) == 0 {
				src = "reassign"
			}
			e.hist(p, it, names[rnd.IntN(len(names))], src, times[j])
		}
	}
	// The row after a done shares its timestamp: the done's predecessor is the
	// "started" row, not the later "review" one.
	tie := e.item(p, "review", fromT.Add(-72*time.Hour), "")
	e.hist(p, tie, "done", "move", fromT.Add(time.Hour))
	e.hist(p, tie, "started", "move", fromT.Add(2*time.Hour))
	e.hist(p, tie, "done", "move", fromT.Add(30*time.Hour))
	e.hist(p, tie, "review", "move", fromT.Add(30*time.Hour))
	q := dbq.New(e.pool)
	its, err := items.LoadProjectForAnalytics(ctx, q, p)
	require.NoError(t, err)
	sts, err := q.ListStatuses(ctx, p)
	require.NoError(t, err)
	toRows := func(sql string, args ...any) []analytics.HistoryRow {
		rows, err := e.pool.Query(ctx, sql, args...)
		require.NoError(t, err)
		out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (analytics.HistoryRow, error) {
			var h analytics.HistoryRow
			err := r.Scan(&h.ID, &h.ItemID, &h.Category, &h.At)
			return h, err
		})
		require.NoError(t, err)
		return out
	}
	for _, rg := range []analytics.Range{dayRange("2026-12-01", "2026-12-10"), dayRange("2026-12-02", "2026-12-02"), dayRange("2026-12-05", "2026-12-10")} {
		in := analytics.Input{Items: its, Range: rg, Today: wibDate("2026-12-12"), Spec: emptySpec, Users: map[uuid.UUID]string{},
			Ctx: filter.Ctx{Today: wibDate("2026-12-12"), Category: map[uuid.UUID]string{}}}
		for _, s := range sts {
			in.Statuses = append(in.Statuses, analytics.StatusInfo{ID: s.ID, Name: s.Name, Category: s.Category})
			in.Ctx.Category[s.ID] = s.Category
		}
		full := in
		full.History = toRows(`SELECT h.id, h.item_id, h.to_category, h.at FROM item_status_history h JOIN work_items w ON w.id = h.item_id
			WHERE h.project_id = $1 AND h.source <> 'reassign' AND h.at < $2
			  AND w.deleted_at IS NULL AND (w.intake_state IS NULL OR w.intake_state = 'accepted')`, p, rg.End())
		thin := in
		thin.History = toRows(dbq.ListAnalyticsHistorySQL, p, rg.From, rg.End())
		want, got := analytics.Compute(full), analytics.Compute(thin)
		assert.Equal(t, want.CreatedVsDone, got.CreatedVsDone)
		assert.Equal(t, want.Totals, got.Totals)
		assert.Equal(t, want.ByAssignee, got.ByAssignee)
		assert.Less(t, len(thin.History), len(full.History), "some rows are left out")
		assert.Positive(t, want.Totals.Done+want.Totals.Cancelled)
	}
}
