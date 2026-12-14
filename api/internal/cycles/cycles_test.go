package cycles_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/cycles"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/items"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
	"pmapp/internal/wib"
)

const baseURL = "http://localhost:8780"

const (
	msgLength  = "Siklus harus 1–60 hari."
	msgName    = "Nama siklus 1–80 karakter."
	msgOverlap = "Tanggal siklus bertumpuk dengan Sprint 1."
)

type env struct {
	t    *testing.T
	pool *pgxpool.Pool
	h    http.Handler
	c    *http.Cookie
	pid  uuid.UUID
	now  time.Time // the handlers' clock; 15 Des 2026 10:00 WIB unless a test moves it
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool, now: time.Date(2026, 12, 15, 3, 0, 0, 0, time.UTC)}
	e.h = server.New(server.Deps{Pool: pool, BaseURL: baseURL, Now: func() time.Time { return e.now },
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}})
	e.user("a@x.test", "Admin", "admin")
	e.c = e.login("a@x.test")
	e.pid = e.project(e.c, "CYC", false)
	return e
}

func (e *env) user(email, name, role string) uuid.UUID {
	e.t.Helper()
	var id uuid.UUID
	require.NoError(e.t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		id, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: email, Name: name, Password: "rahasia123", Role: role})
		return err
	}))
	return id
}

func (e *env) do(method, path, body string, c *http.Cookie) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e *env) login(email string) *http.Cookie {
	e.t.Helper()
	rec := e.do("POST", "/api/auth/login", `{"email":"`+email+`","password":"rahasia123"}`, nil)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	for _, c := range rec.Result().Cookies() {
		if c.Name == "pm_session" {
			return c
		}
	}
	e.t.Fatal("no cookie")
	return nil
}

func (e *env) project(c *http.Cookie, key string, private bool) uuid.UUID {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"name": "Proyek " + key, "key": key, "is_private": private})
	rec := e.do("POST", "/api/projects", string(b), c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var p struct{ ID uuid.UUID }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &p))
	return p.ID
}

func (e *env) post(pid uuid.UUID, body map[string]any) *httptest.ResponseRecorder {
	b, _ := json.Marshal(body)
	return e.do("POST", "/api/projects/"+pid.String()+"/cycles", string(b), e.c)
}

// mustCreate creates a cycle of e.pid (cycleIn for another project).
func (e *env) mustCreate(name, start, end string) cycles.Cycle {
	e.t.Helper()
	return e.cycleIn(e.pid, name, start, end)
}

func (e *env) patch(id uuid.UUID, body string, c *http.Cookie) *httptest.ResponseRecorder {
	return e.do("PATCH", "/api/cycles/"+id.String(), body, c)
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

func (e *env) events(pid uuid.UUID) []events.Event {
	e.t.Helper()
	evs, err := events.LoadSince(context.Background(), e.pool, pid, 0, 100000)
	require.NoError(e.t, err)
	return evs
}

func ofType(evs []events.Event, typ string) []events.Event {
	var out []events.Event
	for _, ev := range evs {
		if ev.Type == typ {
			out = append(out, ev)
		}
	}
	return out
}

func keys(t *testing.T, raw []byte) []string {
	t.Helper()
	var m map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(raw, &m), string(raw))
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}

var dtoKeys = []string{"id", "project_id", "name", "goal", "start_date", "end_date", "version", "created_at"}

func TestCycleCreateRules(t *testing.T) {
	e := newEnv(t)
	s1 := e.mustCreate("Sprint 1", "2026-12-01", "2026-12-14")
	assert.Equal(t, "Sprint 1", s1.Name)
	assert.Equal(t, "2026-12-01", s1.StartDate)
	assert.Equal(t, "2026-12-14", s1.EndDate)
	assert.Equal(t, int64(1), s1.Version)
	assert.Nil(t, s1.Goal)
	assert.Equal(t, e.pid, s1.ProjectID)

	for name, tc := range map[string]struct {
		body map[string]any
		code int
		want apiErr
	}{
		"61 days":     {map[string]any{"name": "Panjang", "start_date": "2027-01-01", "end_date": "2027-03-02"}, 422, apiErr{"invalid_cycle", msgLength}},
		"end < start": {map[string]any{"name": "Mundur", "start_date": "2027-01-10", "end_date": "2027-01-09"}, 422, apiErr{"invalid_cycle", msgLength}},
		"overlap":     {map[string]any{"name": "Tumpuk", "start_date": "2026-12-10", "end_date": "2026-12-20"}, 409, apiErr{"cycle_overlap", msgOverlap}},
		"same last day": {map[string]any{"name": "Tumpuk", "start_date": "2026-12-14", "end_date": "2026-12-20"}, 409,
			apiErr{"cycle_overlap", msgOverlap}},
		"covers it":  {map[string]any{"name": "Besar", "start_date": "2026-11-20", "end_date": "2026-12-31"}, 409, apiErr{"cycle_overlap", msgOverlap}},
		"blank name": {map[string]any{"name": "   ", "start_date": "2027-01-01", "end_date": "2027-01-02"}, 422, apiErr{"invalid_cycle_name", msgName}},
		"long name": {map[string]any{"name": strings.Repeat("n", 81), "start_date": "2027-01-01", "end_date": "2027-01-02"}, 422,
			apiErr{"invalid_cycle_name", msgName}},
		"long goal": {map[string]any{"name": "G", "goal": strings.Repeat("g", 501), "start_date": "2027-01-01", "end_date": "2027-01-02"}, 422,
			apiErr{"invalid_cycle_goal", "Tujuan siklus maksimal 500 karakter."}},
		"no end":   {map[string]any{"name": "X", "start_date": "2027-01-01"}, 422, apiErr{"invalid_cycle_date", "Tanggal tidak valid. Pilih ulang tanggal mulai dan selesai."}},
		"bad date": {map[string]any{"name": "X", "start_date": "1 Jan", "end_date": "2027-01-02"}, 422, apiErr{"invalid_cycle_date", "Tanggal tidak valid. Pilih ulang tanggal mulai dan selesai."}},
	} {
		rec := e.post(e.pid, tc.body)
		require.Equal(t, tc.code, rec.Code, name+": "+rec.Body.String())
		assert.Equal(t, tc.want, errOf(t, rec), name)
	}

	// The day after Sprint 1 ends is free; 60 days is the longest; 1 day is fine.
	n := len(ofType(e.events(e.pid), events.CycleCreated))
	rec := e.post(e.pid, map[string]any{"name": "  Sprint 2 ", "goal": " Rilis ", "start_date": "2026-12-15", "end_date": "2026-12-28"})
	require.Equal(t, 201, rec.Code, rec.Body.String())
	assert.ElementsMatch(t, dtoKeys, keys(t, rec.Body.Bytes()))
	var s2 cycles.Cycle
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &s2))
	assert.Equal(t, "Sprint 2", s2.Name, "trimmed")
	require.NotNil(t, s2.Goal)
	assert.Equal(t, "Rilis", *s2.Goal)
	e.mustCreate("Panjang", "2027-01-01", "2027-03-01")
	e.mustCreate("Sehari", "2027-03-02", "2027-03-02")

	evs := ofType(e.events(e.pid), events.CycleCreated)
	require.Len(t, evs, n+3)
	ev := evs[n]
	assert.Equal(t, s2.ID, ev.EntityID)
	assert.Equal(t, int64(1), ev.Version)
	assert.ElementsMatch(t, dtoKeys, keys(t, ev.Payload), "cycle.created payload keys")
	var payload cycles.Cycle
	require.NoError(t, json.Unmarshal(ev.Payload, &payload))
	assert.Equal(t, s2, payload)

	// Another project's cycles never overlap this one's.
	other := e.project(e.c, "OTH", false)
	require.Equal(t, 201, e.post(other, map[string]any{"name": "Sprint 1", "start_date": "2026-12-01", "end_date": "2026-12-14"}).Code)
}

func TestCyclePatch(t *testing.T) {
	e := newEnv(t)
	s1 := e.mustCreate("Sprint 1", "2026-12-01", "2026-12-14")
	s2 := e.mustCreate("Sprint 2", "2026-12-15", "2026-12-28")

	rec := e.patch(s2.ID, `{"name":"Sprint Dua","goal":"Selesaikan API"}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var got cycles.Cycle
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, "Sprint Dua", got.Name)
	assert.Equal(t, "Selesaikan API", *got.Goal)
	assert.Equal(t, int64(2), got.Version)
	evs := ofType(e.events(e.pid), events.CycleUpdated)
	require.Len(t, evs, 1)
	assert.Equal(t, int64(2), evs[0].Version)
	assert.ElementsMatch(t, dtoKeys, keys(t, evs[0].Payload))

	// No change: no bump, no event. Clearing the goal with null works.
	rec = e.patch(s2.ID, `{"name":" Sprint Dua "}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, int64(2), got.Version)
	assert.Len(t, ofType(e.events(e.pid), events.CycleUpdated), 1)
	rec = e.patch(s2.ID, `{"goal":null}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Nil(t, got.Goal)

	// Dates: checked against the stored other side and against the other
	// cycles, never against itself.
	rec = e.patch(s2.ID, `{"start_date":"2026-12-14"}`, e.c)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"cycle_overlap", msgOverlap}, errOf(t, rec))
	rec = e.patch(s2.ID, `{"end_date":"2027-02-14"}`, e.c)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"invalid_cycle", msgLength}, errOf(t, rec))
	rec = e.patch(s2.ID, `{"end_date":null}`, e.c)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_cycle_date", errOf(t, rec).Code)
	rec = e.patch(s1.ID, `{"start_date":"2026-11-30","end_date":"2026-12-13"}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, "2026-11-30", got.StartDate)
	assert.Equal(t, "2026-12-13", got.EndDate)
	rec = e.patch(s2.ID, `{"name":""}`, e.c)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"invalid_cycle_name", msgName}, errOf(t, rec))

	// Unknown cycle, and a cycle of a private project for a non-member: 404.
	rec = e.patch(uuid.Must(uuid.NewV7()), `{"name":"x"}`, e.c)
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "cycle_not_found", errOf(t, rec).Code)
	priv := e.project(e.c, "PRV", true)
	rec = e.post(priv, map[string]any{"name": "Rahasia", "start_date": "2026-12-01", "end_date": "2026-12-14"})
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var pc cycles.Cycle
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &pc))
	e.user("m@x.test", "Mira", "member")
	mc := e.login("m@x.test")
	rec = e.patch(pc.ID, `{"name":"x"}`, mc)
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "cycle_not_found", errOf(t, rec).Code)
	b, _ := json.Marshal(map[string]any{"name": "x", "start_date": "2027-01-01", "end_date": "2027-01-02"})
	rec = e.do("POST", "/api/projects/"+priv.String()+"/cycles", string(b), mc)
	require.Equal(t, 404, rec.Code)
	// Any member may manage the cycles of a public project.
	rec = e.patch(s2.ID, `{"name":"Oleh anggota"}`, mc)
	require.Equal(t, 200, rec.Code, rec.Body.String())
}

func TestCycleStateWIB(t *testing.T) {
	today := wib.Today(time.Date(2026, 12, 14, 17, 0, 0, 0, time.UTC)) // 15 Des WIB
	for _, tc := range []struct {
		start, end, want string
	}{
		{"2026-12-01", "2026-12-14", "ended"},
		{"2026-12-15", "2026-12-28", "current"},
		{"2026-12-29", "2027-01-04", "upcoming"},
		{"2026-12-15", "2026-12-15", "current"},
		{"2026-12-14", "2026-12-15", "current"},
		{"2026-12-16", "2026-12-16", "upcoming"},
	} {
		got := cycles.State(cycles.Cycle{StartDate: tc.start, EndDate: tc.end}, today)
		assert.Equal(t, tc.want, got, tc.start+".."+tc.end)
	}
	// One second earlier it is still 14 Des WIB.
	before := wib.Today(time.Date(2026, 12, 14, 16, 59, 59, 0, time.UTC))
	assert.Equal(t, "current", cycles.State(cycles.Cycle{StartDate: "2026-12-01", EndDate: "2026-12-14"}, before))
	assert.Equal(t, "upcoming", cycles.State(cycles.Cycle{StartDate: "2026-12-15", EndDate: "2026-12-28"}, before))
}

func TestSnapshotCycles(t *testing.T) {
	e := newEnv(t)
	s2 := e.mustCreate("Sprint 2", "2026-12-15", "2026-12-28")
	s1 := e.mustCreate("Sprint 1", "2026-12-01", "2026-12-14")
	other := e.project(e.c, "OTH", false)
	require.Equal(t, 201, e.post(other, map[string]any{"name": "Lain", "start_date": "2026-12-01", "end_date": "2026-12-14"}).Code)

	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var snap struct {
		Cycles []json.RawMessage `json:"cycles"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &snap))
	require.Len(t, snap.Cycles, 2)
	var got []cycles.Cycle
	for _, raw := range snap.Cycles {
		assert.ElementsMatch(t, dtoKeys, keys(t, raw))
		var c cycles.Cycle
		require.NoError(t, json.Unmarshal(raw, &c))
		got = append(got, c)
	}
	assert.Equal(t, []uuid.UUID{s1.ID, s2.ID}, []uuid.UUID{got[0].ID, got[1].ID}, "ordered by start date")
	assert.Equal(t, s1, got[0])

	// Empty project: [] (never null).
	rec = e.do("GET", "/api/projects/"+e.project(e.c, "EMP", false).String()+"/snapshot", "", e.c)
	require.Equal(t, 200, rec.Code)
	assert.Contains(t, rec.Body.String(), `"cycles":[]`)
}

// --- Task 17: burndown, progress, carry-over, cycle delete ---

// cycleIn creates a cycle of pid and returns it.
func (e *env) cycleIn(pid uuid.UUID, name, start, end string) cycles.Cycle {
	e.t.Helper()
	rec := e.post(pid, map[string]any{"name": name, "start_date": start, "end_date": end})
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var c cycles.Cycle
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &c))
	return c
}

// item creates an item of e.pid with the given fields.
func (e *env) item(title string, fields map[string]any) items.DTO {
	e.t.Helper()
	body := map[string]any{"title": title}
	for k, v := range fields {
		body[k] = v
	}
	b, _ := json.Marshal(body)
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/items", string(b), e.c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	return d
}

func (e *env) exec(q string, args ...any) {
	e.t.Helper()
	_, err := e.pool.Exec(context.Background(), q, args...)
	require.NoError(e.t, err)
}

func (e *env) statusOf(category string) uuid.UUID {
	e.t.Helper()
	st, err := dbq.New(e.pool).StatusByCategory(context.Background(), dbq.StatusByCategoryParams{ProjectID: e.pid, Category: category})
	require.NoError(e.t, err)
	return st.ID
}

// setStatus puts the item in the first status of a category (test shortcut:
// the history rows of the burndown tests are written explicitly).
func (e *env) setStatus(id uuid.UUID, category string) {
	e.exec(`UPDATE work_items SET status_id = $2 WHERE id = $1`, id, e.statusOf(category))
}

// statusRow writes an item_status_history row entering category at at.
func (e *env) statusRow(id uuid.UUID, category string, at time.Time) {
	e.exec(`INSERT INTO item_status_history (id, project_id, item_id, to_status_id, to_status_name, to_category, source, at)
		SELECT $1, w.project_id, w.id, s.id, s.name, s.category, 'move', $4
		FROM work_items w JOIN statuses s ON s.project_id = w.project_id AND s.category = $3
		WHERE w.id = $2 ORDER BY s.position LIMIT 1`, uuid.Must(uuid.NewV7()), id, category, at)
}

// backdate moves every history row of the items to at.
func (e *env) backdate(at time.Time, ids ...uuid.UUID) {
	e.exec(`UPDATE item_scope_history SET at = $1 WHERE item_id = ANY($2)`, at, ids)
	e.exec(`UPDATE item_status_history SET at = $1 WHERE item_id = ANY($2)`, at, ids)
}

func (e *env) cycleOf(id uuid.UUID) *uuid.UUID {
	e.t.Helper()
	var c *uuid.UUID
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT cycle_id FROM work_items WHERE id = $1`, id).Scan(&c))
	return c
}

func (e *env) version(id uuid.UUID) int64 {
	e.t.Helper()
	var v int64
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT version FROM work_items WHERE id = $1`, id).Scan(&v))
	return v
}

type scopeRow struct {
	CycleID *uuid.UUID
	Removed bool
	Source  string
}

// lastScope is the item's last item_scope_history row.
func (e *env) lastScope(id uuid.UUID) scopeRow {
	e.t.Helper()
	var r scopeRow
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT cycle_id, removed, source FROM item_scope_history WHERE item_id = $1 ORDER BY at DESC, id DESC LIMIT 1`, id).
		Scan(&r.CycleID, &r.Removed, &r.Source))
	return r
}

func (e *env) getBurndown(id uuid.UUID, metric string, c *http.Cookie) (*httptest.ResponseRecorder, cycles.Burndown) {
	path := "/api/cycles/" + id.String() + "/burndown"
	if metric != "" {
		path += "?metric=" + metric
	}
	rec := e.do("GET", path, "", c)
	var b cycles.Burndown
	if rec.Code == 200 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &b))
	}
	return rec, b
}

// The two-day timeline of TestBurndownTwoDays, written through the API and
// SQL with explicit at values: the endpoint answers what Compute answers.
func TestBurndownEndpointMatchesCompute(t *testing.T) {
	e := newEnv(t)
	e.now = time.Date(2026, 12, 13, 3, 0, 0, 0, time.UTC)
	c := e.cycleIn(e.pid, "Sprint 1", "2026-12-14", "2026-12-15")
	a := e.item("A", map[string]any{"cycle_id": c.ID, "estimate_points": 3})
	b := e.item("B", map[string]any{"cycle_id": c.ID, "estimate_points": 5})
	e.backdate(time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC), a.ID, b.ID)
	e.statusRow(a.ID, "done", time.Date(2026, 12, 14, 16, 59, 0, 0, time.UTC))
	e.statusRow(b.ID, "done", time.Date(2026, 12, 14, 17, 1, 0, 0, time.UTC))
	e.now = twoDaysNow

	for _, metric := range []string{"points", "count", ""} {
		rec, got := e.getBurndown(c.ID, metric, e.c)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		want := cycles.Compute(twoDays().input("2026-12-14", "2026-12-15", twoDaysNow, metric))
		assert.Equal(t, want, got, "metric %q", metric)
	}
	_, got := e.getBurndown(c.ID, "", e.c)
	assert.Equal(t, "points", got.Metric)
	requireDays(t, []wantDay{{"2026-12-14", ip(8), ip(5), 8}, {"2026-12-15", ip(8), ip(0), 0}}, got.Days, "endpoint")
	rec := e.do("GET", "/api/cycles/"+c.ID.String()+"/burndown", "", e.c)
	assert.JSONEq(t, `{"metric":"points","days":[{"date":"2026-12-14","scope":8,"remaining":5,"ideal":8},
		{"date":"2026-12-15","scope":8,"remaining":0,"ideal":0}],"current":{"scope":8,"remaining":0,"done":8}}`, rec.Body.String())

	rec, _ = e.getBurndown(c.ID, "hours", e.c)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_metric", errOf(t, rec).Code)
	rec, _ = e.getBurndown(uuid.Must(uuid.NewV7()), "", e.c)
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "cycle_not_found", errOf(t, rec).Code)

	// A cycle of a private project is hidden from a non-member.
	priv := e.project(e.c, "PRV", true)
	pc := e.cycleIn(priv, "Rahasia", "2026-12-14", "2026-12-15")
	e.user("m@x.test", "Mira", "member")
	rec, _ = e.getBurndown(pc.ID, "", e.login("m@x.test"))
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "cycle_not_found", errOf(t, rec).Code)
}

func TestDeleteCycleDetaches(t *testing.T) {
	e := newEnv(t)
	c := e.cycleIn(e.pid, "Sprint 1", "2026-12-15", "2026-12-28")
	in := map[string]any{"cycle_id": c.ID}
	live := []items.DTO{e.item("a", in), e.item("b", in), e.item("c", map[string]any{"cycle_id": c.ID, "estimate_points": 2})}
	arch := e.item("arsip", in)
	e.setStatus(arch.ID, "done")
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id = $1`, arch.ID)
	del := e.item("hapus", in)
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+del.ID.String(), "", e.c).Code)
	archV := e.version(arch.ID)
	n := len(e.events(e.pid))

	// Unknown cycle: 404.
	require.Equal(t, 404, e.do("DELETE", "/api/cycles/"+uuid.Must(uuid.NewV7()).String(), "", e.c).Code)

	rec := e.do("DELETE", "/api/cycles/"+c.ID.String(), "", e.c)
	require.Equal(t, 204, rec.Code, rec.Body.String())

	for _, id := range []uuid.UUID{live[0].ID, live[1].ID, live[2].ID, arch.ID, del.ID} {
		assert.Nil(t, e.cycleOf(id), "every item is detached, archived and deleted ones too")
		r := e.lastScope(id)
		assert.Equal(t, items.ScopeCycleDelete, r.Source)
		assert.Nil(t, r.CycleID)
		assert.Equal(t, id == del.ID, r.Removed, "removed only for the deleted item")
	}
	assert.Equal(t, archV+1, e.version(arch.ID))

	evs := e.events(e.pid)[n:]
	upd := ofType(evs, events.ItemUpdated)
	require.Len(t, upd, 3, "one item.updated per live item; nothing for the archived and deleted ones")
	for i, ev := range upd {
		assert.Equal(t, live[i].ID, ev.EntityID)
		assert.Equal(t, live[i].Version+1, ev.Version)
		assert.NotContains(t, string(ev.Payload), `"cycle_id"`)
	}
	del0 := ofType(evs, events.CycleDeleted)
	require.Len(t, del0, 1)
	assert.JSONEq(t, `{"id":"`+c.ID.String()+`"}`, string(del0[0].Payload))
	assert.Empty(t, ofType(evs, events.ProjectResync))

	rec, _ = e.getBurndown(c.ID, "", e.c)
	assert.Equal(t, 404, rec.Code)
	snap := e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", "", e.c)
	assert.Contains(t, snap.Body.String(), `"cycles":[]`)

	// 101 items: one project.resync, no per-item event.
	c2 := e.cycleIn(e.pid, "Sprint 2", "2026-12-29", "2027-01-11")
	ids := make([]uuid.UUID, 101)
	for i := range ids {
		ids[i] = e.item(fmt.Sprintf("t%d", i), map[string]any{"cycle_id": c2.ID}).ID
	}
	n = len(e.events(e.pid))
	require.Equal(t, 204, e.do("DELETE", "/api/cycles/"+c2.ID.String(), "", e.c).Code)
	evs = e.events(e.pid)[n:]
	assert.Empty(t, ofType(evs, events.ItemUpdated))
	rs := ofType(evs, events.ProjectResync)
	require.Len(t, rs, 1)
	assert.JSONEq(t, `{"reason":"cycle_deleted","items":101}`, string(rs[0].Payload))
	assert.Len(t, ofType(evs, events.CycleDeleted), 1)
	for _, id := range ids {
		assert.Nil(t, e.cycleOf(id))
	}
	assert.Equal(t, 101, e.count(`SELECT count(*) FROM item_scope_history WHERE item_id = ANY($1) AND source = 'cycle_delete'`, ids))
}

func (e *env) count(q string, args ...any) int {
	e.t.Helper()
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

func TestCarryOverMovesOnlyOpen(t *testing.T) {
	e := newEnv(t)
	e.now = time.Date(2026, 12, 10, 3, 0, 0, 0, time.UTC)
	old := e.cycleIn(e.pid, "Sprint Lama", "2026-11-01", "2026-11-14")
	s1 := e.cycleIn(e.pid, "Sprint 1", "2026-12-01", "2026-12-14")
	s2 := e.cycleIn(e.pid, "Sprint 2", "2026-12-15", "2026-12-28")
	in := map[string]any{"cycle_id": s1.ID, "estimate_points": 2}
	open := e.item("open", in)
	started := e.item("started", in)
	awaiting := e.item("awaiting", in)
	done := e.item("done", in)
	cancelled := e.item("cancelled", in)
	gone := e.item("deleted", in)
	arch := e.item("archived", in)
	e.setStatus(started.ID, "started")
	e.setStatus(awaiting.ID, "awaiting_confirmation")
	e.setStatus(done.ID, "done")
	e.setStatus(cancelled.ID, "cancelled")
	e.setStatus(arch.ID, "done")
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id = $1`, arch.ID)
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+gone.ID.String(), "", e.c).Code)
	e.now = time.Date(2026, 12, 15, 3, 0, 0, 0, time.UTC) // Sprint 1 has ended

	carry := func(from uuid.UUID, body string) *httptest.ResponseRecorder {
		return e.do("POST", "/api/cycles/"+from.String()+"/carry-over", body, e.c)
	}
	foreign := e.cycleIn(e.project(e.c, "OTH", false), "Lain", "2026-12-15", "2026-12-28")
	n := len(e.events(e.pid))
	for name, body := range map[string]string{
		"ended":   `{"to_cycle_id":"` + old.ID.String() + `"}`,
		"foreign": `{"to_cycle_id":"` + foreign.ID.String() + `"}`,
		"itself":  `{"to_cycle_id":"` + s1.ID.String() + `"}`,
		"unknown": `{"to_cycle_id":"` + uuid.Must(uuid.NewV7()).String() + `"}`,
		"missing": `{}`,
	} {
		rec := carry(s1.ID, body)
		require.Equal(t, 422, rec.Code, name+": "+rec.Body.String())
		assert.Equal(t, apiErr{"invalid_cycle_target", "Pilih siklus yang belum berakhir."}, errOf(t, rec), name)
	}
	assert.Len(t, e.events(e.pid), n, "refused carry-overs emit nothing")
	require.Equal(t, 404, carry(uuid.Must(uuid.NewV7()), `{"to_cycle_id":"`+s2.ID.String()+`"}`).Code)

	rec := carry(s1.ID, `{"to_cycle_id":"`+s2.ID.String()+`"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"moved":3}`, rec.Body.String())
	moved := []items.DTO{open, started, awaiting}
	for _, it := range moved {
		assert.Equal(t, s2.ID, *e.cycleOf(it.ID), it.Title)
		assert.Equal(t, it.Version+1, e.version(it.ID), it.Title)
		r := e.lastScope(it.ID)
		assert.Equal(t, scopeRow{CycleID: &s2.ID, Source: items.ScopeCarryOver}, r, it.Title)
	}
	for _, it := range []items.DTO{done, cancelled, gone, arch} {
		assert.Equal(t, s1.ID, *e.cycleOf(it.ID), it.Title+" stays")
	}
	evs := e.events(e.pid)[n:]
	upd := ofType(evs, events.ItemUpdated)
	require.Len(t, upd, 3)
	for i, ev := range upd {
		assert.Equal(t, moved[i].ID, ev.EntityID)
		var d items.DTO
		require.NoError(t, json.Unmarshal(ev.Payload, &d))
		assert.Equal(t, s2.ID, *d.CycleID)
	}
	assert.Empty(t, ofType(evs, events.ProjectResync))

	// Nothing left to move: 0, no event.
	n = len(e.events(e.pid))
	rec = carry(s1.ID, `{"to_cycle_id":"`+s2.ID.String()+`"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"moved":0}`, rec.Body.String())
	assert.Len(t, e.events(e.pid), n)

	// Above 100 items: one project.resync.
	s3 := e.cycleIn(e.pid, "Sprint 3", "2026-12-29", "2027-01-11")
	for i := 0; i < 98; i++ {
		e.item(fmt.Sprintf("t%d", i), map[string]any{"cycle_id": s2.ID})
	}
	n = len(e.events(e.pid))
	rec = carry(s2.ID, `{"to_cycle_id":"`+s3.ID.String()+`"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"moved":101}`, rec.Body.String())
	evs = e.events(e.pid)[n:]
	assert.Empty(t, ofType(evs, events.ItemUpdated))
	rs := ofType(evs, events.ProjectResync)
	require.Len(t, rs, 1)
	assert.JSONEq(t, `{"reason":"cycle_carry_over","items":101}`, string(rs[0].Payload))
	assert.Equal(t, 101, e.count(`SELECT count(*) FROM work_items WHERE cycle_id = $1`, s3.ID))
}

func TestProgressSummary(t *testing.T) {
	e := newEnv(t)
	e.now = time.Date(2026, 12, 13, 3, 0, 0, 0, time.UTC)
	s1 := e.cycleIn(e.pid, "Sprint 1", "2026-12-14", "2026-12-15")
	s2 := e.cycleIn(e.pid, "Sprint 2", "2026-12-16", "2026-12-29")
	a := e.item("A", map[string]any{"cycle_id": s1.ID, "estimate_points": 3})
	b := e.item("B", map[string]any{"cycle_id": s1.ID, "estimate_points": 5})
	c := e.item("C", map[string]any{"cycle_id": s1.ID, "estimate_points": 2})
	d := e.item("D", map[string]any{"cycle_id": s2.ID, "estimate_points": 1})
	e.backdate(time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC), a.ID, b.ID, c.ID)
	e.backdate(time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC), d.ID)
	e.statusRow(a.ID, "done", time.Date(2026, 12, 14, 5, 0, 0, 0, time.UTC))
	e.statusRow(c.ID, "done", time.Date(2026, 12, 14, 5, 0, 0, 0, time.UTC))
	e.statusRow(b.ID, "done", time.Date(2026, 12, 16, 5, 0, 0, 0, time.UTC)) // after Sprint 1 ended
	e.setStatus(c.ID, "done")
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id = $1`, c.ID) // archived: still counted

	// Modules: every task but deleted and intake ones; archived ones count, so
	// progress does not drop after archiving.
	mod := func(name string) uuid.UUID {
		rec := e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"`+name+`"}`, e.c)
		require.Equal(t, 201, rec.Code, rec.Body.String())
		var m struct{ ID uuid.UUID }
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &m))
		return m.ID
	}
	web, api := mod("Web"), mod("API")
	inMod := func(title string, p int, category string) items.DTO {
		it := e.item(title, map[string]any{"module_ids": []uuid.UUID{api}, "estimate_points": p})
		e.setStatus(it.ID, category)
		return it
	}
	inMod("m-done", 3, "done")
	inMod("m-cancelled", 1, "cancelled")
	inMod("m-open", 2, "started")
	ma := inMod("m-archived", 4, "done")
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id = $1`, ma.ID)
	md := inMod("m-deleted", 5, "unstarted")
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+md.ID.String(), "", e.c).Code)
	e.item("m-unpointed", map[string]any{"module_ids": []uuid.UUID{api}}) // unstarted, no points
	// Intake requests are not on the board: pending and declined ones do not count.
	e.item("m-pending", map[string]any{"module_ids": []uuid.UUID{api}, "intake": true, "estimate_points": 7})
	dec := e.item("m-declined", map[string]any{"module_ids": []uuid.UUID{api}, "intake": true, "estimate_points": 9})
	rec := e.do("POST", "/api/items/"+dec.ID.String()+"/intake/decline", `{"notify_requester":false}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())

	e.now = time.Date(2026, 12, 17, 3, 0, 0, 0, time.UTC)
	rec = e.do("GET", "/api/projects/"+e.pid.String()+"/progress", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{
		"cycles":[
			{"cycle_id":"`+s1.ID.String()+`","metric":"points","scope":10,"remaining":5,"done":5},
			{"cycle_id":"`+s2.ID.String()+`","metric":"points","scope":1,"remaining":1,"done":0}],
		"modules":[
			{"module_id":"`+api.String()+`","total":5,"done":2,"cancelled":1,"points_total":10,"points_done":7,"points_cancelled":1},
			{"module_id":"`+web.String()+`","total":0,"done":0,"cancelled":0,"points_total":0,"points_done":0,"points_cancelled":0}]}`, rec.Body.String())

	// Empty project; hidden project.
	rec = e.do("GET", "/api/projects/"+e.project(e.c, "EMP", false).String()+"/progress", "", e.c)
	require.Equal(t, 200, rec.Code)
	assert.JSONEq(t, `{"cycles":[],"modules":[]}`, rec.Body.String())
	priv := e.project(e.c, "PRV", true)
	e.user("m@x.test", "Mira", "member")
	rec = e.do("GET", "/api/projects/"+priv.String()+"/progress", "", e.login("m@x.test"))
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "project_not_found", errOf(t, rec).Code)
}

// Every cycle write is 404 cycle_not_found for a user who cannot see the
// project (there is no read-only member role: anyone who sees it may write).
func TestCycleWritesHiddenFromNonMember(t *testing.T) {
	e := newEnv(t)
	priv := e.project(e.c, "PRV", true)
	c1 := e.cycleIn(priv, "Sprint 1", "2026-12-15", "2026-12-28")
	c2 := e.cycleIn(priv, "Sprint 2", "2026-12-29", "2027-01-11")
	e.user("m@x.test", "Mira", "member")
	mc := e.login("m@x.test")
	n := len(e.events(priv))
	for name, rec := range map[string]*httptest.ResponseRecorder{
		"delete":     e.do("DELETE", "/api/cycles/"+c1.ID.String(), "", mc),
		"carry-over": e.do("POST", "/api/cycles/"+c1.ID.String()+"/carry-over", `{"to_cycle_id":"`+c2.ID.String()+`"}`, mc),
		"patch":      e.patch(c1.ID, `{"name":"x"}`, mc),
	} {
		require.Equal(t, 404, rec.Code, name+": "+rec.Body.String())
		assert.Equal(t, "cycle_not_found", errOf(t, rec).Code, name)
	}
	assert.Len(t, e.events(priv), n)
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM cycles WHERE project_id = $1`, priv))
}

// AppSec L4: a project holds at most 500 cycles (every one is in every
// snapshot); the 501st is 422 too_many_cycles.
func TestCyclesCappedPerProject(t *testing.T) {
	e := newEnv(t)
	e.exec(`INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by)
		SELECT gen_random_uuid(), $1, 'Lama ' || g, date '2000-01-01' + g * 2, date '2000-01-01' + g * 2,
		       (SELECT created_by FROM projects WHERE id = $1)
		FROM generate_series(1, $2::int - 1) g`, e.pid, cycles.MaxCycles)
	e.mustCreate("Terakhir", "2026-12-14", "2026-12-27")
	rec := e.post(e.pid, map[string]any{"name": "Kelebihan", "start_date": "2027-01-04", "end_date": "2027-01-17"})
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"too_many_cycles", "Maksimal 500 siklus per proyek. Hapus siklus lama yang tidak dipakai."}, errOf(t, rec))
	other := e.project(e.c, "LAIN", false)
	e.cycleIn(other, "Proyek lain", "2027-01-04", "2027-01-17")
}

// Final review M3: GET /progress reads the history of running cycles only;
// an ended cycle's answer, which can no longer change, is computed once and
// then served from memory. The test proves it by changing the ended cycle's
// history behind the api's back (which no writer does: history is appended
// at the time of the write): the ended cycle keeps its answer, the running
// one follows.
func TestProgressReadsEndedCyclesOnce(t *testing.T) {
	e := newEnv(t)
	e.now = time.Date(2026, 12, 13, 3, 0, 0, 0, time.UTC)
	ended := e.cycleIn(e.pid, "Sprint 1", "2026-12-14", "2026-12-15")
	running := e.cycleIn(e.pid, "Sprint 2", "2026-12-16", "2026-12-29")
	a := e.item("A", map[string]any{"cycle_id": ended.ID})
	b := e.item("B", map[string]any{"cycle_id": running.ID})
	e.backdate(time.Date(2026, 12, 14, 2, 0, 0, 0, time.UTC), a.ID)
	e.backdate(time.Date(2026, 12, 16, 2, 0, 0, 0, time.UTC), b.ID)
	e.now = time.Date(2026, 12, 17, 3, 0, 0, 0, time.UTC)
	get := func() map[uuid.UUID]cycles.CycleProgress {
		rec := e.do("GET", "/api/projects/"+e.pid.String()+"/progress", "", e.c)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var p cycles.Progress
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
		out := map[uuid.UUID]cycles.CycleProgress{}
		for _, c := range p.Cycles {
			out[c.CycleID] = c
		}
		return out
	}
	first := get()
	assert.Equal(t, 1, first[ended.ID].Remaining)
	assert.Equal(t, 1, first[running.ID].Remaining)

	e.statusRow(a.ID, "done", time.Date(2026, 12, 14, 5, 0, 0, 0, time.UTC))
	e.statusRow(b.ID, "done", time.Date(2026, 12, 16, 5, 0, 0, 0, time.UTC))
	second := get()
	assert.Equal(t, first[ended.ID], second[ended.ID], "the ended cycle is not read again")
	assert.Equal(t, 0, second[running.ID].Remaining, "the running cycle is")
}
