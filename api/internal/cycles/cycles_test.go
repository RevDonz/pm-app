package cycles_test

import (
	"context"
	"encoding/json"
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
	"pmapp/internal/events"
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
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool}
	e.h = server.New(server.Deps{Pool: pool, BaseURL: baseURL,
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

func (e *env) mustCreate(name, start, end string) cycles.Cycle {
	e.t.Helper()
	rec := e.post(e.pid, map[string]any{"name": name, "start_date": start, "end_date": end})
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var c cycles.Cycle
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &c))
	return c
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
		"no end":   {map[string]any{"name": "X", "start_date": "2027-01-01"}, 422, apiErr{"invalid_cycle_date", "Tanggal harus berformat YYYY-MM-DD."}},
		"bad date": {map[string]any{"name": "X", "start_date": "1 Jan", "end_date": "2027-01-02"}, 422, apiErr{"invalid_cycle_date", "Tanggal harus berformat YYYY-MM-DD."}},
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
