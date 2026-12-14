package analytics_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/analytics"
	"pmapp/internal/projects"
	"pmapp/internal/testutil"
)

// Progress (owner's definition): done tasks / all tasks as of now. Cancelled,
// intake and deleted tasks are not counted; archived done tasks are.

func (e *env) module(p uuid.UUID, name string, items ...uuid.UUID) uuid.UUID {
	e.t.Helper()
	id := newID()
	e.exec(`INSERT INTO modules (id, project_id, name, created_by) VALUES ($1, $2, $3, $4)`, id, p, name, e.admin)
	for _, it := range items {
		e.exec(`INSERT INTO work_item_modules (item_id, module_id) VALUES ($1, $2)`, it, id)
	}
	return id
}

// progressProject is a project with 3 counted done tasks of 6 counted ones.
func progressProject(e *env, p uuid.UUID) (web, api, empty, cancelledOnly uuid.UUID) {
	old := now.AddDate(-2, 0, 0) // far outside every range
	done := e.item(p, "done", old, "")
	done2 := e.item(p, "done2", old, "")
	archived := e.item(p, "done", old, "archived_at = $2", old)
	open := e.item(p, "started", old, "")
	backlog := e.item(p, "backlog", old, "")
	accepted := e.item(p, "unstarted", old, "intake_state = 'accepted'")
	// Never counted.
	cancelled := e.item(p, "cancelled", old, "")
	archivedCancelled := e.item(p, "cancelled", old, "archived_at = $2", old)
	pending := e.item(p, "done", old, "intake_state = 'pending'")
	declined := e.item(p, "cancelled", old, "intake_state = 'declined', intake_declined_at = $2", old)
	snoozed := e.item(p, "done", old, "intake_state = 'snoozed', intake_snoozed_until = $2", "2027-01-01")
	deleted := e.item(p, "done", old, "deleted_at = $2", old)

	web = e.module(p, "Web", done, archived, open, cancelled, pending, deleted)
	// done is in two modules and counts in both.
	api = e.module(p, "api", done, backlog, snoozed, declined, archivedCancelled)
	empty = e.module(p, "Kosong")
	cancelledOnly = e.module(p, "Batal", cancelled)
	_, _ = done2, accepted // in no module
	return web, api, empty, cancelledOnly
}

func TestProjectProgress(t *testing.T) {
	e := newEnv(t)
	p := e.project("PRG", "Progres", false)
	web, api, empty, batal := progressProject(e, p)

	want := analytics.Progress{Done: 3, Total: 6, Modules: []analytics.ModuleShare{
		{ModuleID: &api, Name: "api", Done: 1, Total: 2},
		{ModuleID: &batal, Name: "Batal", Done: 0, Total: 0},
		{ModuleID: &empty, Name: "Kosong", Done: 0, Total: 0},
		{ModuleID: &web, Name: "Web", Done: 2, Total: 3},
		{ModuleID: nil, Name: "Tanpa modul", Done: 1, Total: 2},
	}}
	assert.Equal(t, want, report(t, e.h, e.c, p, nil).Progress)

	// The module pages (GET /progress, counted in SQL) say the same numbers.
	rec := get(e.h, e.c, "/api/projects/"+p.String()+"/progress")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var modules struct {
		Modules []struct {
			ModuleID  uuid.UUID `json:"module_id"`
			Done      int       `json:"done"`
			Total     int       `json:"total"`
			Cancelled int       `json:"cancelled"`
		} `json:"modules"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &modules))
	require.Len(t, modules.Modules, 4)
	for _, m := range modules.Modules {
		for _, w := range want.Modules {
			if w.ModuleID != nil && *w.ModuleID == m.ModuleID {
				assert.Equal(t, [2]int{w.Done, w.Total}, [2]int{m.Done, m.Total - m.Cancelled}, w.Name)
			}
		}
	}

	// Neither the range nor the filter changes it.
	for name, q := range map[string]url.Values{
		"range":  rangeQ("2026-12-01", "2026-12-02"),
		"filter": {"filter": {`{"v":1,"filters":{"q":"tidak ada yang cocok"}}`}},
	} {
		assert.Equal(t, want, report(t, e.h, e.c, p, q).Progress, name)
	}
}

func TestProjectProgressWithoutTasksOrModules(t *testing.T) {
	e := newEnv(t)
	p := e.project("KSG", "Kosong", false)
	rec := get(e.h, e.c, projectPath(p, nil))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var out struct{ Progress json.RawMessage }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	assert.JSONEq(t, `{"done":0,"total":0,"modules":[]}`, string(out.Progress))

	// Every task in a module: no "Tanpa modul" row.
	it := e.item(p, "done", now, "")
	m := e.module(p, "Semua", it)
	assert.Equal(t, analytics.Progress{Done: 1, Total: 1, Modules: []analytics.ModuleShare{{ModuleID: &m, Name: "Semua", Done: 1, Total: 1}}},
		report(t, e.h, e.c, p, nil).Progress)
}

func TestOverviewProgress(t *testing.T) {
	e := newEnv(t)
	p := e.project("PRG", "Progres", false)
	empty := e.project("KSG", "Kosong", false)
	other := e.project("LAIN", "Lain", false)
	progressProject(e, p)
	e.item(other, "done", now, "")

	for _, q := range []string{"", "?from=2026-12-01&to=2026-12-02"} {
		out := overview(t, e.h, e.c, q)
		got := map[uuid.UUID][2]int{}
		for _, r := range out.Projects {
			got[r.ID] = [2]int{r.ProgressDone, r.ProgressTotal}
		}
		assert.Equal(t, map[uuid.UUID][2]int{p: {3, 6}, empty: {0, 0}, other: {1, 1}}, got, q)
		assert.Equal(t, 4, out.Totals.ProgressDone, q)
		assert.Equal(t, 7, out.Totals.ProgressTotal, q)
	}
}

// Progress follows the same visibility as the rest of the analytics.
func TestProgressPermissions(t *testing.T) {
	e := newEnv(t)
	pub := e.project("PUB", "Umum", false)
	priv := e.project("PRV", "Rahasia", true)
	arch := e.project("ARS", "Arsip", false)
	for _, p := range []uuid.UUID{pub, priv, arch} {
		e.item(p, "done", now, "")
	}
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, arch)
	c := e.cookie(e.user("luar", "member"))

	out := overview(t, e.h, c, "")
	require.Len(t, out.Projects, 1)
	assert.Equal(t, pub, out.Projects[0].ID)
	assert.Equal(t, 1, out.Totals.ProgressTotal, "a hidden or archived project adds nothing")
	rec := get(e.h, c, projectPath(priv, nil))
	require.Equal(t, http.StatusNotFound, rec.Code)
	assert.NotContains(t, rec.Body.String(), "progress")

	// The system project is never listed nor answered.
	for _, r := range overview(t, e.h, e.c, "").Projects {
		assert.NotEqual(t, projects.SystemID, r.ID)
	}
	assert.NotEqual(t, http.StatusOK, get(e.h, e.c, projectPath(projects.SystemID, nil)).Code)

	// A token bound to one project sees that project's progress only.
	raw := testutil.InsertAPIToken(t, e.pool, e.admin, testutil.TokenOpts{Scope: "read", ProjectIDs: []uuid.UUID{priv}})
	bearer := func(path string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Authorization", "Bearer "+raw)
		rec := httptest.NewRecorder()
		e.h.ServeHTTP(rec, req)
		return rec
	}
	var ov analytics.OverviewAnalytics
	rec = bearer("/api/analytics/overview")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &ov))
	assert.EqualValues(t, 1, ov.Totals.ProgressTotal)
	assert.Equal(t, http.StatusOK, bearer(projectPath(priv, nil)).Code)
	assert.NotEqual(t, http.StatusOK, bearer(projectPath(pub, nil)).Code)
}
