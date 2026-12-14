package server_test

// Task 22: cross-feature invariants of Fase 2 (intake and archive against the
// board, search, cycles and progress) and the requests a Fase 1.1 bundle
// still sends during a rolling update (api first, then web).

import (
	"context"
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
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
	"pmapp/internal/db/dbq"
	"pmapp/internal/rank"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
	"pmapp/internal/wib"
)

const baseURL = "http://localhost:8780"

// env is one api on a fresh database with an admin session and a project.
// The handlers run on the real clock: the history rows they write are at the
// DB's now(), and the burndown reads them at the handlers' now, so the two
// must agree. Dates are relative to today (WIB).
type env struct {
	t     *testing.T
	pool  *pgxpool.Pool
	h     http.Handler
	c     *http.Cookie
	pid   uuid.UUID
	key   string
	today time.Time // WIB date
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool, key: "CMP", today: wib.Today(time.Now())}
	e.h = server.New(server.Deps{Pool: pool, BaseURL: baseURL,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}})
	require.NoError(t, db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
		_, err := auth.CreateUser(ctx, tx, auth.NewUser{Email: "a@x.test", Name: "Admin", Password: "rahasia123", Role: "admin"})
		return err
	}))
	rec := e.do("POST", "/api/auth/login", `{"email":"a@x.test","password":"rahasia123"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	for _, ck := range rec.Result().Cookies() {
		if ck.Name == auth.CookieName {
			e.c = ck
		}
	}
	require.NotNil(t, e.c)
	rec = e.do("POST", "/api/projects", `{"name":"Proyek Kompat","key":"CMP","is_private":false}`)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var p struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
	e.pid = p.ID
	return e
}

// date is today (WIB) plus days, as YYYY-MM-DD.
func (e *env) date(days int) string { return e.today.AddDate(0, 0, days).Format(time.DateOnly) }

func (e *env) do(method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Client-Mutation-Id", uuid.NewString())
	if e.c != nil {
		req.AddCookie(e.c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e *env) json(method, path string, body any) *httptest.ResponseRecorder {
	e.t.Helper()
	b, err := json.Marshal(body)
	require.NoError(e.t, err)
	return e.do(method, path, string(b))
}

// item is the subset of the item DTO these tests read; Raw keeps every key.
type item struct {
	ID             uuid.UUID   `json:"id"`
	Number         int32       `json:"number"`
	Title          string      `json:"title"`
	StatusID       uuid.UUID   `json:"status_id"`
	Version        int64       `json:"version"`
	DescriptionRev int32       `json:"description_rev"`
	StartDate      *string     `json:"start_date"`
	EstimatePoints *int16      `json:"estimate_points"`
	ParentID       *uuid.UUID  `json:"parent_id"`
	CycleID        *uuid.UUID  `json:"cycle_id"`
	ModuleIDs      []uuid.UUID `json:"module_ids"`
	IntakeState    *string     `json:"intake_state"`
	ArchivedAt     *string     `json:"archived_at"`
}

func decode[T any](t *testing.T, rec *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &v), rec.Body.String())
	return v
}

func errCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	return decode[struct {
		Error struct{ Code string } `json:"error"`
	}](t, rec).Error.Code
}

func (e *env) create(body map[string]any) item {
	e.t.Helper()
	rec := e.json("POST", "/api/projects/"+e.pid.String()+"/items", body)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	return decode[item](e.t, rec)
}

func (e *env) get(id uuid.UUID) item {
	e.t.Helper()
	rec := e.do("GET", "/api/items/"+id.String(), "")
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	return decode[struct{ Item item }](e.t, rec).Item
}

func (e *env) status(category string) uuid.UUID {
	e.t.Helper()
	st, err := dbq.New(e.pool).StatusByCategory(context.Background(), dbq.StatusByCategoryParams{ProjectID: e.pid, Category: category})
	require.NoError(e.t, err)
	return st.ID
}

func (e *env) post(path string, body any) {
	e.t.Helper()
	rec := e.json("POST", path, body)
	require.Contains(e.t, []int{200, 201, 204}, rec.Code, "%s: %s", path, rec.Body.String())
}

func (e *env) cycle(name string, start, end int) uuid.UUID {
	e.t.Helper()
	rec := e.json("POST", "/api/projects/"+e.pid.String()+"/cycles", map[string]any{"name": name, "start_date": e.date(start), "end_date": e.date(end)})
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	return decode[struct{ ID uuid.UUID }](e.t, rec).ID
}

// snapshot answers the ids of snapshot.items and snapshot.intake.
func (e *env) snapshot() (board, intake []uuid.UUID) {
	e.t.Helper()
	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", "")
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	sn := decode[struct {
		Items  []item `json:"items"`
		Intake []item `json:"intake"`
	}](e.t, rec)
	for _, it := range sn.Items {
		board = append(board, it.ID)
	}
	for _, it := range sn.Intake {
		intake = append(intake, it.ID)
	}
	return board, intake
}

// search answers the item ids GET /api/search returns for q in scope.
func (e *env) search(q, scope string) []uuid.UUID {
	e.t.Helper()
	rec := e.do("GET", "/api/search?q="+url.QueryEscape(q)+"&scope="+scope, "")
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var out []uuid.UUID
	for _, r := range decode[struct {
		Results []struct{ Item item } `json:"results"`
	}](e.t, rec).Results {
		out = append(out, r.Item.ID)
	}
	return out
}

type current struct{ Scope, Remaining, Done int }

func (e *env) burndown(cycleID uuid.UUID, metric string) current {
	e.t.Helper()
	rec := e.do("GET", "/api/cycles/"+cycleID.String()+"/burndown?metric="+metric, "")
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	return decode[struct{ Current current }](e.t, rec).Current
}

func (e *env) progress(cycleID uuid.UUID) (metric string, c current) {
	e.t.Helper()
	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/progress", "")
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	for _, cp := range decode[struct {
		Cycles []struct {
			CycleID uuid.UUID `json:"cycle_id"`
			Metric  string
			current
		}
	}](e.t, rec).Cycles {
		if cp.CycleID == cycleID {
			return cp.Metric, cp.current
		}
	}
	e.t.Fatalf("cycle %s not in /progress", cycleID)
	return "", current{}
}

func (e *env) scopeRows(itemID uuid.UUID) int {
	e.t.Helper()
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM item_scope_history WHERE item_id = $1 AND cycle_id IS NOT NULL`, itemID).Scan(&n))
	return n
}

// intakeTrio creates a pending, a snoozed and a declined intake request
// whose titles start with word.
func (e *env) intakeTrio(word string) (pending, snoozed, declined item) {
	e.t.Helper()
	pending = e.create(map[string]any{"title": word + " pending", "intake": true})
	snoozed = e.create(map[string]any{"title": word + " snoozed", "intake": true})
	e.post("/api/items/"+snoozed.ID.String()+"/intake/snooze", map[string]any{"until": e.date(5)})
	declined = e.create(map[string]any{"title": word + " declined", "intake": true})
	e.post("/api/items/"+declined.ID.String()+"/intake/decline", map[string]any{"notify_requester": false})
	for want, it := range map[string]item{"pending": pending, "snoozed": snoozed, "declined": declined} {
		got := e.get(it.ID)
		require.NotNil(e.t, got.IntakeState)
		require.Equal(e.t, want, *got.IntakeState)
	}
	return pending, snoozed, declined
}

func TestIntakeNeverOnBoardSearchOrCycles(t *testing.T) {
	e := newEnv(t)
	cyc := e.cycle("Sprint 1", -1, 5)
	board := e.create(map[string]any{"title": "alpha papan", "cycle_id": cyc, "estimate_points": 2})
	pending, snoozed, declined := e.intakeTrio("alpha")
	reqs := []item{pending, snoozed, declined}

	// Snapshot: the board has only the board item; the intake array has the
	// pending and snoozed requests (declined ones live in the Ditolak list).
	boardIDs, intakeIDs := e.snapshot()
	assert.Equal(t, []uuid.UUID{board.ID}, boardIDs)
	assert.ElementsMatch(t, []uuid.UUID{pending.ID, snoozed.ID}, intakeIDs)

	// Search, scope active: only the board item; scope intake has them.
	assert.Equal(t, []uuid.UUID{board.ID}, e.search("alpha", "active"))
	inIntake := e.search("alpha", "intake")
	for _, r := range reqs {
		assert.NotContains(t, e.search("alpha", "active"), r.ID)
		assert.Contains(t, inIntake, r.ID, "scope intake lists %s", r.Title)
	}
	assert.NotContains(t, inIntake, board.ID)

	// Cycle membership: neither PATCH nor create puts a request in a cycle.
	for _, r := range reqs {
		rec := e.json("PATCH", "/api/items/"+r.ID.String(), map[string]any{"cycle_id": cyc})
		require.Equal(t, 409, rec.Code, "%s: %s", r.Title, rec.Body.String())
		assert.Equal(t, "item_in_intake", errCode(t, rec))
		assert.Nil(t, e.get(r.ID).CycleID)
	}
	rec := e.json("POST", "/api/projects/"+e.pid.String()+"/items", map[string]any{"title": "alpha baru", "intake": true, "cycle_id": cyc})
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "item_in_intake", errCode(t, rec))

	// Burndown candidates: items with a scope row in the cycle. The requests
	// have none, so the burndown and /progress count the board item only.
	for _, r := range reqs {
		assert.Zero(t, e.scopeRows(r.ID), r.Title)
	}
	assert.Equal(t, current{Scope: 1, Remaining: 1}, e.burndown(cyc, "count"))
	assert.Equal(t, current{Scope: 2, Remaining: 2}, e.burndown(cyc, "points"))
	metric, c := e.progress(cyc)
	assert.Equal(t, "points", metric)
	assert.Equal(t, current{Scope: 2, Remaining: 2}, c)
}

func TestArchivedHiddenFromBoardAndActiveSearch(t *testing.T) {
	e := newEnv(t)
	cyc := e.cycle("Sprint 1", -1, 5)
	live := e.create(map[string]any{"title": "beta hidup", "cycle_id": cyc, "estimate_points": 2})
	arch := e.create(map[string]any{"title": "beta arsip", "cycle_id": cyc, "estimate_points": 3})
	e.post("/api/items/"+arch.ID.String()+"/move", map[string]any{"status_id": e.status("done")})
	e.post("/api/items/"+arch.ID.String()+"/archive", nil)
	require.NotNil(t, e.get(arch.ID).ArchivedAt)

	boardIDs, intakeIDs := e.snapshot()
	assert.Equal(t, []uuid.UUID{live.ID}, boardIDs, "snapshot.items lacks the archived item")
	assert.Empty(t, intakeIDs)

	assert.Equal(t, []uuid.UUID{live.ID}, e.search("beta", "active"))
	assert.Equal(t, []uuid.UUID{arch.ID}, e.search("beta", "archived"))

	// Lookup resolves an archived key, with archived_at.
	rec := e.do("GET", "/api/items/lookup?key="+e.key+"-"+strconv.Itoa(int(arch.Number)), "")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	got := decode[struct{ Item item }](t, rec).Item
	assert.Equal(t, arch.ID, got.ID)
	assert.NotNil(t, got.ArchivedAt)

	// The burndown of its cycle and /progress still count it (done).
	assert.Equal(t, current{Scope: 2, Remaining: 1, Done: 1}, e.burndown(cyc, "count"))
	assert.Equal(t, current{Scope: 5, Remaining: 2, Done: 3}, e.burndown(cyc, "points"))
	metric, c := e.progress(cyc)
	assert.Equal(t, "points", metric)
	assert.Equal(t, current{Scope: 5, Remaining: 2, Done: 3}, c)
}

// The exact bodies a Fase 1.1 tab sends (web/src of feat/fase-1-1:
// useCreateItem, useMoveItem, the field PATCHes and description.ts) keep
// working against the Fase 2 api, and never clear a Fase 2 field.
func TestFase11BundleRequestsOnFase2Api(t *testing.T) {
	e := newEnv(t)

	t.Run("PATCH title on an archived item is 409 item_archived", func(t *testing.T) {
		it := e.create(map[string]any{"title": "Diarsipkan"})
		e.post("/api/items/"+it.ID.String()+"/move", map[string]any{"status_id": e.status("done")})
		e.post("/api/items/"+it.ID.String()+"/archive", nil)
		before := e.get(it.ID)
		rec := e.do("PATCH", "/api/items/"+it.ID.String(), `{"title":"Judul baru"}`)
		require.Equal(t, 409, rec.Code, rec.Body.String())
		assert.Equal(t, "item_archived", errCode(t, rec))
		assert.Equal(t, before, e.get(it.ID))
	})

	t.Run("move to a deleted status is 422 invalid_status", func(t *testing.T) {
		it := e.create(map[string]any{"title": "Pindah"})
		rec := e.do("POST", "/api/projects/"+e.pid.String()+"/statuses", `{"name":"QA","category":"started","color":"#3b82f6"}`)
		require.Equal(t, 201, rec.Code, rec.Body.String())
		qa := decode[struct {
			Status struct{ ID uuid.UUID } `json:"status"`
		}](t, rec).Status.ID
		require.Equal(t, 204, e.do("DELETE", "/api/statuses/"+qa.String(), "").Code)
		// The Fase 1.1 board still shows the column until status.updated
		// arrives: it sends {status_id, sort_key}.
		rec = e.do("POST", "/api/items/"+it.ID.String()+"/move", `{"status_id":"`+qa.String()+`","sort_key":"n"}`)
		require.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, "invalid_status", errCode(t, rec))
		assert.Equal(t, it.StatusID, e.get(it.ID).StatusID)
	})

	t.Run("PATCH title keeps every Fase 2 field", func(t *testing.T) {
		cyc := e.cycle("Sprint K", -1, 5)
		rec := e.do("POST", "/api/projects/"+e.pid.String()+"/modules", `{"name":"Laporan"}`)
		require.Equal(t, 201, rec.Code, rec.Body.String())
		mod := decode[struct{ ID uuid.UUID }](t, rec).ID
		parent := e.create(map[string]any{"title": "Induk"})
		it := e.create(map[string]any{"title": "Anak", "start_date": e.date(0), "estimate_points": 5,
			"parent_id": parent.ID, "cycle_id": cyc, "module_ids": []uuid.UUID{mod}})
		require.NotNil(t, it.ParentID)
		require.NotNil(t, it.CycleID)
		require.Len(t, it.ModuleIDs, 1)

		// BugFields sends the whole bug object; RequesterSection and
		// AwaitingDialog send requester_name and/or requester_email.
		for _, body := range []string{`{"title":"Anak (ubah)"}`, `{"priority":"high"}`, `{"due_date":"` + e.date(3) + `"}`,
			`{"assignee_ids":[]}`, `{"label_ids":[]}`, `{"type":"bug"}`,
			`{"bug":{"severity":"major","app_version":"1.2.3","environment":"production","steps":"Buka laporan"}}`,
			`{"requester_name":"Sari"}`, `{"requester_name":"Sari","requester_email":"sari@kantor.id"}`} {
			rec := e.do("PATCH", "/api/items/"+it.ID.String(), body)
			require.Equal(t, 200, rec.Code, "%s: %s", body, rec.Body.String())
			got := decode[item](t, rec)
			assert.Equal(t, it.StartDate, got.StartDate, body)
			assert.Equal(t, it.EstimatePoints, got.EstimatePoints, body)
			assert.Equal(t, it.ParentID, got.ParentID, body)
			assert.Equal(t, it.CycleID, got.CycleID, body)
			assert.Equal(t, it.ModuleIDs, got.ModuleIDs, body)
		}
		stored := e.get(it.ID)
		assert.Equal(t, "Anak (ubah)", stored.Title)
		assert.Equal(t, []any{it.StartDate, it.EstimatePoints, it.ParentID, it.CycleID, it.ModuleIDs},
			[]any{stored.StartDate, stored.EstimatePoints, stored.ParentID, stored.CycleID, stored.ModuleIDs})
	})

	t.Run("POST without the new fields makes a board item", func(t *testing.T) {
		// useCreateItem's body: type, title, status_id, priority,
		// assignee_ids, requester_email, sort_key (undefined keys dropped).
		sortKey, err := rank.After("")
		require.NoError(t, err)
		rec := e.do("POST", "/api/projects/"+e.pid.String()+"/items",
			`{"type":"task","title":"Dari tab lama","status_id":"`+e.status("unstarted").String()+`","priority":"none","sort_key":"`+sortKey+`"}`)
		require.Equal(t, 201, rec.Code, rec.Body.String())
		var raw map[string]json.RawMessage
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
		for _, k := range []string{"intake_state", "archived_at", "cycle_id", "parent_id", "start_date", "estimate_points", "module_ids", "attachment_count"} {
			assert.NotContains(t, raw, k)
		}
		id := decode[item](t, rec).ID
		board, _ := e.snapshot()
		assert.Contains(t, board, id)
	})

	t.Run("PATCH description with expected_description_rev", func(t *testing.T) {
		it := e.create(map[string]any{"title": "Deskripsi"})
		doc := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Halo"}]}]}`
		rec := e.do("PATCH", "/api/items/"+it.ID.String(), `{"description":`+doc+`,"expected_description_rev":0}`)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		assert.Equal(t, int32(1), decode[item](t, rec).DescriptionRev)
		// A stale rev is still the 1.1 conflict flow: description.ts's
		// conflictItem reads body.item, comparing its description and taking
		// its description_rev.
		rec = e.do("PATCH", "/api/items/"+it.ID.String(), `{"description":`+doc+`,"expected_description_rev":0}`)
		require.Equal(t, 409, rec.Code, rec.Body.String())
		assert.Equal(t, "version_conflict", errCode(t, rec))
		conflict := decode[struct {
			Item struct {
				Version        int64           `json:"version"`
				DescriptionRev *int32          `json:"description_rev"`
				Description    json.RawMessage `json:"description"`
			} `json:"item"`
		}](t, rec).Item
		require.NotNil(t, conflict.DescriptionRev, rec.Body.String())
		assert.Equal(t, int32(1), *conflict.DescriptionRev)
		assert.JSONEq(t, doc, string(conflict.Description))
		assert.Positive(t, conflict.Version)
	})
}

// TestEveryEventTypeConstantUnique reads the event type constants of
// api/internal/events/types.go (the const block after "// Event types.") and
// checks their values are distinct and of the form entity.action: two
// constants with one value would make a client apply one event as another.
func TestEveryEventTypeConstantUnique(t *testing.T) {
	f, err := parser.ParseFile(token.NewFileSet(), "../events/types.go", nil, parser.ParseComments)
	require.NoError(t, err)
	seen := map[string]string{}
	shape := regexp.MustCompile(`^[a-z]+\.[a-z_]+$`)
	for _, d := range f.Decls {
		g, ok := d.(*ast.GenDecl)
		if !ok || g.Tok != token.CONST || g.Doc == nil || strings.TrimSpace(g.Doc.Text()) != "Event types." {
			continue
		}
		for _, s := range g.Specs {
			vs := s.(*ast.ValueSpec)
			for i, name := range vs.Names {
				lit, ok := vs.Values[i].(*ast.BasicLit)
				require.True(t, ok && lit.Kind == token.STRING, "%s is not a string literal", name.Name)
				v, err := strconv.Unquote(lit.Value)
				require.NoError(t, err)
				assert.Regexp(t, shape, v, name.Name)
				if other, dup := seen[v]; dup {
					t.Errorf("%s and %s are both %q", other, name.Name, v)
				}
				seen[v] = name.Name
			}
		}
	}
	// 13 Fase 1 types + 17 Fase 2 types + 4 Fase 3 page types; a new type
	// extends this count.
	assert.Len(t, seen, 34, fmt.Sprint(slices.Sorted(maps.Keys(seen))))
}
