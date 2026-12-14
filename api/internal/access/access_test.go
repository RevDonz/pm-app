package access_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/access"
	"pmapp/internal/apitokens"
	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/server"
	"pmapp/internal/storage"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
)

// fixture: the admin (e.UID, a member of every project it creates) owns
// public A (e.P), public B and private Priv; member M sees A and B, not Priv.
type fixture struct {
	*apienv.Env
	B, Priv apienv.Project
	M       uuid.UUID
	MC      *http.Cookie
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	e := apienv.New(t, "AAA", nil)
	f := &fixture{Env: e}
	f.B = e.Project(e.C, "BBB", false)
	f.Priv = e.Project(e.C, "PRV", true)
	f.M = e.User("m@x.test", "Anggota", "member")
	f.MC = e.Login("m@x.test")
	return f
}

// principal resolves a token of user with opts through the real store.
func (f *fixture) principal(user uuid.UUID, o testutil.TokenOpts) (auth.User, string) {
	f.T.Helper()
	raw := testutil.InsertAPIToken(f.T, f.Pool, user, o)
	u, err := apitokens.NewStore(f.Pool).LookupToken(context.Background(), raw)
	require.NoError(f.T, err)
	return u, raw
}

func TestCheckOrder(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	q := dbq.New(f.Pool)
	notFound := &httpx.Error{Status: 404, Code: "project_not_found", Message: "Proyek tidak ditemukan"}
	forbidden := auth.ErrTokenProjectForbidden()

	// M's token limited to A.
	tokA, _ := f.principal(f.M, testutil.TokenOpts{ProjectIDs: []uuid.UUID{f.P.ID}})
	assert.Equal(t, notFound, access.Check(ctx, q, tokA, f.Priv.ID), "hidden from the owner: 404, never 403")
	assert.Equal(t, forbidden, access.Check(ctx, q, tokA, f.B.ID), "visible, outside the token: 403")
	assert.Nil(t, access.Check(ctx, q, tokA, f.P.ID))
	assert.Equal(t, notFound, access.Check(ctx, q, tokA, uuid.Must(uuid.NewV7())), "missing: 404")

	// A token naming a project its owner cannot see still gets 404 there.
	tokPriv, _ := f.principal(f.M, testutil.TokenOpts{ProjectIDs: []uuid.UUID{f.Priv.ID}})
	assert.Equal(t, notFound, access.Check(ctx, q, tokPriv, f.Priv.ID))

	// All-projects token and session: visibility only.
	all, _ := f.principal(f.M, testutil.TokenOpts{})
	session := auth.User{ID: f.M, Role: "member"}
	for name, p := range map[string]auth.User{"all-projects token": all, "session": session} {
		assert.Nil(t, access.Check(ctx, q, p, f.P.ID), name)
		assert.Nil(t, access.Check(ctx, q, p, f.B.ID), name)
		assert.Equal(t, notFound, access.Check(ctx, q, p, f.Priv.ID), name)
	}

	// CanView: both conditions.
	for _, c := range []struct {
		p    auth.User
		id   uuid.UUID
		want bool
	}{
		{tokA, f.P.ID, true}, {tokA, f.B.ID, false}, {tokA, f.Priv.ID, false},
		{session, f.B.ID, true}, {session, f.Priv.ID, false},
		{auth.User{ID: f.UID}, f.Priv.ID, true},
	} {
		ok, err := access.CanView(ctx, q, c.p, c.id)
		require.NoError(t, err)
		assert.Equal(t, c.want, ok, "principal %s project %s", c.p.ID, c.id)
	}
}

// response is what a client can observe, minus the Date header.
type response struct {
	Status int
	Header http.Header
	Body   string
}

func observe(rec *httptest.ResponseRecorder) response {
	h := rec.Header().Clone()
	h.Del("Date")
	return response{rec.Code, h, rec.Body.String()}
}

func serve(h http.Handler, method, path string, c *http.Cookie, raw string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, nil)
	req.Header.Set("Origin", apienv.BaseURL)
	if c != nil {
		req.AddCookie(c)
	}
	if raw != "" {
		req.Header.Set("Authorization", "Bearer "+raw)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// withStore is the api of f with attachments enabled (a disk store).
func (f *fixture) withStore(t *testing.T) http.Handler {
	store, err := storage.NewDiskStore(t.TempDir())
	require.NoError(t, err)
	return server.New(server.Deps{Pool: f.Pool, BaseURL: apienv.BaseURL, Store: store,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}})
}

// attachment inserts an attachment row on item (no blob is needed to be refused).
func (f *fixture) attachment(projectID, itemID uuid.UUID) uuid.UUID {
	id := uuid.Must(uuid.NewV7())
	key, err := storage.NewKey()
	require.NoError(f.T, err)
	f.Exec(`INSERT INTO attachments (id, project_id, item_id, uploader_user_id, file_name, content_type, size_bytes, sha256, storage_key)
	        VALUES ($1, $2, $3, $4, 'a.txt', 'text/plain', 1, $5, $6)`,
		id, projectID, itemID, f.UID, make([]byte, 32), key)
	return id
}

func TestHiddenAndMissing404AreIdentical(t *testing.T) {
	f := newFixture(t)
	h := f.withStore(t)
	hiddenItem := f.CreateIn(f.Priv, `{"title":"Rahasia"}`)
	hiddenAtt := f.attachment(f.Priv.ID, hiddenItem.ID)
	_, raw := f.principal(f.M, testutil.TokenOpts{})
	random := func() string { return uuid.Must(uuid.NewV7()).String() }
	for _, c := range []struct{ hidden, missing string }{
		{"/api/projects/" + f.Priv.ID.String() + "/snapshot", "/api/projects/" + random() + "/snapshot"},
		{"/api/items/" + hiddenItem.ID.String(), "/api/items/" + random()},
		{"/api/attachments/" + hiddenAtt.String(), "/api/attachments/" + random()},
		{"/api/items/" + hiddenItem.ID.String() + "/attachments", "/api/items/" + random() + "/attachments"},
	} {
		for name, do := range map[string]func(string) *httptest.ResponseRecorder{
			"session": func(p string) *httptest.ResponseRecorder { return serve(h, "GET", p, f.MC, "") },
			"token":   func(p string) *httptest.ResponseRecorder { return serve(h, "GET", p, nil, raw) },
		} {
			hidden, missing := observe(do(c.hidden)), observe(do(c.missing))
			assert.Equal(t, http.StatusNotFound, hidden.Status, "%s %s: %s", name, c.hidden, hidden.Body)
			assert.Equal(t, missing, hidden, "%s: hidden %s vs missing %s", name, c.hidden, c.missing)
		}
	}
}

func searchProjects(t *testing.T, rec *httptest.ResponseRecorder) []uuid.UUID {
	t.Helper()
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var out struct {
		Results []struct {
			Project struct {
				ID uuid.UUID `json:"id"`
			} `json:"project"`
		} `json:"results"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	var ids []uuid.UUID
	for _, r := range out.Results {
		ids = append(ids, r.Project.ID)
	}
	return ids
}

func TestPerProjectTokenSeesOnlyItsProjects(t *testing.T) {
	f := newFixture(t)
	pub := f.CreateIn(f.P, `{"title":"Kolibri publik"}`)
	prv := f.CreateIn(f.Priv, `{"title":"Kolibri rahasia"}`)

	// The owner's session sees both.
	assert.ElementsMatch(t, []uuid.UUID{f.P.ID, f.Priv.ID}, searchProjects(t, f.Do("GET", "/api/search?q=kolibri", "", f.C)))

	_, raw := f.principal(f.UID, testutil.TokenOpts{ProjectIDs: []uuid.UUID{f.P.ID}})
	rec := f.DoToken("GET", "/api/projects", "", raw)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var ps []struct {
		ID uuid.UUID `json:"id"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &ps))
	require.Len(t, ps, 1)
	assert.Equal(t, f.P.ID, ps[0].ID)

	rec = f.DoToken("GET", "/api/projects?archived=1", "", raw)
	require.Equal(t, http.StatusOK, rec.Code)
	f.Exec(`UPDATE projects SET archived_at = now() WHERE id IN ($1, $2)`, f.P.ID, f.Priv.ID)
	rec = f.DoToken("GET", "/api/projects?archived=1", "", raw)
	require.Equal(t, http.StatusOK, rec.Code)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &ps))
	require.Len(t, ps, 1, "archived list follows the token too")
	assert.Equal(t, f.P.ID, ps[0].ID)
	f.Exec(`UPDATE projects SET archived_at = NULL`)

	assert.Equal(t, []uuid.UUID{f.P.ID}, searchProjects(t, f.DoToken("GET", "/api/search?q=kolibri", "", raw)))
	assert.Empty(t, searchProjects(t, f.DoToken("GET", "/api/search?q=PRV-"+fmt.Sprint(prv.Number), "", raw)))

	rec = f.DoToken("GET", fmt.Sprintf("/api/items/lookup?key=AAA-%d", pub.Number), "", raw)
	assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	rec = f.DoToken("GET", fmt.Sprintf("/api/items/lookup?key=PRV-%d", prv.Number), "", raw)
	assert.Equal(t, http.StatusNotFound, rec.Code, rec.Body.String())
	assert.Equal(t, "item_not_found", apienv.ErrOf(t, rec).Code)
}

func TestTokenLosesAccessWithOwner(t *testing.T) {
	f := newFixture(t)
	f.Exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, f.Priv.ID, f.M)
	_, raw := f.principal(f.M, testutil.TokenOpts{ProjectIDs: []uuid.UUID{f.Priv.ID}})
	path := "/api/projects/" + f.Priv.ID.String() + "/snapshot"
	require.Equal(t, http.StatusOK, f.DoToken("GET", path, "", raw).Code)

	f.Exec(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, f.Priv.ID, f.M)
	rec := f.DoToken("GET", path, "", raw)
	require.Equal(t, http.StatusNotFound, rec.Code, rec.Body.String())
	assert.Equal(t, "project_not_found", apienv.ErrOf(t, rec).Code)
}

// TestEveryTokenRouteEnforcesBoundary: a token limited to A, with an id from
// B (which its owner sees), is refused with 403 token_project_forbidden and
// nothing else on every token route that takes an id; writes change nothing.
func TestEveryTokenRouteEnforcesBoundary(t *testing.T) {
	f := newFixture(t)
	h := f.withStore(t)
	itemB := f.CreateIn(f.B, `{"title":"Di B"}`)
	otherB := f.CreateIn(f.B, `{"title":"Lain di B"}`)
	attB := f.attachment(f.B.ID, itemB.ID)
	cycleB := uuid.Must(uuid.NewV7())
	f.Exec(`INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by) VALUES ($1, $2, 'S1', '2026-12-14', '2026-12-27', $3)`, cycleB, f.B.ID, f.UID)
	relB := uuid.Must(uuid.NewV7())
	f.Exec(`INSERT INTO item_relations (id, project_id, from_item_id, to_item_id, kind, created_by) VALUES ($1, $2, $3, $4, 'relates_to', $5)`,
		relB, f.B.ID, itemB.ID, otherB.ID, f.UID)
	statusB := f.StatusIn(f.B.ID, "started")
	pageB := uuid.Must(uuid.NewV7())
	f.Exec(`INSERT INTO pages (id, project_id, title, sort_key, created_by, updated_by) VALUES ($1, $2, 'Di B', 'a0', $3, $3)`,
		pageB, f.B.ID, f.UID)
	_, raw := f.principal(f.UID, testutil.TokenOpts{ProjectIDs: []uuid.UUID{f.P.ID}})

	bodies := map[string]string{
		"POST /api/projects/{id}/items":  `{"title":"Baru"}`,
		"PATCH /api/items/{id}":          `{"title":"Diubah"}`,
		"POST /api/items/{id}/move":      fmt.Sprintf(`{"status_id":%q,"sort_key":"a"}`, statusB),
		"POST /api/items/{id}/comments":  `{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x"}]}]}}`,
		"POST /api/items/{id}/relations": fmt.Sprintf(`{"kind":"blocks","item_id":%q}`, otherB.ID),
	}
	before := f.Count(`SELECT count(*) FROM project_events`)
	checked := 0
	for _, tr := range server.TokenRoutes {
		if !strings.Contains(tr.Pattern, "{id}") {
			continue
		}
		var id uuid.UUID
		switch {
		case strings.HasPrefix(tr.Pattern, "/api/projects/"):
			id = f.B.ID
		case strings.HasPrefix(tr.Pattern, "/api/items/"):
			id = itemB.ID
		case strings.HasPrefix(tr.Pattern, "/api/attachments/"):
			id = attB
		case strings.HasPrefix(tr.Pattern, "/api/cycles/"):
			id = cycleB
		case strings.HasPrefix(tr.Pattern, "/api/relations/"):
			id = relB
		case strings.HasPrefix(tr.Pattern, "/api/pages/"):
			id = pageB
		default:
			t.Fatalf("no id of B for %s", tr.Pattern)
		}
		checked++
		key := tr.Method + " " + tr.Pattern
		req := httptest.NewRequest(tr.Method, strings.Replace(tr.Pattern, "{id}", id.String(), 1), strings.NewReader(bodies[key]))
		req.Header.Set("Authorization", "Bearer "+raw)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		require.Equal(t, http.StatusForbidden, rec.Code, "%s: %s", key, rec.Body.String())
		assert.JSONEq(t, `{"error":{"code":"token_project_forbidden","message":"Token ini tidak berlaku untuk proyek ini."}}`, rec.Body.String(), key)
	}
	assert.Equal(t, 17, checked)
	assert.Equal(t, before, f.Count(`SELECT count(*) FROM project_events`), "no write happened")
	assert.Equal(t, 1, f.Count(`SELECT count(*) FROM item_relations`))
	assert.Zero(t, f.Count(`SELECT count(*) FROM comments`))
}

// T3 follow-up (Security): the write routes reachable by tokens resolve the
// item and run RequireWrite before they validate the request, so a hidden
// item answers exactly like a missing one whatever the body or the
// X-Client-Mutation-Id header (no existence oracle). For a token outside its
// project the answer is 403 token_project_forbidden, not a validation error.
func TestHiddenItemWritesAnswerLikeMissingWhateverTheBody(t *testing.T) {
	f := newFixture(t)
	hidden := f.CreateIn(f.Priv, `{"title":"Rahasia"}`)
	_, raw := f.principal(f.M, testutil.TokenOpts{})
	missing := uuid.Must(uuid.NewV7()).String()
	bodies := []string{`{`, `[]`, `{"status_id":"` + uuid.Must(uuid.NewV7()).String() + `"}`, `{"title":""}`, `{"kind":"nope"}`, `{}`}
	routes := []struct{ method, suffix string }{
		{"PATCH", ""}, {"POST", "/comments"}, {"POST", "/relations"}, {"POST", "/move"},
	}
	send := func(method, path, body, auth string, hdr ...string) response {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if auth == "" {
			req.Header.Set("Origin", apienv.BaseURL)
			req.AddCookie(f.MC)
		} else {
			req.Header.Set("Authorization", "Bearer "+auth)
		}
		for i := 0; i+1 < len(hdr); i += 2 {
			req.Header.Set(hdr[i], hdr[i+1])
		}
		rec := httptest.NewRecorder()
		f.H.ServeHTTP(rec, req)
		return observe(rec)
	}
	for _, rt := range routes {
		for _, body := range bodies {
			for name, tok := range map[string]string{"session": "", "token": raw} {
				h := send(rt.method, "/api/items/"+hidden.ID.String()+rt.suffix, body, tok)
				m := send(rt.method, "/api/items/"+missing+rt.suffix, body, tok)
				assert.Equal(t, http.StatusNotFound, h.Status, "%s %s %s body %s: %s", name, rt.method, rt.suffix, body, h.Body)
				assert.Equal(t, m, h, "%s %s %s body %s", name, rt.method, rt.suffix, body)
			}
		}
		// a malformed mutation id is refused alike for both (before any lookup)
		h := send(rt.method, "/api/items/"+hidden.ID.String()+rt.suffix, `{`, "", "X-Client-Mutation-Id", strings.Repeat("x", 65))
		m := send(rt.method, "/api/items/"+missing+rt.suffix, `{`, "", "X-Client-Mutation-Id", strings.Repeat("x", 65))
		assert.Equal(t, m, h, "%s %s: bad mutation id", rt.method, rt.suffix)
	}

	// Bodies over the 1 MiB limit (413 when the item is writable) answer
	// like any other body: a hidden item is a missing one.
	big := `{"title":"` + strings.Repeat("a", 1<<20+16) + `"}`
	for _, rt := range routes {
		for name, tok := range map[string]string{"session": "", "token": raw} {
			h := send(rt.method, "/api/items/"+hidden.ID.String()+rt.suffix, big, tok)
			m := send(rt.method, "/api/items/"+missing+rt.suffix, big, tok)
			assert.Equal(t, http.StatusNotFound, h.Status, "%s %s %s: big body", name, rt.method, rt.suffix)
			assert.Equal(t, m, h, "%s %s %s: big body", name, rt.method, rt.suffix)
		}
	}

	// Create in a project: a hidden project answers like a missing one,
	// whatever the body (invalid, a validation error, oversized, requester
	// fields through a token).
	missingProject := uuid.Must(uuid.NewV7()).String()
	for _, body := range append(bodies, big, `{"title":"x","requester_email":"a@b.co"}`, `{"title":"x","type":"nope"}`) {
		for name, tok := range map[string]string{"session": "", "token": raw} {
			h := send("POST", "/api/projects/"+f.Priv.ID.String()+"/items", body, tok)
			m := send("POST", "/api/projects/"+missingProject+"/items", body, tok)
			assert.Equal(t, http.StatusNotFound, h.Status, "%s create body %.40s: %s", name, body, h.Body)
			assert.Equal(t, m, h, "%s create body %.40s", name, body)
		}
	}
	// The writable project still gets the precise answer.
	assert.Equal(t, http.StatusRequestEntityTooLarge, send("POST", "/api/projects/"+f.P.ID.String()+"/items", big, "").Status)
	assert.Equal(t, http.StatusBadRequest, send("POST", "/api/projects/"+f.P.ID.String()+"/items", `{`, "").Status)

	// A token limited to A gets 403 on B's item, whatever the body.
	itemB := f.CreateIn(f.B, `{"title":"Di B"}`)
	_, tokA := f.principal(f.UID, testutil.TokenOpts{ProjectIDs: []uuid.UUID{f.P.ID}})
	for _, rt := range routes {
		for _, body := range bodies {
			got := send(rt.method, "/api/items/"+itemB.ID.String()+rt.suffix, body, tokA)
			assert.Equal(t, http.StatusForbidden, got.Status, "%s %s body %s: %s", rt.method, rt.suffix, body, got.Body)
		}
	}
}
