package statuses_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/projects"
	"pmapp/internal/server"
	"pmapp/internal/statuses"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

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
	e.pid = e.project(e.c, "BIL", false)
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

// do sends a request with X-Client-Mutation-Id "cm-status".
func (e *env) do(method, path, body string, c *http.Cookie) *httptest.ResponseRecorder {
	return e.doCM(method, path, body, c, "cm-status")
}

func (e *env) doCM(method, path, body string, c *http.Cookie, cmid string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Client-Mutation-Id", cmid)
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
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

func requireErr(t *testing.T, rec *httptest.ResponseRecorder, status int, code, msg string) {
	t.Helper()
	require.Equal(t, status, rec.Code, rec.Body.String())
	got := errOf(t, rec)
	assert.Equal(t, code, got.Code)
	if msg != "" {
		assert.Equal(t, msg, got.Message)
	}
}

// list returns the project's statuses in position order, straight from the DB.
func (e *env) list() []projects.Status {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(),
		`SELECT id, name, category, position, color FROM statuses WHERE project_id=$1 ORDER BY position, id`, e.pid)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []projects.Status
	for rows.Next() {
		var s projects.Status
		require.NoError(e.t, rows.Scan(&s.ID, &s.Name, &s.Category, &s.Position, &s.Color))
		out = append(out, s)
	}
	require.NoError(e.t, rows.Err())
	return out
}

func names(ss []projects.Status) []string {
	out := make([]string, len(ss))
	for i, s := range ss {
		out[i] = s.Name
	}
	return out
}

func (e *env) byName(name string) projects.Status {
	e.t.Helper()
	for _, s := range e.list() {
		if s.Name == name {
			return s
		}
	}
	e.t.Fatalf("no status %q", name)
	return projects.Status{}
}

func (e *env) create(body string) *httptest.ResponseRecorder {
	return e.do("POST", "/api/projects/"+e.pid.String()+"/statuses", body, e.c)
}

func (e *env) patch(id uuid.UUID, body string) *httptest.ResponseRecorder {
	return e.do("PATCH", "/api/statuses/"+id.String(), body, e.c)
}

func (e *env) reorder(ids []uuid.UUID) *httptest.ResponseRecorder {
	b, _ := json.Marshal(map[string]any{"status_ids": ids})
	return e.do("PUT", "/api/projects/"+e.pid.String()+"/statuses/order", string(b), e.c)
}

func statusOf(t *testing.T, rec *httptest.ResponseRecorder) projects.Status {
	t.Helper()
	var b struct {
		Status projects.Status `json:"status"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Status
}

// statusEvents returns the payloads of the project's status.updated events.
func (e *env) statusEvents() [][]projects.Status {
	e.t.Helper()
	evs, err := events.LoadSince(context.Background(), e.pool, e.pid, 0, 100000)
	require.NoError(e.t, err)
	var out [][]projects.Status
	for _, ev := range evs {
		if ev.Type != events.StatusUpdated {
			continue
		}
		var p struct {
			Statuses []projects.Status `json:"statuses"`
		}
		require.NoError(e.t, json.Unmarshal(ev.Payload, &p))
		assert.Equal(e.t, "cm-status", ev.ClientMutationID)
		out = append(out, p.Statuses)
	}
	return out
}

func (e *env) exec(q string, args ...any) {
	e.t.Helper()
	_, err := e.pool.Exec(context.Background(), q, args...)
	require.NoError(e.t, err)
}

// item creates a task in status st through the API.
func (e *env) item(title string, st uuid.UUID) uuid.UUID {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"title": title, "status_id": st})
	// Item creates replay by mutation id, so each gets its own.
	rec := e.doCM("POST", "/api/projects/"+e.pid.String()+"/items", string(b), e.c, uuid.NewString())
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var d struct{ ID uuid.UUID }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	return d.ID
}

func assertPositions(t *testing.T, ss []projects.Status) {
	t.Helper()
	for i, s := range ss {
		assert.Equal(t, int32(i), s.Position, s.Name)
	}
}

var defaultNames = []string{"Backlog", "To Do", "In Progress", "In Review", "Menunggu Konfirmasi", "Done", "Dibatalkan"}

func TestCreateStatusPlacement(t *testing.T) {
	e := newEnv(t)
	rec := e.create(`{"name":"QA","category":"review","color":"#8b5cf6"}`)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	got := statusOf(t, rec)
	assert.Equal(t, "QA", got.Name)
	assert.Equal(t, "review", got.Category)
	assert.Equal(t, "#8b5cf6", got.Color)
	assert.Equal(t, int32(4), got.Position)
	assert.NotEqual(t, uuid.Nil, got.ID)

	want := []string{"Backlog", "To Do", "In Progress", "In Review", "QA", "Menunggu Konfirmasi", "Done", "Dibatalkan"}
	all := e.list()
	assert.Equal(t, want, names(all))
	assertPositions(t, all)

	evs := e.statusEvents()
	require.Len(t, evs, 1)
	assert.Equal(t, all, evs[0], "status.updated carries the full ordered list")
}

func TestCreateStatusFirstOfItsCategory(t *testing.T) {
	e := newEnv(t)
	review := e.byName("In Review")
	e.exec(`DELETE FROM statuses WHERE id=$1`, review.ID)
	rec := e.create(`{"name":"QA","category":"review","color":"#8b5cf6"}`)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	all := e.list()
	assert.Equal(t, []string{"Backlog", "To Do", "In Progress", "QA", "Menunggu Konfirmasi", "Done", "Dibatalkan"}, names(all))
	assertPositions(t, all)

	// A second backlog status goes after the last backlog status.
	rec = e.create(`{"name":"Ide","category":"backlog","color":"#94a3b8"}`)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	assert.Equal(t, []string{"Backlog", "Ide", "To Do", "In Progress", "QA", "Menunggu Konfirmasi", "Done", "Dibatalkan"}, names(e.list()))
}

func TestStatusNameRules(t *testing.T) {
	e := newEnv(t)
	msg := "Nama status 1–40 karakter."
	requireErr(t, e.create(`{"name":"   ","category":"started","color":"#3b82f6"}`), 422, "invalid_status_name", msg)
	requireErr(t, e.create(`{"name":"`+strings.Repeat("a", 41)+`","category":"started","color":"#3b82f6"}`), 422, "invalid_status_name", msg)
	requireErr(t, e.create(`{"name":"in progress","category":"started","color":"#3b82f6"}`), 409, "status_name_taken", "Nama status sudah dipakai di proyek ini.")
	requireErr(t, e.create(`{"name":"  IN PROGRESS ","category":"started","color":"#3b82f6"}`), 409, "status_name_taken", "")
	requireErr(t, e.create(`{"name":"Ok","category":"started","color":"blue"}`), 422, "invalid_color", "")
	requireErr(t, e.create(`{"name":"Ok","category":"archived","color":"#3b82f6"}`), 422, "invalid_status_category", "")
	requireErr(t, e.create(`{"name":"Ok","category":"started","color":"#3b82f6","x":1}`), 400, "invalid_json", "")

	// 40 runes (multi-byte) is fine, and the name is trimmed.
	rec := e.create(`{"name":"  ` + strings.Repeat("é", 40) + `  ","category":"started","color":"#3b82f6"}`)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	assert.Equal(t, strings.Repeat("é", 40), statusOf(t, rec).Name)

	// Rename onto another status's name (any case) is taken; PATCH validates too.
	todo := e.byName("To Do")
	requireErr(t, e.patch(todo.ID, `{"name":"done"}`), 409, "status_name_taken", "Nama status sudah dipakai di proyek ini.")
	requireErr(t, e.patch(todo.ID, `{"name":""}`), 422, "invalid_status_name", msg)
	requireErr(t, e.patch(todo.ID, `{"color":"#12345"}`), 422, "invalid_color", "")
	requireErr(t, e.patch(todo.ID, `{"category":"nope"}`), 422, "invalid_status_category", "")

	// Rename and recolor in one PATCH.
	rec = e.patch(todo.ID, `{"name":" Antrian ","color":"#000000"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	got := statusOf(t, rec)
	assert.Equal(t, "Antrian", got.Name)
	assert.Equal(t, "#000000", got.Color)
	assert.Equal(t, "unstarted", got.Category)
	assert.Equal(t, todo.Position, got.Position)
	evs := e.statusEvents()
	require.Len(t, evs, 2)
	assert.Equal(t, e.list(), evs[1])

	// The same name in another project is fine.
	other := e.project(e.c, "OTH", false)
	rec = e.do("POST", "/api/projects/"+other.String()+"/statuses", `{"name":"Antrian","category":"started","color":"#3b82f6"}`, e.c)
	assert.Equal(t, 201, rec.Code, rec.Body.String())

	requireErr(t, e.patch(uuid.Must(uuid.NewV7()), `{"name":"X"}`), 404, "status_not_found", "")
}

// Review Focus 4: a case-only rename of the same status is not a clash.
func TestRenameStatusCaseOnlyIsAllowed(t *testing.T) {
	e := newEnv(t)
	done := e.byName("Done")
	rec := e.patch(done.ID, `{"name":"DONE"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "DONE", statusOf(t, rec).Name)
	rec = e.patch(done.ID, `{"name":"Done"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "Done", statusOf(t, rec).Name)
}

func TestTooManyStatuses(t *testing.T) {
	e := newEnv(t)
	for i := len(defaultNames); i < 20; i++ {
		rec := e.create(`{"name":"S` + string(rune('a'+i)) + `","category":"started","color":"#3b82f6"}`)
		require.Equal(t, 201, rec.Code, rec.Body.String())
	}
	require.Len(t, e.list(), 20)
	requireErr(t, e.create(`{"name":"Satu lagi","category":"started","color":"#3b82f6"}`), 409, "too_many_statuses", "Maksimal 20 status per proyek.")
	assert.Len(t, e.list(), 20)
}

func TestCategoryChangeOnlyWhenEmpty(t *testing.T) {
	e := newEnv(t)
	review := e.byName("In Review")
	it := e.item("Dihapus", review.ID)
	e.exec(`UPDATE work_items SET deleted_at = now() WHERE id=$1`, it)
	requireErr(t, e.patch(review.ID, `{"category":"started"}`), 409, "status_not_empty", "Kosongkan status ini dulu untuk mengganti kategorinya.")
	assert.Equal(t, "review", e.byName("In Review").Category)
	assert.Empty(t, e.statusEvents())

	// A rename of a non-empty status is fine; so is restating its category.
	rec := e.patch(review.ID, `{"name":"Tinjau","category":"review"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())

	// An empty status may change category.
	e.exec(`DELETE FROM work_items WHERE id=$1`, it)
	rec = e.patch(review.ID, `{"category":"started"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "started", statusOf(t, rec).Category)
	evs := e.statusEvents()
	require.Len(t, evs, 2)
	assert.Equal(t, "started", evs[1][3].Category)
}

func TestCategoryChangeKeepsRequired(t *testing.T) {
	e := newEnv(t)
	for name, label := range map[string]string{
		"To Do": "Belum mulai", "In Progress": "Sedang dikerjakan", "Menunggu Konfirmasi": "Menunggu Konfirmasi",
		"Done": "Selesai", "Dibatalkan": "Dibatalkan",
	} {
		requireErr(t, e.patch(e.byName(name).ID, `{"category":"review"}`), 409, "status_required",
			"Proyek harus punya minimal satu status "+label+".")
	}
	// Backlog and review are optional.
	rec := e.patch(e.byName("Backlog").ID, `{"category":"started"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	rec = e.patch(e.byName("In Review").ID, `{"category":"done"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	// With a second done status, the first may leave done.
	rec = e.patch(e.byName("Done").ID, `{"category":"cancelled"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, map[string]string{"backlog": "Backlog", "unstarted": "Belum mulai", "started": "Sedang dikerjakan",
		"review": "Review", "awaiting_confirmation": "Menunggu Konfirmasi", "done": "Selesai", "cancelled": "Dibatalkan"}, statuses.CategoryLabel)
}

func TestReorderNeedsExactSet(t *testing.T) {
	e := newEnv(t)
	all := e.list()
	ids := make([]uuid.UUID, len(all))
	for i, s := range all {
		ids[i] = s.ID
	}
	msg := "Urutan status tidak valid."
	requireErr(t, e.reorder(ids[1:]), 422, "invalid_order", msg)
	requireErr(t, e.reorder(append(append([]uuid.UUID{}, ids[1:]...), ids[1])), 422, "invalid_order", msg)
	requireErr(t, e.reorder(append(append([]uuid.UUID{}, ids[1:]...), uuid.Must(uuid.NewV7()))), 422, "invalid_order", msg)
	other := e.project(e.c, "OTH", false)
	var foreign uuid.UUID
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT id FROM statuses WHERE project_id=$1 LIMIT 1`, other).Scan(&foreign))
	requireErr(t, e.reorder(append(append([]uuid.UUID{}, ids[1:]...), foreign)), 422, "invalid_order", msg)
	requireErr(t, e.reorder(append(append([]uuid.UUID{}, ids...), foreign)), 422, "invalid_order", msg)
	requireErr(t, e.do("PUT", "/api/projects/"+e.pid.String()+"/statuses/order", `{}`, e.c), 422, "invalid_order", msg)
	assert.Empty(t, e.statusEvents())

	// Reverse the order.
	rev := make([]uuid.UUID, len(ids))
	for i, id := range ids {
		rev[len(ids)-1-i] = id
	}
	rec := e.reorder(rev)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var body struct {
		Statuses []projects.Status `json:"statuses"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	got := e.list()
	assertPositions(t, got)
	for i, s := range got {
		assert.Equal(t, rev[i], s.ID)
	}
	assert.Equal(t, got, body.Statuses)
	evs := e.statusEvents()
	require.Len(t, evs, 1)
	assert.Equal(t, got, evs[0])
}

func TestStatusUsageCounts(t *testing.T) {
	e := newEnv(t)
	todo := e.byName("To Do")
	e.item("Satu", todo.ID)
	e.item("Dua", todo.ID)
	arch := e.item("Arsip", todo.ID)
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id=$1`, arch)
	intake := e.item("Masuk", todo.ID)
	e.exec(`UPDATE work_items SET intake_state = 'pending' WHERE id=$1`, intake)
	del := e.item("Hapus", todo.ID)
	e.exec(`UPDATE work_items SET deleted_at = now() WHERE id=$1`, del)
	e.item("Lain", e.byName("In Progress").ID)

	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/statuses/usage", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var body struct {
		Usage []struct {
			StatusID uuid.UUID `json:"status_id"`
			Items    int       `json:"items"`
			Archived int       `json:"archived"`
		} `json:"usage"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	all := e.list()
	require.Len(t, body.Usage, len(all), "every status is listed, empty ones with 0")
	for i, u := range body.Usage {
		assert.Equal(t, all[i].ID, u.StatusID, "position order")
		switch all[i].Name {
		case "To Do":
			assert.Equal(t, 4, u.Items)
			assert.Equal(t, 1, u.Archived)
		case "In Progress":
			assert.Equal(t, 1, u.Items)
			assert.Equal(t, 0, u.Archived)
		default:
			assert.Zero(t, u.Items, all[i].Name)
			assert.Zero(t, u.Archived, all[i].Name)
		}
	}
}

func TestStatusEndpointsAdminOnly(t *testing.T) {
	e := newEnv(t)
	memberID := e.user("m@x.test", "Member", "member")
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/members", `{"user_id":"`+memberID.String()+`"}`, e.c)
	require.Less(t, rec.Code, 300, rec.Body.String())
	mc := e.login("m@x.test")
	todo := e.byName("To Do")
	ids := []uuid.UUID{}
	for _, s := range e.list() {
		ids = append(ids, s.ID)
	}
	order, _ := json.Marshal(map[string]any{"status_ids": ids})
	forbidden := []*httptest.ResponseRecorder{
		e.do("POST", "/api/projects/"+e.pid.String()+"/statuses", `{"name":"QA","category":"review","color":"#8b5cf6"}`, mc),
		e.do("PATCH", "/api/statuses/"+todo.ID.String(), `{"name":"X"}`, mc),
		e.do("PUT", "/api/projects/"+e.pid.String()+"/statuses/order", string(order), mc),
	}
	for _, rec := range forbidden {
		requireErr(t, rec, 403, "forbidden", "")
	}
	assert.Equal(t, defaultNames, names(e.list()))
	// Usage is read-only data a viewer already sees on the board and the
	// archive page: a member may read it (the read-only settings list).
	assert.Equal(t, 200, e.do("GET", "/api/projects/"+e.pid.String()+"/statuses/usage", "", mc).Code)

	// An admin who is not a member of a private project gets 404, as if the
	// project did not exist.
	e.user("b@x.test", "Admin B", "admin")
	bc := e.login("b@x.test")
	priv := e.project(bc, "PRV", true)
	var privStatus uuid.UUID
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT id FROM statuses WHERE project_id=$1 LIMIT 1`, priv).Scan(&privStatus))
	privOrder, _ := json.Marshal(map[string]any{"status_ids": []uuid.UUID{privStatus}})
	requireErr(t, e.do("POST", "/api/projects/"+priv.String()+"/statuses", `{"name":"QA","category":"review","color":"#8b5cf6"}`, e.c), 404, "project_not_found", "")
	requireErr(t, e.do("POST", "/api/projects/"+priv.String()+"/statuses", `{"name":"","category":"x","color":"x"}`, e.c), 404, "project_not_found", "")
	requireErr(t, e.do("PUT", "/api/projects/"+priv.String()+"/statuses/order", string(privOrder), e.c), 404, "project_not_found", "")
	requireErr(t, e.do("GET", "/api/projects/"+priv.String()+"/statuses/usage", "", e.c), 404, "project_not_found", "")
	requireErr(t, e.do("GET", "/api/projects/"+priv.String()+"/statuses/usage", "", mc), 404, "project_not_found", "")
	requireErr(t, e.do("PATCH", "/api/statuses/"+privStatus.String(), `{"name":"X"}`, e.c), 404, "status_not_found", "")
	requireErr(t, e.do("PATCH", "/api/statuses/"+privStatus.String(), `{"name":""}`, e.c), 404, "status_not_found", "")
	// The owner admin of the private project may change it.
	rec = e.do("PATCH", "/api/statuses/"+privStatus.String(), `{"name":"Antrian"}`, bc)
	assert.Equal(t, 200, rec.Code, rec.Body.String())
}
