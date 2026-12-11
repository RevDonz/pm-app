package projects_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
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
	"pmapp/internal/projects"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

type fakeBroadcaster struct{ n atomic.Int32 }

func (f *fakeBroadcaster) BroadcastProjectsChanged() { f.n.Add(1) }

type env struct {
	t    *testing.T
	pool *pgxpool.Pool
	h    http.Handler
	bc   *fakeBroadcaster
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	bc := &fakeBroadcaster{}
	h := server.New(server.Deps{
		Pool: pool, BaseURL: baseURL, Broadcaster: bc,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	return &env{t: t, pool: pool, h: h, bc: bc}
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

func errCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var b struct {
		Error struct{ Code string } `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error.Code
}

type projectDTO struct {
	ID        uuid.UUID `json:"id"`
	Key       string    `json:"key"`
	Name      string    `json:"name"`
	Emoji     string    `json:"emoji"`
	IsPrivate bool      `json:"is_private"`
}

func (e *env) createProject(c *http.Cookie, key string, private bool) projectDTO {
	e.t.Helper()
	body, _ := json.Marshal(map[string]any{"name": "Proyek " + key, "key": key, "emoji": "🚀", "is_private": private})
	rec := e.do("POST", "/api/projects", string(body), c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var p projectDTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &p))
	return p
}

type snapshot struct {
	Project  projectDTO `json:"project"`
	Statuses []struct {
		Name     string `json:"name"`
		Category string `json:"category"`
		Position int    `json:"position"`
		Color    string `json:"color"`
	} `json:"statuses"`
	Labels   []struct{ ID uuid.UUID } `json:"labels"`
	Members  []map[string]any         `json:"members"`
	Items    []any                    `json:"items"`
	Seq      int64                    `json:"seq"`
	Protocol *int                     `json:"protocol"`
}

func (e *env) snapshot(c *http.Cookie, id uuid.UUID) (*httptest.ResponseRecorder, snapshot) {
	rec := e.do("GET", "/api/projects/"+id.String()+"/snapshot", "", c)
	var s snapshot
	if rec.Code == 200 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &s))
	}
	return rec, s
}

func TestCreateProjectSeedsSevenStatusesInOrder(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.createProject(c, "BIL", false)
	assert.Equal(t, int32(1), e.bc.n.Load())
	_, s := e.snapshot(c, p.ID)
	names := []string{"Backlog", "To Do", "In Progress", "In Review", "Menunggu Konfirmasi", "Done", "Dibatalkan"}
	cats := []string{"backlog", "unstarted", "started", "review", "awaiting_confirmation", "done", "cancelled"}
	require.Len(t, s.Statuses, 7)
	for i, st := range s.Statuses {
		assert.Equal(t, names[i], st.Name)
		assert.Equal(t, cats[i], st.Category)
		assert.Equal(t, i, st.Position)
		assert.NotEmpty(t, st.Color)
	}
	st, err := projects.StatusByCategory(context.Background(), dbq.New(e.pool), p.ID, "done")
	require.NoError(t, err)
	assert.Equal(t, "Done", st.Name)
	// creator is a member
	var n int
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT count(*) FROM project_members WHERE project_id=$1`, p.ID).Scan(&n))
	assert.Equal(t, 1, n)
}

func TestPrivateProjectHiddenFromNonMember(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	e.user("m@x.test", "Mia", "member")
	ac, mc := e.login("a@x.test"), e.login("m@x.test")
	p := e.createProject(ac, "SEC", true)
	pub := e.createProject(ac, "PUB", false)

	rec := e.do("GET", "/api/projects", "", mc)
	require.Equal(t, 200, rec.Code)
	var list []projectDTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &list))
	require.Len(t, list, 1)
	assert.Equal(t, pub.ID, list[0].ID)

	rec, _ = e.snapshot(mc, p.ID)
	assert.Equal(t, 404, rec.Code)
	assert.Equal(t, "project_not_found", errCode(t, rec))
}

func TestPrivateProjectHiddenFromNonMemberAdmin(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	e.user("b@x.test", "Boss", "admin")
	target := e.user("m@x.test", "Mia", "member")
	ac, bc := e.login("a@x.test"), e.login("b@x.test")
	p := e.createProject(ac, "SEC", true)
	id := p.ID.String()

	rec := e.do("GET", "/api/projects", "", bc)
	assert.JSONEq(t, `[]`, rec.Body.String())
	rec, _ = e.snapshot(bc, p.ID)
	assert.Equal(t, 404, rec.Code)
	assert.Equal(t, "project_not_found", errCode(t, rec))
	for _, tc := range []struct{ method, path, body string }{
		{"GET", "/api/projects/" + id + "/members", ""},
		{"POST", "/api/projects/" + id + "/labels", `{"name":"x","color":"#aabbcc"}`},
		{"POST", "/api/projects/" + id + "/members", `{"user_id":"` + target.String() + `"}`},
		{"DELETE", "/api/projects/" + id + "/members/" + target.String(), ""},
		{"PATCH", "/api/projects/" + id, `{"name":"zzz"}`},
	} {
		rec := e.do(tc.method, tc.path, tc.body, bc)
		assert.Equal(t, 404, rec.Code, tc.method+" "+tc.path)
		assert.Equal(t, "project_not_found", errCode(t, rec), tc.method+" "+tc.path)
	}
	// label routes resolve the project first
	rec = e.do("POST", "/api/projects/"+id+"/labels", `{"name":"x","color":"#aabbcc"}`, ac)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var l struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &l))
	assert.Equal(t, 404, e.do("PATCH", "/api/labels/"+l.ID.String(), `{"name":"y"}`, bc).Code)
	assert.Equal(t, 404, e.do("DELETE", "/api/labels/"+l.ID.String(), "", bc).Code)
}

func TestSnapshotSeqMatchesEventSeq(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.createProject(c, "BIL", false)
	for _, n := range []string{"bug", "ui"} {
		rec := e.do("POST", "/api/projects/"+p.ID.String()+"/labels", `{"name":"`+n+`","color":"#112233"}`, c)
		require.Equal(t, 201, rec.Code, rec.Body.String())
	}
	_, s := e.snapshot(c, p.ID)
	assert.Equal(t, int64(2), s.Seq)
	assert.Len(t, s.Labels, 2)
	assert.NotNil(t, s.Items)
	assert.Len(t, s.Items, 0)
	var types []string
	rows, err := e.pool.Query(context.Background(), `SELECT type FROM project_events WHERE project_id=$1 ORDER BY seq`, p.ID)
	require.NoError(t, err)
	for rows.Next() {
		var ty string
		require.NoError(t, rows.Scan(&ty))
		types = append(types, ty)
	}
	assert.Equal(t, []string{"label.created", "label.created"}, types)
}

func TestSnapshotCarriesProtocol3(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.createProject(c, "BIL", false)
	rec, s := e.snapshot(c, p.ID)
	require.Equal(t, 200, rec.Code)
	require.NotNil(t, s.Protocol, rec.Body.String())
	assert.Equal(t, 3, *s.Protocol)
}

var fase2SnapshotKeys = []string{"intake", "relations", "cycles", "modules", "views"}

func TestSnapshotHasFase2ArraysEvenWhenEmpty(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.createProject(c, "BIL", false)
	rec, _ := e.snapshot(c, p.ID)
	require.Equal(t, 200, rec.Code)
	var raw map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	for _, k := range fase2SnapshotKeys {
		require.Contains(t, raw, k)
		assert.JSONEq(t, `[]`, string(raw[k]), k)
	}

	// Without any loader (a bare LoadSnapshot) they are [] too, never null.
	var adminID uuid.UUID
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT id FROM users WHERE email='a@x.test'`).Scan(&adminID))
	snap, he := projects.LoadSnapshot(context.Background(), e.pool, auth.User{ID: adminID}, p.ID, projects.Loaders{})
	require.Nil(t, he)
	b, err := json.Marshal(snap)
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(b, &raw))
	for _, k := range append(fase2SnapshotKeys, "items") {
		assert.JSONEq(t, `[]`, string(raw[k]), k)
	}
}

func TestSnapshotLoadersFillTheirArrays(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.createProject(c, "BIL", false)
	var adminID uuid.UUID
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT id FROM users WHERE email='a@x.test'`).Scan(&adminID))
	var gotProject []uuid.UUID
	loader := func(name string) projects.ItemLoader {
		return func(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]any, error) {
			gotProject = append(gotProject, projectID)
			return []any{name}, nil
		}
	}
	snap, he := projects.LoadSnapshot(context.Background(), e.pool, auth.User{ID: adminID}, p.ID, projects.Loaders{
		Items: loader("items"), Intake: loader("intake"), Relations: loader("relations"),
		Cycles: loader("cycles"), Modules: loader("modules"), Views: loader("views"),
	})
	require.Nil(t, he)
	b, err := json.Marshal(snap)
	require.NoError(t, err)
	var raw map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(b, &raw))
	for _, k := range append(fase2SnapshotKeys, "items") {
		assert.JSONEq(t, `["`+k+`"]`, string(raw[k]), k)
	}
	assert.Len(t, gotProject, 6)
	for _, id := range gotProject {
		assert.Equal(t, p.ID, id)
	}
}

func TestInvalidProjectKey422(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	for _, k := range []string{"", "A", "1AB", "ABCDEFGHIJK", "AB-C", "a b"} {
		rec := e.do("POST", "/api/projects", `{"name":"X","key":"`+k+`"}`, c)
		assert.Equal(t, 422, rec.Code, k)
		assert.Equal(t, "invalid_project_key", errCode(t, rec), k)
	}
	// lowercase + spaces are normalised
	rec := e.do("POST", "/api/projects", `{"name":" X ","key":" bil2 "}`, c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"key":"BIL2"`)
	rec = e.do("POST", "/api/projects", `{"name":"Y","key":"BIL2"}`, c)
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, "project_key_taken", errCode(t, rec))
	rec = e.do("POST", "/api/projects", `{"name":"  ","key":"ZZ"}`, c)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_name", errCode(t, rec))
	assert.Equal(t, int32(1), e.bc.n.Load())
}

func TestMemberCannotCreateProject403(t *testing.T) {
	e := newEnv(t)
	e.user("m@x.test", "Mia", "member")
	c := e.login("m@x.test")
	rec := e.do("POST", "/api/projects", `{"name":"X","key":"XX"}`, c)
	assert.Equal(t, 403, rec.Code)
	assert.Equal(t, 401, e.do("GET", "/api/projects", "", nil).Code)
}

func TestSnapshotMembersPublicIsAllActiveUsers(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	e.user("m@x.test", "Mia", "member")
	gone := e.user("g@x.test", "Gone", "member")
	_, err := e.pool.Exec(context.Background(), `UPDATE users SET deactivated_at=now() WHERE id=$1`, gone)
	require.NoError(t, err)
	c := e.login("a@x.test")
	pub := e.createProject(c, "PUB", false)
	priv := e.createProject(c, "PRV", true)

	_, s := e.snapshot(c, pub.ID)
	require.Len(t, s.Members, 2)
	for _, m := range s.Members {
		assert.ElementsMatch(t, []string{"id", "name", "handle", "avatar_color", "role"}, keys(m))
	}
	_, s = e.snapshot(c, priv.ID)
	require.Len(t, s.Members, 1)
	assert.Equal(t, "Admin", s.Members[0]["name"])
}

func keys(m map[string]any) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}

func TestMembersManagement(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	mia := e.user("m@x.test", "Mia", "member")
	ac, mc := e.login("a@x.test"), e.login("m@x.test")
	p := e.createProject(ac, "SEC", true)
	id := p.ID.String()

	assert.Equal(t, 204, e.do("POST", "/api/projects/"+id+"/members", `{"user_id":"`+mia.String()+`"}`, ac).Code)
	assert.Equal(t, 204, e.do("POST", "/api/projects/"+id+"/members", `{"user_id":"`+mia.String()+`"}`, ac).Code) // idempotent
	rec := e.do("POST", "/api/projects/"+id+"/members", `{"user_id":"`+uuid.NewString()+`"}`, ac)
	assert.Equal(t, 404, rec.Code)
	assert.Equal(t, "user_not_found", errCode(t, rec))
	assert.Equal(t, 403, e.do("POST", "/api/projects/"+id+"/members", `{"user_id":"`+mia.String()+`"}`, mc).Code)

	rec = e.do("GET", "/api/projects/"+id+"/members", "", mc)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var ms []map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &ms))
	assert.Len(t, ms, 2)

	// one event for the real change, none for the idempotent repeat
	var payload string
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT payload::text FROM project_events WHERE project_id=$1 AND type='project.members_changed'`, p.ID).Scan(&payload))
	assert.Contains(t, payload, mia.String())

	assert.Equal(t, 204, e.do("DELETE", "/api/projects/"+id+"/members/"+mia.String(), "", ac).Code)
	assert.Equal(t, 404, e.do("GET", "/api/projects/"+id+"/members", "", mc).Code)
}

func TestPatchProjectAndLabels(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	e.user("m@x.test", "Mia", "member")
	ac, mc := e.login("a@x.test"), e.login("m@x.test")
	p := e.createProject(ac, "PUB", false)
	id := p.ID.String()

	assert.Equal(t, 403, e.do("PATCH", "/api/projects/"+id, `{"name":"n"}`, mc).Code)
	rec := e.do("PATCH", "/api/projects/"+id, `{"name":"Baru","emoji":""}`, ac)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"name":"Baru"`)
	assert.Equal(t, 422, e.do("PATCH", "/api/projects/"+id, `{"emoji":"12345678901234567"}`, ac).Code)

	// any viewer may manage labels
	rec = e.do("POST", "/api/projects/"+id+"/labels", `{"name":" Bug ","color":"#AABBCC"}`, mc)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var l struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &l))
	rec = e.do("POST", "/api/projects/"+id+"/labels", `{"name":"Bug","color":"#AABBCC"}`, mc)
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, "label_name_taken", errCode(t, rec))
	rec = e.do("POST", "/api/projects/"+id+"/labels", `{"name":"ok","color":"red"}`, mc)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_color", errCode(t, rec))
	rec = e.do("POST", "/api/projects/"+id+"/labels", `{"name":"","color":"#aabbcc"}`, mc)
	assert.Equal(t, "invalid_label_name", errCode(t, rec))
	rec = e.do("PATCH", "/api/labels/"+l.ID.String(), `{"color":"#000000"}`, mc)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, 204, e.do("DELETE", "/api/labels/"+l.ID.String(), "", mc).Code)
	assert.Equal(t, 404, e.do("DELETE", "/api/labels/"+l.ID.String(), "", mc).Code)

	var types []string
	rows, err := e.pool.Query(context.Background(), `SELECT type FROM project_events WHERE project_id=$1 ORDER BY seq`, p.ID)
	require.NoError(t, err)
	for rows.Next() {
		var ty string
		require.NoError(t, rows.Scan(&ty))
		types = append(types, ty)
	}
	assert.Equal(t, []string{"project.updated", "label.created", "label.updated", "label.deleted"}, types)
}

func TestPrivacyFlipByNonMemberAdminKeepsAdminIn(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	e.user("b@x.test", "Boss", "admin")
	ac, bc := e.login("a@x.test"), e.login("b@x.test")
	p := e.createProject(ac, "PUB", false) // b is not a member
	rec := e.do("PATCH", "/api/projects/"+p.ID.String(), `{"is_private":true}`, bc)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	srec, s := e.snapshot(bc, p.ID)
	require.Equal(t, 200, srec.Code)
	assert.Len(t, s.Members, 2)
	var types []string
	rows, err := e.pool.Query(context.Background(), `SELECT type FROM project_events WHERE project_id=$1 ORDER BY seq`, p.ID)
	require.NoError(t, err)
	for rows.Next() {
		var ty string
		require.NoError(t, rows.Scan(&ty))
		types = append(types, ty)
	}
	assert.Equal(t, []string{"project.members_changed", "project.updated"}, types)
}

func TestRemoveLastMemberOfPrivateProject409(t *testing.T) {
	e := newEnv(t)
	a := e.user("a@x.test", "Admin", "admin")
	ac := e.login("a@x.test")
	priv := e.createProject(ac, "SEC", true)
	rec := e.do("DELETE", "/api/projects/"+priv.ID.String()+"/members/"+a.String(), "", ac)
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, "last_member", errCode(t, rec))
	// public projects may drop to zero members
	pub := e.createProject(ac, "PUB", false)
	assert.Equal(t, 204, e.do("DELETE", "/api/projects/"+pub.ID.String()+"/members/"+a.String(), "", ac).Code)
}

func TestRequireWriteSerialisesWithMemberChanges(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	b := e.user("b@x.test", "Boss", "admin")
	ac := e.login("a@x.test")
	p := e.createProject(ac, "SEC", true)
	require.Equal(t, 204, e.do("POST", "/api/projects/"+p.ID.String()+"/members", `{"user_id":"`+b.String()+`"}`, ac).Code)

	txA, err := e.pool.Begin(context.Background())
	require.NoError(t, err)
	defer txA.Rollback(context.Background())
	require.Nil(t, projects.RequireWrite(context.Background(), txA, auth.User{ID: b, Role: "admin"}, p.ID))

	done := make(chan int, 1)
	go func() {
		done <- e.do("DELETE", "/api/projects/"+p.ID.String()+"/members/"+b.String(), "", ac).Code
	}()
	select {
	case c := <-done:
		t.Fatalf("member removal did not block on the project lock (status %d)", c)
	case <-time.After(300 * time.Millisecond):
	}
	require.NoError(t, txA.Commit(context.Background()))
	select {
	case c := <-done:
		assert.Equal(t, 204, c)
	case <-time.After(5 * time.Second):
		t.Fatal("removal did not proceed after lock release")
	}
	// after removal, RequireWrite for b is a 404
	tx2, err := e.pool.Begin(context.Background())
	require.NoError(t, err)
	defer tx2.Rollback(context.Background())
	he := projects.RequireWrite(context.Background(), tx2, auth.User{ID: b, Role: "admin"}, p.ID)
	require.NotNil(t, he)
	assert.Equal(t, "project_not_found", he.Code)
}

// A deactivated member does not keep a private project reachable: the last
// ACTIVE member cannot be removed, a deactivated one can.
func TestRemoveLastActiveMemberOfPrivateProject409(t *testing.T) {
	e := newEnv(t)
	a := e.user("a@x.test", "Admin", "admin")
	b := e.user("b@x.test", "Budi", "member")
	ac := e.login("a@x.test")
	priv := e.createProject(ac, "SEC", true)
	require.Equal(t, 204, e.do("POST", "/api/projects/"+priv.ID.String()+"/members", `{"user_id":"`+b.String()+`"}`, ac).Code)
	_, err := e.pool.Exec(context.Background(), `UPDATE users SET deactivated_at = now() WHERE id = $1`, b)
	require.NoError(t, err)

	rec := e.do("DELETE", "/api/projects/"+priv.ID.String()+"/members/"+a.String(), "", ac)
	assert.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "last_member", errCode(t, rec))
	assert.Equal(t, 204, e.do("DELETE", "/api/projects/"+priv.ID.String()+"/members/"+b.String(), "", ac).Code)
}

// X-Client-Mutation-Id is echoed into events: capped at 64 chars like items.
func TestProjectMutationIDCapped(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Admin", "admin")
	ac := e.login("a@x.test")
	p := e.createProject(ac, "CAP", false)
	req := httptest.NewRequest("PATCH", "/api/projects/"+p.ID.String(), strings.NewReader(`{"name":"Baru"}`))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Client-Mutation-Id", strings.Repeat("x", 65))
	req.AddCookie(ac)
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	assert.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_mutation_id", errCode(t, rec))
	_, s := e.snapshot(ac, p.ID)
	assert.Equal(t, "Proyek CAP", s.Project.Name, "nothing changed")

	req.Header.Set("X-Client-Mutation-Id", strings.Repeat("x", 64))
	req.Body = io.NopCloser(strings.NewReader(`{"name":"Baru"}`))
	rec = httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	assert.Equal(t, 200, rec.Code, rec.Body.String())
}
