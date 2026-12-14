package pages_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sort"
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
	"pmapp/internal/pages"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

type env struct {
	t     *testing.T
	pool  *pgxpool.Pool
	h     http.Handler
	c     *http.Cookie // admin
	admin uuid.UUID
	pid   uuid.UUID
}

func newEnv(t *testing.T) *env { return newEnvWith(t, nil) }

// newEnvWith is newEnv with the server deps adjusted by edit (may be nil).
func newEnvWith(t *testing.T, edit func(*server.Deps)) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool}
	deps := server.Deps{Pool: pool, BaseURL: baseURL,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}}
	if edit != nil {
		edit(&deps)
	}
	e.h = server.New(deps)
	e.admin = e.user("a@x.test", "Admin", "admin")
	e.c = e.login("a@x.test")
	e.pid = e.project(e.c, "HAL", false)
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

func (e *env) doH(method, path, body string, c *http.Cookie, hdr map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e *env) do(method, path, body string, c *http.Cookie) *httptest.ResponseRecorder {
	return e.doH(method, path, body, c, nil)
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

func (e *env) exec(q string, args ...any) {
	e.t.Helper()
	_, err := e.pool.Exec(context.Background(), q, args...)
	require.NoError(e.t, err)
}

type meta struct {
	ID               uuid.UUID  `json:"id"`
	ProjectID        uuid.UUID  `json:"project_id"`
	ParentID         *uuid.UUID `json:"parent_id"`
	Title            string     `json:"title"`
	SortKey          string     `json:"sort_key"`
	Version          int64      `json:"version"`
	ContentRev       int64      `json:"content_rev"`
	HasContent       bool       `json:"has_content"`
	CreatedBy        *uuid.UUID `json:"created_by"`
	UpdatedBy        *uuid.UUID `json:"updated_by"`
	ContentUpdatedBy *uuid.UUID `json:"content_updated_by"`
}

var metaKeys = []string{"id", "project_id", "parent_id", "title", "sort_key", "version", "content_rev", "has_content",
	"created_by", "created_at", "updated_by", "updated_at", "content_updated_by", "content_updated_at", "is_public"}

func keysOf(t *testing.T, raw json.RawMessage) []string {
	t.Helper()
	var m map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(raw, &m))
	var ks []string
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return ks
}

func sorted(s []string) []string {
	out := append([]string(nil), s...)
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

// createRaw posts body to the project's pages.
func (e *env) createRaw(pid uuid.UUID, c *http.Cookie, body string) *httptest.ResponseRecorder {
	return e.do("POST", "/api/projects/"+pid.String()+"/pages", body, c)
}

func (e *env) create(body string) meta {
	e.t.Helper()
	rec := e.createRaw(e.pid, e.c, body)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var b struct{ Page meta }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &b))
	return b.Page
}

func (e *env) patch(id uuid.UUID, body string) *httptest.ResponseRecorder {
	return e.do("PATCH", "/api/pages/"+id.String(), body, e.c)
}

func (e *env) get(id uuid.UUID) meta {
	e.t.Helper()
	rec := e.do("GET", "/api/pages/"+id.String(), "", e.c)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var b struct{ Page meta }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &b))
	return b.Page
}

func (e *env) events() []events.Event {
	e.t.Helper()
	evs, err := events.LoadSince(context.Background(), e.pool, e.pid, 0, 100000)
	require.NoError(e.t, err)
	return evs
}

func (e *env) pageEvents() []events.Event {
	var out []events.Event
	for _, ev := range e.events() {
		if strings.HasPrefix(ev.Type, "page.") {
			out = append(out, ev)
		}
	}
	return out
}

func j(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestCreatePageDefaultsAndEvent(t *testing.T) {
	e := newEnv(t)
	rec := e.doH("POST", "/api/projects/"+e.pid.String()+"/pages", `{}`, e.c, map[string]string{"X-Client-Mutation-Id": "cm-1"})
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var b struct {
		Page json.RawMessage `json:"page"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b))
	assert.Equal(t, sorted(metaKeys), keysOf(t, b.Page))
	var m meta
	require.NoError(t, json.Unmarshal(b.Page, &m))
	assert.Equal(t, "", m.Title)
	assert.NotEmpty(t, m.SortKey)
	assert.EqualValues(t, 1, m.Version)
	assert.EqualValues(t, 0, m.ContentRev)
	assert.False(t, m.HasContent)
	assert.Nil(t, m.ParentID)
	assert.Equal(t, e.pid, m.ProjectID)
	require.NotNil(t, m.CreatedBy)
	assert.Equal(t, e.admin, *m.CreatedBy)
	assert.Nil(t, m.ContentUpdatedBy)

	evs := e.pageEvents()
	require.Len(t, evs, 1)
	ev := evs[0]
	assert.Equal(t, events.PageCreated, ev.Type)
	assert.Equal(t, m.ID, ev.EntityID)
	assert.EqualValues(t, 1, ev.Version)
	assert.Equal(t, "cm-1", ev.ClientMutationID)
	require.NotNil(t, ev.ActorUserID)
	assert.Equal(t, e.admin, *ev.ActorUserID)
	assert.JSONEq(t, string(b.Page), string(ev.Payload), "payload is the Meta")
}

func TestCreatePagePositions(t *testing.T) {
	e := newEnv(t)
	a, b, c := e.create(`{"title":"A"}`), e.create(`{"title":"B"}`), e.create(`{"title":"C"}`)
	assert.Less(t, a.SortKey, b.SortKey)
	assert.Less(t, b.SortKey, c.SortKey)

	x := e.create(`{"after_id":"` + a.ID.String() + `"}`)
	assert.Less(t, a.SortKey, x.SortKey)
	assert.Less(t, x.SortKey, b.SortKey)
	y := e.create(`{"before_id":"` + a.ID.String() + `"}`)
	assert.Less(t, y.SortKey, a.SortKey)
	z := e.create(`{"after_id":"` + a.ID.String() + `","before_id":"` + c.ID.String() + `"}`)
	assert.Less(t, a.SortKey, z.SortKey)
	assert.Less(t, z.SortKey, c.SortKey)
	// Not adjacent (x and b lie between): right after a, below x, never on a sibling's key.
	assert.Less(t, z.SortKey, x.SortKey)

	// The list is in sibling order.
	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/pages", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var l struct{ Pages []meta }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &l))
	require.Len(t, l.Pages, 6)
	for i := 1; i < len(l.Pages); i++ {
		assert.Less(t, l.Pages[i-1].SortKey, l.Pages[i].SortKey)
	}

	// Not siblings of the target parent, unknown, reversed, or the page itself.
	child := e.create(`{"parent_id":"` + a.ID.String() + `"}`)
	for _, body := range []string{
		`{"after_id":"` + child.ID.String() + `"}`,
		`{"before_id":"` + uuid.Must(uuid.NewV7()).String() + `"}`,
		`{"after_id":"` + c.ID.String() + `","before_id":"` + a.ID.String() + `"}`,
		`{"parent_id":"` + a.ID.String() + `","after_id":"` + b.ID.String() + `"}`,
	} {
		rec := e.createRaw(e.pid, e.c, body)
		require.Equal(t, 422, rec.Code, body)
		assert.Equal(t, apiErr{"invalid_position", "Posisi halaman tidak valid."}, errOf(t, rec), body)
	}
	rec = e.patch(a.ID, `{"after_id":"`+a.ID.String()+`"}`)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_position", errOf(t, rec).Code)
}

func TestPageTitleRules(t *testing.T) {
	e := newEnv(t)
	p := e.create(`{"title":"  Rapat  "}`)
	assert.Equal(t, "Rapat", p.Title)
	rec := e.createRaw(e.pid, e.c, j(map[string]string{"title": strings.Repeat("a", 201)}))
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apiErr{"invalid_page", "Judul halaman maksimal 200 karakter."}, errOf(t, rec))
	emoji := e.create(j(map[string]string{"title": strings.Repeat("😀", 200)}))
	assert.Equal(t, strings.Repeat("😀", 200), emoji.Title)
	rec = e.patch(p.ID, j(map[string]string{"title": strings.Repeat("é", 201)}))
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_page", errOf(t, rec).Code)
	// Control characters (NUL, line breaks) become spaces: a title is one line.
	ctl := e.create(j(map[string]string{"title": "a\x00b\nc"}))
	assert.Equal(t, "a b c", ctl.Title)
}

func TestSubPageRules(t *testing.T) {
	e := newEnv(t)
	parent := e.create(`{"title":"Induk"}`)
	child := e.create(`{"parent_id":"` + parent.ID.String() + `"}`)
	require.NotNil(t, child.ParentID)
	assert.Equal(t, parent.ID, *child.ParentID)

	rec := e.createRaw(e.pid, e.c, `{"parent_id":"`+child.ID.String()+`"}`)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apiErr{"invalid_parent", "Sub-halaman tidak bisa punya sub-halaman."}, errOf(t, rec))

	other := e.create(`{"title":"Lain"}`)
	e.create(`{"parent_id":"` + other.ID.String() + `"}`)
	rec = e.patch(other.ID, `{"parent_id":"`+parent.ID.String()+`"}`)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apiErr{"invalid_parent", "Halaman yang punya sub-halaman tidak bisa dijadikan sub-halaman."}, errOf(t, rec))

	pid2 := e.project(e.c, "LIN", false)
	rec = e.createRaw(pid2, e.c, `{"parent_id":"`+parent.ID.String()+`"}`)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, apiErr{"invalid_parent", "Induk harus halaman di proyek yang sama."}, errOf(t, rec))

	rec = e.patch(parent.ID, `{"parent_id":"`+parent.ID.String()+`"}`)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_parent", errOf(t, rec).Code)

	// A sub-page can move back to the top level.
	rec = e.patch(child.ID, `{"parent_id":null}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Nil(t, e.get(child.ID).ParentID)
}

func TestPatchPageFieldsAndEvent(t *testing.T) {
	e := newEnv(t)
	parent := e.create(`{"title":"Induk"}`)
	sib := e.create(`{"parent_id":"` + parent.ID.String() + `"}`)
	p := e.create(`{"title":"Lama"}`)
	base := len(e.pageEvents())

	rec := e.patch(p.ID, `{"title":"Baru"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var b struct{ Page meta }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b))
	assert.Equal(t, "Baru", b.Page.Title)
	assert.EqualValues(t, 2, b.Page.Version)
	evs := e.pageEvents()
	require.Len(t, evs, base+1)
	ev := evs[base]
	assert.Equal(t, events.PageUpdated, ev.Type)
	assert.EqualValues(t, 2, ev.Version)
	var pl struct {
		Fields []string `json:"fields"`
		Title  string   `json:"title"`
	}
	require.NoError(t, json.Unmarshal(ev.Payload, &pl))
	assert.Equal(t, []string{"title"}, pl.Fields)
	assert.Equal(t, "Baru", pl.Title)
	assert.Equal(t, sorted(append(append([]string{}, metaKeys...), "fields")), keysOf(t, ev.Payload))

	move := `{"parent_id":"` + parent.ID.String() + `","after_id":"` + sib.ID.String() + `"}`
	rec = e.patch(p.ID, move)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	evs = e.pageEvents()
	require.Len(t, evs, base+2)
	require.NoError(t, json.Unmarshal(evs[base+1].Payload, &pl))
	assert.Equal(t, []string{"parent", "order"}, pl.Fields)
	moved := e.get(p.ID)
	require.NotNil(t, moved.ParentID)
	assert.Equal(t, parent.ID, *moved.ParentID)
	assert.Less(t, sib.SortKey, moved.SortKey)
	assert.EqualValues(t, 3, moved.Version)

	// The same PATCH again, and an empty one: 200, no event, no bump.
	for _, body := range []string{`{"title":"Baru","parent_id":"` + parent.ID.String() + `","after_id":"` + sib.ID.String() + `"}`, `{}`} {
		rec = e.patch(p.ID, body)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b))
		assert.EqualValues(t, 3, b.Page.Version, body)
		assert.Equal(t, moved.SortKey, b.Page.SortKey, body)
	}
	assert.Len(t, e.pageEvents(), base+2)
}

func TestPageLimitPerProject(t *testing.T) {
	e := newEnv(t)
	e.exec(`INSERT INTO pages (id, project_id, sort_key) SELECT gen_random_uuid(), $1, 'a0' FROM generate_series(1, $2::int)`, e.pid, pages.MaxPagesPerProject)
	rec := e.createRaw(e.pid, e.c, `{}`)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"too_many_pages", "Maksimal 1000 halaman per proyek."}, errOf(t, rec))
	e.exec(`UPDATE pages SET deleted_at = now() WHERE id = (SELECT id FROM pages WHERE project_id = $1 LIMIT 1)`, e.pid)
	require.Equal(t, 201, e.createRaw(e.pid, e.c, `{}`).Code, "soft-deleted pages do not count")
}

func TestPagesArchivedProject(t *testing.T) {
	e := newEnv(t)
	p := e.create(`{"title":"Arsip"}`)
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, e.pid)
	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/pages", "", e.c)
	require.Equal(t, 200, rec.Code)
	rec = e.do("GET", "/api/pages/"+p.ID.String(), "", e.c)
	require.Equal(t, 200, rec.Code)
	var g struct{ Mode string }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &g))
	assert.Equal(t, "read", g.Mode)
	for _, rec := range []*httptest.ResponseRecorder{e.createRaw(e.pid, e.c, `{}`), e.patch(p.ID, `{"title":"x"}`)} {
		require.Equal(t, 409, rec.Code, rec.Body.String())
		assert.Equal(t, "project_archived", errOf(t, rec).Code)
	}
}

func TestGetPageContentAndMode(t *testing.T) {
	e := newEnv(t)
	p := e.create(`{}`)
	rec := e.do("GET", "/api/pages/"+p.ID.String(), "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var raw map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	assert.Equal(t, sorted([]string{"page", "content", "mode"}), keysOf(t, rec.Body.Bytes()))
	assert.JSONEq(t, `null`, string(raw["content"]))
	assert.JSONEq(t, `"write"`, string(raw["mode"]))

	doc := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Halo"}]}]}`
	e.exec(`UPDATE pages SET content = $2::jsonb, ydoc_state = '\x01'::bytea WHERE id = $1`, p.ID, doc)
	rec = e.do("GET", "/api/pages/"+p.ID.String(), "", e.c)
	require.Equal(t, 200, rec.Code)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	assert.JSONEq(t, doc, string(raw["content"]))
	var m meta
	require.NoError(t, json.Unmarshal(raw["page"], &m))
	assert.True(t, m.HasContent)
}

func TestPageNotFoundIdenticalBytes(t *testing.T) {
	e := newEnv(t)
	e.user("b@x.test", "Bob", "member")
	bob := e.login("b@x.test")
	priv := e.project(e.c, "PRV", true)
	var hidden struct{ Page meta }
	rec := e.createRaw(priv, e.c, `{"title":"Rahasia"}`)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &hidden))
	gone := e.create(`{"title":"Dihapus"}`)
	e.exec(`UPDATE pages SET deleted_at = now() WHERE id = $1`, gone.ID)

	strip := func(rec *httptest.ResponseRecorder) (int, string, http.Header) {
		h := rec.Header().Clone()
		h.Del("Date")
		return rec.Code, rec.Body.String(), h
	}
	for _, method := range []string{"GET", "PATCH"} {
		body := ""
		if method == "PATCH" {
			body = `{"title":"x"}`
		}
		var first []any
		for _, id := range []string{hidden.Page.ID.String(), uuid.Must(uuid.NewV7()).String(), gone.ID.String(), "bukan-uuid"} {
			code, b, h := strip(e.do(method, "/api/pages/"+id, body, bob))
			got := []any{code, b, h}
			if first == nil {
				first = got
				assert.Equal(t, 404, code)
				assert.JSONEq(t, `{"error":{"code":"page_not_found","message":"Halaman tidak ditemukan."}}`, b)
				continue
			}
			assert.Equal(t, first, got, "%s %s", method, id)
		}
	}
}

func TestSnapshotCarriesPages(t *testing.T) {
	e := newEnv(t)
	live := e.create(`{"title":"Hidup"}`)
	dead := e.create(`{"title":"Mati"}`)
	e.exec(`UPDATE pages SET deleted_at = now(), content = '{"type":"doc"}', content_text = 'rahasia', ydoc_state = '\x01' WHERE id = $1`, dead.ID)
	e.exec(`UPDATE pages SET content = '{"type":"doc"}', content_text = 'teks', ydoc_state = '\x01' WHERE id = $1`, live.ID)
	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var s struct {
		Pages    []json.RawMessage `json:"pages"`
		Protocol int               `json:"protocol"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &s))
	assert.Equal(t, 4, s.Protocol)
	require.Len(t, s.Pages, 1)
	assert.Equal(t, sorted(metaKeys), keysOf(t, s.Pages[0]), "metadata only: no ydoc_state, content or content_text")
	var m meta
	require.NoError(t, json.Unmarshal(s.Pages[0], &m))
	assert.Equal(t, live.ID, m.ID)
	assert.True(t, m.HasContent)
	assert.NotContains(t, rec.Body.String(), "teks")
}

func TestSnapshotPagesEmptyArray(t *testing.T) {
	e := newEnv(t)
	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", "", e.c)
	require.Equal(t, 200, rec.Code)
	var raw map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	assert.JSONEq(t, `[]`, string(raw["pages"]))
}

func TestPageListHiddenProject(t *testing.T) {
	e := newEnv(t)
	e.user("b@x.test", "Bob", "member")
	bob := e.login("b@x.test")
	priv := e.project(e.c, "PRV", true)
	for _, rec := range []*httptest.ResponseRecorder{
		e.do("GET", "/api/projects/"+priv.String()+"/pages", "", bob),
		e.createRaw(priv, bob, `{}`),
	} {
		require.Equal(t, 404, rec.Code, rec.Body.String())
		assert.Equal(t, "project_not_found", errOf(t, rec).Code)
	}
}

func TestPageTitleDropsFormatAndSeparators(t *testing.T) {
	e := newEnv(t)
	// U+2028/U+2029 become spaces; bidi and other format characters (Cf) are
	// dropped, except the zero-width joiner that emoji sequences need.
	p := e.create(j(map[string]string{"title": "a\u2028b\u2029c \u202Eevil\u202C \u2066x\u2069 \uFEFFd\u00AD"}))
	assert.Equal(t, "a b c evil x d", p.Title)
	family := "👩\u200D👩\u200D👧"
	assert.Equal(t, family, e.create(j(map[string]string{"title": family})).Title)
	assert.Equal(t, "", e.create(j(map[string]string{"title": "\u200B\u202E"})).Title)
	// Controller ruling: ZWNJ (Persian and other scripts) and the LRM/RLM
	// marks are kept too; embeddings, overrides and isolates still go.
	kept := "می\u200Cخواهم \u200Eabc\u200F"
	assert.Equal(t, kept, e.create(j(map[string]string{"title": kept})).Title)
	assert.Equal(t, "ab", e.create(j(map[string]string{"title": "\u202Aa\u202B\u202Db\u2067\u2068"})).Title)
}

func TestPatchDeletedPageInArchivedProject(t *testing.T) {
	e := newEnv(t)
	p := e.create(`{"title":"Dihapus"}`)
	e.exec(`UPDATE pages SET deleted_at = now() WHERE id = $1`, p.ID)
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, e.pid)
	for _, rec := range []*httptest.ResponseRecorder{e.do("GET", "/api/pages/"+p.ID.String(), "", e.c), e.patch(p.ID, `{"title":"x"}`)} {
		require.Equal(t, 404, rec.Code, rec.Body.String())
		assert.JSONEq(t, `{"error":{"code":"page_not_found","message":"Halaman tidak ditemukan."}}`, rec.Body.String())
	}
}

func TestRepeatedPositionPatchIsNoop(t *testing.T) {
	e := newEnv(t)
	a, b, c := e.create(`{"title":"A"}`), e.create(`{"title":"B"}`), e.create(`{"title":"C"}`)
	// before_id only, same parent: the first PATCH moves c before a, the
	// repeat changes nothing.
	before := `{"before_id":"` + a.ID.String() + `"}`
	require.Equal(t, 200, e.patch(c.ID, before).Code)
	moved := e.get(c.ID)
	assert.Less(t, moved.SortKey, a.SortKey)
	n := len(e.pageEvents())
	rec := e.patch(c.ID, before)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, moved.SortKey, e.get(c.ID).SortKey)
	assert.Equal(t, moved.Version, e.get(c.ID).Version)
	assert.Equal(t, n, len(e.pageEvents()))

	// Both anchors with another sibling between them: b already lies
	// between c and the last page, so re-sending them is a no-op.
	d := e.create(`{"title":"D"}`)
	both := `{"after_id":"` + c.ID.String() + `","before_id":"` + d.ID.String() + `"}`
	cur := e.get(b.ID)
	rec = e.patch(b.ID, both)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, cur.SortKey, e.get(b.ID).SortKey)
	assert.Equal(t, cur.Version, e.get(b.ID).Version)
	assert.Equal(t, n+1, len(e.pageEvents()), "only d's page.created")
}

func TestParentChangeAppendsAfterLastChild(t *testing.T) {
	e := newEnv(t)
	parent := e.create(`{"title":"Induk"}`)
	c1 := e.create(`{"parent_id":"` + parent.ID.String() + `"}`)
	c2 := e.create(`{"parent_id":"` + parent.ID.String() + `"}`)
	p := e.create(`{"title":"Pindah"}`)
	rec := e.patch(p.ID, `{"parent_id":"`+parent.ID.String()+`"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	moved := e.get(p.ID)
	require.NotNil(t, moved.ParentID)
	assert.Equal(t, parent.ID, *moved.ParentID)
	assert.Less(t, c1.SortKey, c2.SortKey)
	assert.Less(t, c2.SortKey, moved.SortKey, "after the new parent's last child")
}
