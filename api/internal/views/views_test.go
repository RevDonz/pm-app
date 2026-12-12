package views_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/filter"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

// frame is one PublishUser call, with whether the view rows the frame is
// about were already visible to another connection (committed).
type frame struct {
	user      uuid.UUID
	msg       string
	committed int // personal views of the project visible outside the tx at publish time
}

type fakePub struct {
	mu     sync.Mutex
	pool   *pgxpool.Pool
	frames []frame
}

func (f *fakePub) PublishUser(userID uuid.UUID, msg any) {
	b, _ := json.Marshal(msg)
	var m struct {
		ProjectID uuid.UUID `json:"project_id"`
	}
	_ = json.Unmarshal(b, &m)
	var n int
	_ = f.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM saved_views WHERE project_id = $1 AND owner_user_id = $2`, m.ProjectID, userID).Scan(&n)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.frames = append(f.frames, frame{user: userID, msg: string(b), committed: n})
}

func (f *fakePub) all() []frame {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]frame(nil), f.frames...)
}

type env struct {
	t    *testing.T
	pool *pgxpool.Pool
	h    http.Handler
	pub  *fakePub
	adm  *http.Cookie
	pid  uuid.UUID
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool, pub: &fakePub{pool: pool}}
	e.h = server.New(server.Deps{Pool: pool, BaseURL: baseURL, ViewsPublisher: e.pub,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}})
	e.user("a@x.test", "Admin", "admin")
	e.adm = e.login("a@x.test")
	e.pid = e.project("VIEW", false)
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

func (e *env) project(key string, private bool) uuid.UUID {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"name": "Proyek " + key, "key": key, "is_private": private})
	rec := e.do("POST", "/api/projects", string(b), e.adm)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var p struct{ ID uuid.UUID }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &p))
	return p.ID
}

// member creates a member user, adds them to pid and returns their cookie.
func (e *env) member(email string, pid uuid.UUID) (uuid.UUID, *http.Cookie) {
	e.t.Helper()
	id := e.user(email, strings.Split(email, "@")[0], "member")
	rec := e.do("POST", "/api/projects/"+pid.String()+"/members", `{"user_id":"`+id.String()+`"}`, e.adm)
	require.Equal(e.t, 204, rec.Code, rec.Body.String())
	return id, e.login(email)
}

type viewDTO struct {
	ID          uuid.UUID       `json:"id"`
	ProjectID   uuid.UUID       `json:"project_id"`
	Scope       string          `json:"scope"`
	OwnerUserID uuid.UUID       `json:"owner_user_id"`
	Name        string          `json:"name"`
	Filter      json.RawMessage `json:"filter"`
	Layout      string          `json:"layout"`
	Sort        json.RawMessage `json:"sort"`
	Version     int64           `json:"version"`
	UpdatedBy   *uuid.UUID      `json:"updated_by"`
}

const emptyFilter = `{"v":1,"filters":{"assignee_ids":[],"label_ids":[],"type":[],"priority":[],"q":""}}`

func viewBody(name, scope string) string {
	return `{"name":` + jsonStr(name) + `,"scope":"` + scope + `","filter":` + emptyFilter + `,"layout":"board"}`
}

func jsonStr(s string) string { b, _ := json.Marshal(s); return string(b) }

func (e *env) createView(pid uuid.UUID, c *http.Cookie, body string) *httptest.ResponseRecorder {
	return e.do("POST", "/api/projects/"+pid.String()+"/views", body, c)
}

func (e *env) mustCreate(pid uuid.UUID, c *http.Cookie, name, scope string) viewDTO {
	e.t.Helper()
	rec := e.createView(pid, c, viewBody(name, scope))
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var out struct{ View viewDTO }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.View
}

func (e *env) personal(pid uuid.UUID, c *http.Cookie) []viewDTO {
	e.t.Helper()
	rec := e.do("GET", "/api/projects/"+pid.String()+"/views?scope=personal", "", c)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var out struct{ Views []viewDTO }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.Views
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

func (e *env) seq(pid uuid.UUID) int64 {
	e.t.Helper()
	var n int64
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT event_seq FROM projects WHERE id = $1`, pid).Scan(&n))
	return n
}

func (e *env) events(pid uuid.UUID) []events.Event {
	e.t.Helper()
	evs, err := events.LoadSince(context.Background(), e.pool, pid, 0, 100000)
	require.NoError(e.t, err)
	return evs
}

func (e *env) viewEvents(pid uuid.UUID) []events.Event {
	var out []events.Event
	for _, ev := range e.events(pid) {
		if strings.HasPrefix(ev.Type, "view.") {
			out = append(out, ev)
		}
	}
	return out
}

func TestCreatePersonalViewNoProjectEvent(t *testing.T) {
	e := newEnv(t)
	bob, bobC := e.member("bob@x.test", e.pid)
	_, carolC := e.member("carol@x.test", e.pid)
	before := e.seq(e.pid)

	v := e.mustCreate(e.pid, bobC, "  Bug saya  ", "personal")
	assert.Equal(t, "Bug saya", v.Name)
	assert.Equal(t, "personal", v.Scope)
	assert.Equal(t, bob, v.OwnerUserID)
	assert.Equal(t, e.pid, v.ProjectID)
	assert.JSONEq(t, emptyFilter, string(v.Filter))
	assert.Equal(t, int64(1), v.Version)

	assert.Equal(t, before, e.seq(e.pid), "a personal view writes no project event")
	assert.Empty(t, e.viewEvents(e.pid))
	fs := e.pub.all()
	require.Len(t, fs, 1)
	assert.Equal(t, bob, fs[0].user)
	assert.JSONEq(t, `{"type":"views_changed","project_id":"`+e.pid.String()+`"}`, fs[0].msg)
	assert.Equal(t, 1, fs[0].committed, "published after commit")

	mine := e.personal(e.pid, bobC)
	require.Len(t, mine, 1)
	assert.Equal(t, v.ID, mine[0].ID)
	assert.Empty(t, e.personal(e.pid, carolC), "others never see it")
	assert.Empty(t, e.personal(e.pid, e.adm), "admins neither")

	// Patch and delete publish to the owner only, still without project events.
	rec := e.do("PATCH", "/api/views/"+v.ID.String(), `{"name":"Bug lama","layout":"list","sort":{"key":"due","dir":"asc"}}`, bobC)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var out struct{ View viewDTO }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	assert.Equal(t, "Bug lama", out.View.Name)
	assert.Equal(t, "list", out.View.Layout)
	assert.JSONEq(t, `{"key":"due","dir":"asc"}`, string(out.View.Sort))
	assert.Equal(t, int64(2), out.View.Version)
	rec = e.do("DELETE", "/api/views/"+v.ID.String(), "", bobC)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	assert.Equal(t, before, e.seq(e.pid))
	fs = e.pub.all()
	require.Len(t, fs, 3)
	for _, f := range fs {
		assert.Equal(t, bob, f.user)
	}
	assert.Equal(t, 1, fs[1].committed, "the patch frame is sent after commit (the row still exists)")
	assert.Equal(t, 0, fs[2].committed, "the delete frame is sent after the delete committed")
}

func TestPersonalViewOwnerOnly(t *testing.T) {
	e := newEnv(t)
	priv := e.project("PRIV", true)
	bob, bobC := e.member("bob@x.test", priv)
	_, carolC := e.member("carol@x.test", priv)
	v := e.mustCreate(priv, bobC, "Punya Bob", "personal")
	path := "/api/views/" + v.ID.String()

	for _, c := range []*http.Cookie{carolC, e.adm} {
		rec := e.do("PATCH", path, `{"name":"Diambil"}`, c)
		require.Equal(t, 404, rec.Code, rec.Body.String())
		assert.Equal(t, apiErr{"view_not_found", "Tampilan tidak ditemukan."}, errOf(t, rec))
		rec = e.do("DELETE", path, "", c)
		require.Equal(t, 404, rec.Code, rec.Body.String())
		assert.Equal(t, "view_not_found", errOf(t, rec).Code)
	}
	// An unknown id answers exactly the same (no existence oracle).
	rec := e.do("PATCH", "/api/views/"+uuid.Must(uuid.NewV7()).String(), `{"name":"x"}`, carolC)
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, apiErr{"view_not_found", "Tampilan tidak ditemukan."}, errOf(t, rec))
	rec = e.do("PATCH", "/api/views/bukan-uuid", `{"name":"x"}`, carolC)
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "view_not_found", errOf(t, rec).Code)

	// The owner removed from the private project loses the view (kept, but unreachable).
	rec = e.do("DELETE", "/api/projects/"+priv.String()+"/members/"+bob.String(), "", e.adm)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	rec = e.do("PATCH", path, `{"name":"Masih"}`, bobC)
	require.Equal(t, 404, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"view_not_found", "Tampilan tidak ditemukan."}, errOf(t, rec))
	rec = e.do("DELETE", path, "", bobC)
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "view_not_found", errOf(t, rec).Code)
	rec = e.do("GET", "/api/projects/"+priv.String()+"/views?scope=personal", "", bobC)
	require.Equal(t, 404, rec.Code, rec.Body.String())
	assert.Equal(t, "project_not_found", errOf(t, rec).Code)
	rec = e.createView(priv, bobC, viewBody("Baru", "personal"))
	require.Equal(t, 404, rec.Code, rec.Body.String())
	assert.Equal(t, "project_not_found", errOf(t, rec).Code)
	// A non-member cannot learn the private project's views or labels exist.
	_, daveC := e.member("dave@x.test", e.pid)
	rec = e.createView(priv, daveC, viewBody("Intip", "shared"))
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "project_not_found", errOf(t, rec).Code)
}

func TestSharedViewEventsAndSnapshot(t *testing.T) {
	e := newEnv(t)
	bob, bobC := e.member("bob@x.test", e.pid)
	_, carolC := e.member("carol@x.test", e.pid)
	e.mustCreate(e.pid, bobC, "Pribadi", "personal")

	v := e.mustCreate(e.pid, bobC, "Tim", "shared")
	assert.Equal(t, "shared", v.Scope)
	assert.Equal(t, bob, v.OwnerUserID)
	evs := e.viewEvents(e.pid)
	require.Len(t, evs, 1)
	assert.Equal(t, events.ViewCreated, evs[0].Type)
	assert.Equal(t, v.ID, evs[0].EntityID)
	rec := e.createView(e.pid, bobC, viewBody("Tim2", "shared"))
	require.Equal(t, 201, rec.Code)
	var created struct {
		View json.RawMessage `json:"view"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &created))
	evs = e.viewEvents(e.pid)
	require.Len(t, evs, 2)
	assert.JSONEq(t, string(created.View), string(evs[1].Payload), "view.created payload is the DTO")

	// Any writer edits a shared view.
	rec = e.do("PATCH", "/api/views/"+v.ID.String(), `{"filter":{"v":1,"filters":{"type":["bug"]}}}`, carolC)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var upd struct {
		View json.RawMessage `json:"view"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &upd))
	evs = e.viewEvents(e.pid)
	require.Len(t, evs, 3)
	assert.Equal(t, events.ViewUpdated, evs[2].Type)
	assert.JSONEq(t, string(upd.View), string(evs[2].Payload))
	var uv viewDTO
	require.NoError(t, json.Unmarshal(upd.View, &uv))
	assert.JSONEq(t, `{"v":1,"filters":{"assignee_ids":[],"label_ids":[],"type":["bug"],"priority":[],"q":""}}`, string(uv.Filter),
		"the stored filter is the canonical form, not the raw body")

	rec = e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", "", carolC)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var snap struct {
		Views []viewDTO `json:"views"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &snap))
	require.Len(t, snap.Views, 2, "shared views only")
	for _, sv := range snap.Views {
		assert.Equal(t, "shared", sv.Scope)
	}
	assert.Empty(t, e.pub.all()[1:], "shared views publish no user frames")

	rec = e.do("DELETE", "/api/views/"+v.ID.String(), "", carolC)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	evs = e.viewEvents(e.pid)
	require.Len(t, evs, 4)
	assert.Equal(t, events.ViewDeleted, evs[3].Type)
	assert.JSONEq(t, `{"id":"`+v.ID.String()+`"}`, string(evs[3].Payload))

	// An archived project refuses shared view writes; a non-member of a
	// private project gets 404, not 409.
	other := e.mustCreate(e.pid, bobC, "Tetap", "shared")
	rec = e.do("POST", "/api/projects/"+e.pid.String()+"/archive", "", e.adm)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	rec = e.createView(e.pid, carolC, viewBody("Arsip", "shared"))
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "project_archived", errOf(t, rec).Code)
	rec = e.do("PATCH", "/api/views/"+other.ID.String(), `{"name":"Ubah"}`, carolC)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "project_archived", errOf(t, rec).Code)
	// Personal views are the user's own browsing aid, not project content:
	// they stay writable while the archived project is still viewable
	// (final review M5: the documented exception of mutation.RequireWrite;
	// the web offers only "personal" there).
	mine := e.mustCreate(e.pid, carolC, "Arsip pribadi", "personal")
	rec = e.do("PATCH", "/api/views/"+mine.ID.String(), `{"name":"Arsip pribadi 2"}`, carolC)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	rec = e.do("DELETE", "/api/views/"+mine.ID.String(), "", carolC)
	require.Equal(t, 204, rec.Code, rec.Body.String())
}

func TestViewNameUniqueness(t *testing.T) {
	e := newEnv(t)
	_, bobC := e.member("bob@x.test", e.pid)
	_, carolC := e.member("carol@x.test", e.pid)
	e.mustCreate(e.pid, bobC, "Bug saya", "personal")
	e.mustCreate(e.pid, carolC, "Bug saya", "personal")
	rec := e.createView(e.pid, bobC, viewBody("bug saya", "personal"))
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"view_name_taken", "Nama tampilan sudah dipakai."}, errOf(t, rec))

	// A shared view may share a name with personal ones, but not with another shared one.
	e.mustCreate(e.pid, bobC, "Bug saya", "shared")
	rec = e.createView(e.pid, carolC, viewBody("BUG SAYA", "shared"))
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"view_name_taken", "Nama tampilan sudah dipakai."}, errOf(t, rec))
	other := e.project("OTH", false)
	e.mustCreate(other, e.adm, "Bug saya", "shared")
	sv := e.mustCreate(e.pid, carolC, "Tim lain", "shared")
	rec = e.do("PATCH", "/api/views/"+sv.ID.String(), `{"name":"bug SAYA"}`, bobC)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"view_name_taken", "Nama tampilan sudah dipakai."}, errOf(t, rec))

	// Renaming into a taken name is refused too; renaming to itself is fine.
	v := e.mustCreate(e.pid, bobC, "Lain", "personal")
	rec = e.do("PATCH", "/api/views/"+v.ID.String(), `{"name":"BUG saya"}`, bobC)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "view_name_taken", errOf(t, rec).Code)
	rec = e.do("PATCH", "/api/views/"+v.ID.String(), `{"name":"lain"}`, bobC)
	require.Equal(t, 200, rec.Code, rec.Body.String())

	for _, name := range []string{"", "   ", strings.Repeat("x", 61)} {
		rec = e.createView(e.pid, bobC, viewBody(name, "personal"))
		require.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, apiErr{"invalid_view_name", "Nama tampilan 1–60 karakter."}, errOf(t, rec))
	}
	e.mustCreate(e.pid, bobC, strings.Repeat("é", 60), "personal")
}

func TestViewLimits(t *testing.T) {
	e := newEnv(t)
	bob, bobC := e.member("bob@x.test", e.pid)
	_, carolC := e.member("carol@x.test", e.pid)
	ctx := context.Background()
	for i := range 50 {
		for _, s := range []struct {
			scope string
			name  string
		}{{"personal", fmt.Sprintf("P%02d", i)}, {"shared", fmt.Sprintf("S%02d", i)}} {
			_, err := e.pool.Exec(ctx, `INSERT INTO saved_views (id, project_id, scope, owner_user_id, name, filter, layout, updated_by)
				VALUES ($1, $2, $3, $4, $5, $6, 'board', $4)`, uuid.Must(uuid.NewV7()), e.pid, s.scope, bob, s.name, emptyFilter)
			require.NoError(t, err)
		}
	}
	rec := e.createView(e.pid, bobC, viewBody("Ke-51", "personal"))
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"too_many_views", "Maksimal 50 tampilan."}, errOf(t, rec))
	rec = e.createView(e.pid, carolC, viewBody("Ke-51", "shared"))
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"too_many_views", "Maksimal 50 tampilan."}, errOf(t, rec))
	// The personal limit is per user.
	e.mustCreate(e.pid, carolC, "Carol 1", "personal")
}

func TestConcurrentPersonalViewLimit(t *testing.T) {
	e := newEnv(t)
	bob, bobC := e.member("bob@x.test", e.pid)
	for i := range 49 {
		_, err := e.pool.Exec(context.Background(), `INSERT INTO saved_views (id, project_id, scope, owner_user_id, name, filter, layout, updated_by)
			VALUES ($1, $2, 'personal', $3, $4, $5, 'board', $3)`, uuid.Must(uuid.NewV7()), e.pid, bob, fmt.Sprintf("P%02d", i), emptyFilter)
		require.NoError(t, err)
	}
	for round := range 5 {
		if round > 0 { // back to 49
			_, err := e.pool.Exec(context.Background(), `DELETE FROM saved_views WHERE owner_user_id = $1 AND name LIKE 'Baru%'`, bob)
			require.NoError(t, err)
		}
		codes := make([]int, 2)
		var wg sync.WaitGroup
		start := make(chan struct{})
		for i := range 2 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				codes[i] = e.createView(e.pid, bobC, viewBody(fmt.Sprintf("Baru %d", i), "personal")).Code
			}()
		}
		close(start)
		wg.Wait()
		assert.ElementsMatch(t, []int{201, 409}, codes, "round %d", round)
		var n int
		require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT count(*) FROM saved_views WHERE owner_user_id = $1`, bob).Scan(&n))
		assert.Equal(t, 50, n)
	}
}

func TestViewFilterValidated(t *testing.T) {
	e := newEnv(t)
	_, bobC := e.member("bob@x.test", e.pid)
	other := e.project("OTH", false)
	ctx := context.Background()
	own, foreign := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	_, err := e.pool.Exec(ctx, `INSERT INTO labels (id, project_id, name, color) VALUES ($1,$2,'L','#111'), ($3,$4,'L','#111')`, own, e.pid, foreign, other)
	require.NoError(t, err)

	body := func(filter string) string {
		return `{"name":"F","scope":"personal","filter":` + filter + `,"layout":"board"}`
	}
	for name, f := range map[string]string{
		"unknown field":    `{"v":1,"filters":{"colour":[]}}`,
		"case-folded key":  `{"v":1,"filters":{"Type":["bug"]}}`,
		"foreign label":    `{"v":1,"filters":{"label_ids":["` + foreign.String() + `"]}}`,
		"v2":               `{"v":2,"filters":{}}`,
		"missing":          `null`,
		"101 type entries": `{"v":1,"filters":{"type":[` + strings.TrimSuffix(strings.Repeat(`"bug",`, 101), ",") + `]}}`,
	} {
		rec := e.createView(e.pid, bobC, body(f))
		require.Equal(t, 422, rec.Code, "%s: %s", name, rec.Body.String())
		assert.Equal(t, apiErr{"invalid_filter", "Filter tidak valid."}, errOf(t, rec), name)
		for _, scope := range []string{"shared"} {
			rec = e.createView(e.pid, bobC, strings.Replace(body(f), `"personal"`, `"`+scope+`"`, 1))
			require.Equal(t, 422, rec.Code, "%s %s: %s", name, scope, rec.Body.String())
		}
	}
	rec := e.createView(e.pid, bobC, `{"name":"F","scope":"personal","layout":"board"}`)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_filter", errOf(t, rec).Code)

	v := e.mustCreate(e.pid, bobC, "Label", "personal")
	rec = e.do("PATCH", "/api/views/"+v.ID.String(), `{"filter":{"v":1,"filters":{"label_ids":["`+foreign.String()+`"]}}}`, bobC)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_filter", errOf(t, rec).Code)
	rec = e.do("PATCH", "/api/views/"+v.ID.String(), `{"filter":{"v":1,"filters":{"label_ids":["`+own.String()+`"]}}}`, bobC)
	require.Equal(t, 200, rec.Code, rec.Body.String())

	// Every sort key the List offers is accepted.
	for i, k := range []string{"key", "title", "status", "priority", "assignees", "due", "start", "estimate", "created_at", "updated_at"} {
		rec = e.createView(e.pid, bobC, fmt.Sprintf(`{"name":"Urut %d","scope":"personal","filter":%s,"layout":"list","sort":{"key":%q,"dir":"desc"}}`, i, emptyFilter, k))
		require.Equal(t, 201, rec.Code, "%s: %s", k, rec.Body.String())
	}

	// Layout and sort.
	for _, b := range []string{
		`{"name":"F","scope":"personal","filter":` + emptyFilter + `,"layout":"table"}`,
		`{"name":"F","scope":"personal","filter":` + emptyFilter + `}`,
	} {
		rec = e.createView(e.pid, bobC, b)
		require.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, "invalid_view_layout", errOf(t, rec).Code)
	}
	for _, s := range []string{`{"key":"","dir":"asc"}`, `{"key":"` + strings.Repeat("k", 41) + `","dir":"asc"}`, `{"key":"due","dir":"up"}`, `{"key":"due"}`, `"due"`,
		`{"key":"due_date","dir":"asc"}`, `{"key":"description","dir":"asc"}`, `{"key":"Due","dir":"asc"}`} {
		rec = e.createView(e.pid, bobC, `{"name":"S","scope":"personal","filter":`+emptyFilter+`,"layout":"list","sort":`+s+`}`)
		require.Equal(t, 422, rec.Code, "%s: %s", s, rec.Body.String())
		assert.Equal(t, "invalid_view_sort", errOf(t, rec).Code, s)
	}
	rec = e.createView(e.pid, bobC, `{"name":"S","scope":"personal","filter":`+emptyFilter+`,"layout":"list","sort":{"key":"due","dir":"asc","x":1}}`)
	require.Equal(t, 400, rec.Code, rec.Body.String())
	rec = e.createView(e.pid, bobC, `{"name":"S","scope":"team","filter":`+emptyFilter+`,"layout":"list"}`)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_view_scope", errOf(t, rec).Code)
	rec = e.createView(e.pid, bobC, `{"name":"S","scope":"personal","filter":`+emptyFilter+`,"layout":"list","sort":{"key":"due","dir":"desc"}}`)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var out struct{ View viewDTO }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	rec = e.do("PATCH", "/api/views/"+out.View.ID.String(), `{"sort":null}`, bobC)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var cleared map[string]map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &cleared))
	assert.NotContains(t, cleared["view"], "sort", "sort cleared, so omitted (F3)")
	rec = e.do("PATCH", "/api/views/"+out.View.ID.String(), `{"filter":null}`, bobC)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_filter", errOf(t, rec).Code)
}

// TestViewFilterSizeCap: the stored (canonical) filter is at most 8 KB, so
// shared views cannot inflate the snapshot. Special words pass Validate, so
// the 422 here is the size cap alone.
func TestViewFilterSizeCap(t *testing.T) {
	e := newEnv(t)
	_, bobC := e.member("bob@x.test", e.pid)
	words := func(n int, w string) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = w
		}
		return out
	}
	spec := func(categories int) string {
		b, _ := json.Marshal(map[string]any{"v": 1, "filters": map[string]any{
			"assignee_ids": words(100, "none"), "cycle_ids": words(100, "current"), "module_ids": words(100, "none"),
			"type": words(100, "feature"), "priority": words(100, "medium"), "intake_states": words(100, "declined"),
			"categories": words(categories, "awaiting_confirmation"), "q": strings.Repeat("q", 200),
			"due": map[string]string{"from": "2026-12-01", "to": "2026-12-31"}, "start": map[string]string{"from": "2026-12-01", "to": "2026-12-31"},
			"requester": "without",
		}})
		s, err := filter.Parse(b)
		require.NoError(t, err)
		canon, _ := json.Marshal(s)
		t.Logf("categories %d: canonical filter %d bytes", categories, len(canon))
		if categories == 100 {
			require.Greater(t, len(canon), 8192)
		}
		return string(b)
	}
	big, small := spec(100), spec(30)
	for _, scope := range []string{"personal", "shared"} {
		rec := e.createView(e.pid, bobC, `{"name":"Besar","scope":"`+scope+`","filter":`+big+`,"layout":"board"}`)
		require.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, apiErr{"invalid_filter", "Filter tidak valid."}, errOf(t, rec))
		rec = e.createView(e.pid, bobC, `{"name":"Kecil `+scope+`","scope":"`+scope+`","filter":`+small+`,"layout":"board"}`)
		require.Equal(t, 201, rec.Code, rec.Body.String())
	}
	v := e.mustCreate(e.pid, bobC, "Ubah", "personal")
	rec := e.do("PATCH", "/api/views/"+v.ID.String(), `{"filter":`+big+`}`, bobC)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_filter", errOf(t, rec).Code)
}

// TestSharedViewHiddenProject: a shared view of a private project answers
// a non-member exactly like an unknown view.
func TestSharedViewHiddenProject(t *testing.T) {
	e := newEnv(t)
	priv := e.project("PRIV", true)
	_, bobC := e.member("bob@x.test", priv)
	_, outsiderC := e.member("out@x.test", e.pid)
	v := e.mustCreate(priv, bobC, "Rahasia", "shared")
	for _, m := range []struct{ method, body string }{{"PATCH", `{"name":"Intip"}`}, {"DELETE", ""}} {
		rec := e.do(m.method, "/api/views/"+v.ID.String(), m.body, outsiderC)
		require.Equal(t, 404, rec.Code, rec.Body.String())
		assert.Equal(t, apiErr{"view_not_found", "Tampilan tidak ditemukan."}, errOf(t, rec), m.method)
	}
	// A filter naming the private project's ids is not even validated.
	rec := e.do("PATCH", "/api/views/"+v.ID.String(), `{"filter":{"v":1,"filters":{"label_ids":["`+uuid.Must(uuid.NewV7()).String()+`"]}}}`, outsiderC)
	require.Equal(t, 404, rec.Code, rec.Body.String())
	assert.Equal(t, "view_not_found", errOf(t, rec).Code)
	got := e.viewEvents(priv)
	require.Len(t, got, 1, "only the create")
}

func TestScopeIsImmutable(t *testing.T) {
	e := newEnv(t)
	_, bobC := e.member("bob@x.test", e.pid)
	v := e.mustCreate(e.pid, bobC, "Pribadi", "personal")
	rec := e.do("PATCH", "/api/views/"+v.ID.String(), `{"scope":"shared"}`, bobC)
	require.Equal(t, 400, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_json", errOf(t, rec).Code)
	rec = e.do("PATCH", "/api/views/"+v.ID.String(), `{"owner_user_id":"`+uuid.Must(uuid.NewV7()).String()+`"}`, bobC)
	require.Equal(t, 400, rec.Code, rec.Body.String())
	mine := e.personal(e.pid, bobC)
	require.Len(t, mine, 1)
	assert.Equal(t, "personal", mine[0].Scope)
}

// TestViewLayoutsAcceptFive: Fase 3 adds Tabel, Kalender and Gantt to the
// saved-view layouts (0025); anything else is still 422 invalid_view_layout.
func TestViewLayoutsAcceptFive(t *testing.T) {
	e := newEnv(t)
	_, bobC := e.member("bob@x.test", e.pid)
	for _, layout := range []string{"spreadsheet", "calendar", "gantt"} {
		rec := e.createView(e.pid, bobC, `{"name":"T `+layout+`","scope":"personal","filter":`+emptyFilter+`,"layout":"`+layout+`"}`)
		require.Equal(t, 201, rec.Code, "%s: %s", layout, rec.Body.String())
		var out struct{ View viewDTO }
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
		assert.Equal(t, layout, out.View.Layout)
	}
	v := e.mustCreate(e.pid, bobC, "Ubah", "personal")
	rec := e.do("PATCH", "/api/views/"+v.ID.String(), `{"layout":"gantt"}`, bobC)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var out struct{ View viewDTO }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	assert.Equal(t, "gantt", out.View.Layout)

	rec = e.createView(e.pid, bobC, `{"name":"Garis","scope":"personal","filter":`+emptyFilter+`,"layout":"timeline"}`)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"invalid_view_layout", "Tata letak tampilan tidak valid."}, errOf(t, rec))
	rec = e.do("PATCH", "/api/views/"+v.ID.String(), `{"layout":"timeline"}`, bobC)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"invalid_view_layout", "Tata letak tampilan tidak valid."}, errOf(t, rec))
}
