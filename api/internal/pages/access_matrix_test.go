package pages_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/events"
	"pmapp/internal/pages"
	"pmapp/internal/testutil"
)

// pagesRoutes lists the routes of h ("METHOD pattern") that a handler of this
// package serves or whose path names a page.
func pagesRoutes(t *testing.T, h http.Handler) []string {
	t.Helper()
	routes, ok := h.(chi.Routes)
	require.True(t, ok, "the handler is the chi router itself")
	var out []string
	require.NoError(t, chi.Walk(routes, func(method, pattern string, handler http.Handler, _ ...func(http.Handler) http.Handler) error {
		v := reflect.ValueOf(handler)
		if v.Kind() != reflect.Func {
			// Such a handler does not show its package. Should a route ever need
			// one, allow it here by method and pattern, after checking by hand.
			return fmt.Errorf("%s %s is served by a %s, not a plain func", method, pattern, v.Type())
		}
		name := runtime.FuncForPC(v.Pointer()).Name()
		if strings.HasPrefix(name, "pmapp/internal/pages.") || strings.Contains(pattern, "page") {
			out = append(out, method+" "+pattern)
		}
		return nil
	}))
	slices.Sort(out)
	return out
}

// matrixTarget is what one request of the matrix aims at.
type matrixTarget struct{ project, live, trashed, revision, trashedRevision uuid.UUID }

type matrixRoute struct {
	// id is the route's {id}; gone (nil: no such thing) is one that answers
	// like an unknown id to everybody.
	id, gone func(matrixTarget) uuid.UUID
	notFound apiErr
	// bodies: the first is the valid one. The others break a rule; which rule
	// answers first must not tell a hidden id from an unknown one.
	bodies []string
	// want and wantArchived are the status for a user who sees the project.
	want, wantArchived func(admin bool) int
}

func always(code int) func(bool) int { return func(bool) int { return code } }

// adminOnly: the fixture's pages were created by AdminMember, so anybody else
// who sees them but is no admin gets 403.
func adminOnly(code int) func(bool) int {
	return func(admin bool) int {
		if admin {
			return code
		}
		return 403
	}
}

// publicRoutes take a link token instead of a session (share_test.go).
var publicRoutes = []string{"GET /api/share/{token}", "GET /api/share/{token}/pages/{id}"}

var (
	errMatrixProject = apiErr{"project_not_found", "Proyek tidak ditemukan"}
	errMatrixPage    = apiErr{"page_not_found", "Halaman tidak ditemukan."}
)

// accessMatrix has every public Pages route; TestPagesAccessMatrix compares
// its keys with the router.
func accessMatrix() map[string]matrixRoute {
	project := func(t matrixTarget) uuid.UUID { return t.project }
	live := func(t matrixTarget) uuid.UUID { return t.live }
	trashed := func(t matrixTarget) uuid.UUID { return t.trashed }
	long := strings.Repeat("a", pages.MaxTitleChars+1)
	writes := []string{`{"title":"Matriks"}`, `{"title":"` + long + `"}`, `{bukan json`, `{"tidak_dikenal":1}`,
		`{"parent_id":"` + uuid.NewString() + `"}`, `{"after_id":"` + uuid.NewString() + `"}`}
	none := []string{""}
	return map[string]matrixRoute{
		"GET /api/projects/{id}/pages":       {id: project, notFound: errMatrixProject, bodies: none, want: always(200), wantArchived: always(200)},
		"POST /api/projects/{id}/pages":      {id: project, notFound: errMatrixProject, bodies: writes, want: always(201), wantArchived: always(409)},
		"GET /api/projects/{id}/pages/trash": {id: project, notFound: errMatrixProject, bodies: none, want: always(200), wantArchived: always(200)},
		"GET /api/pages/{id}":                {id: live, gone: trashed, notFound: errMatrixPage, bodies: none, want: always(200), wantArchived: always(200)},
		"PATCH /api/pages/{id}":              {id: live, gone: trashed, notFound: errMatrixPage, bodies: writes, want: always(200), wantArchived: always(409)},
		// Only the page's creator or an admin deletes it (G18).
		"DELETE /api/pages/{id}": {id: live, gone: trashed, notFound: errMatrixPage, bodies: none, want: func(admin bool) int {
			if admin {
				return 204
			}
			return 403
		}, wantArchived: always(409)},
		// The public link: whoever reads the page sees it; only its creator or an
		// admin switches it, off also in an archived project.
		"GET /api/pages/{id}/share":         {id: live, gone: trashed, notFound: errMatrixPage, bodies: none, want: always(200), wantArchived: always(200)},
		"POST /api/pages/{id}/share":        {id: live, gone: trashed, notFound: errMatrixPage, bodies: none, want: adminOnly(200), wantArchived: always(409)},
		"DELETE /api/pages/{id}/share":      {id: live, gone: trashed, notFound: errMatrixPage, bodies: none, want: adminOnly(200), wantArchived: adminOnly(200)},
		"POST /api/pages/{id}/restore":      {id: trashed, notFound: errMatrixPage, bodies: none, want: always(200), wantArchived: always(409)},
		"POST /api/pages/{id}/collab-token": {id: live, gone: trashed, notFound: errMatrixPage, bodies: none, want: always(200), wantArchived: always(200)},
		"GET /api/pages/{id}/revisions":     {id: live, gone: trashed, notFound: errMatrixPage, bodies: none, want: always(200), wantArchived: always(200)},
		"GET /api/page-revisions/{id}": {id: func(t matrixTarget) uuid.UUID { return t.revision }, gone: func(t matrixTarget) uuid.UUID { return t.trashedRevision },
			notFound: errMatrixPage, bodies: none, want: always(200), wantArchived: always(200)},
	}
}

// cookieOf is a new session of a user without a password (VisFixture).
func (e *env) cookieOf(user uuid.UUID) *http.Cookie {
	e.t.Helper()
	raw, err := auth.NewSessions(e.pool).Create(context.Background(), user)
	require.NoError(e.t, err)
	return &http.Cookie{Name: auth.CookieName, Value: raw}
}

// matrixTarget writes a live page and a trashed one, both with content and a
// revision, created by creator in project.
func (e *env) matrixTarget(project, creator uuid.UUID) matrixTarget {
	e.t.Helper()
	id := func() uuid.UUID { return uuid.Must(uuid.NewV7()) }
	out := matrixTarget{project: project, live: id(), trashed: id(), revision: id(), trashedRevision: id()}
	for _, p := range []struct {
		page, rev uuid.UUID
		deleted   bool
	}{{out.live, out.revision, false}, {out.trashed, out.trashedRevision, true}} {
		e.exec(`INSERT INTO pages (id, project_id, title, sort_key, ydoc_state, content, content_text, content_bytes, content_rev, created_by, deleted_at, delete_batch)
			SELECT $1, $2, 'Rahasia ' || $1::uuid, 'a0', '\x0102', '{"type":"doc"}', 'isi rahasia', 2, 1, $3,
			       CASE WHEN $4::boolean THEN now() END, CASE WHEN $4::boolean THEN gen_random_uuid() END`, p.page, project, creator, p.deleted)
		e.exec(`INSERT INTO page_revisions (id, page_id, project_id, content, content_text, created_at) VALUES ($1, $2, $3, '{"type":"doc"}', 'isi lama', now())`,
			p.rev, p.page, project)
	}
	return out
}

// pagesState digests everything a Pages request could change in project.
func (e *env) pagesState(project uuid.UUID) string {
	e.t.Helper()
	var s string
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT concat_ws('/',
		(SELECT md5(string_agg(p::text, '|' ORDER BY p.id)) FROM pages p WHERE project_id = $1),
		(SELECT count(*) FROM page_revisions WHERE project_id = $1),
		(SELECT count(*) FROM project_events WHERE project_id = $1),
		(SELECT count(*) FROM collab_grants WHERE project_id = $1))`, project).Scan(&s))
	return s
}

// answer is everything a client can compare of a response (httptest sets no
// Date).
func answer(rec *httptest.ResponseRecorder) string {
	return fmt.Sprintf("%d\n%v\n%s", rec.Code, rec.Header(), rec.Body.String())
}

// TestPagesAccessMatrix asks every Pages route of the real router as each
// user of the visibility fixture about each of its projects, live and
// archived. Whoever sees the project gets the route's own answer. Everybody
// else gets a 404 that is identical byte for byte, headers included, to the
// one for an id that does not exist, whatever the body, also for a page they
// created themselves; and nothing changes.
func TestPagesAccessMatrix(t *testing.T) {
	e := newCollabEnv(t)
	f := testutil.NewVisFixture(t, e.pool)
	matrix := accessMatrix()
	require.Equal(t, slices.Sorted(slices.Values(slices.Concat(slices.Collect(maps.Keys(matrix)), publicRoutes))), pagesRoutes(t, e.h),
		"every Pages route has an entry in accessMatrix or publicRoutes, and every entry is a route")

	isAdmin := map[uuid.UUID]bool{f.AdminMember: true, f.AdminNonMember: true}
	userName := map[uuid.UUID]string{f.Member: "Member", f.NonMember: "NonMember", f.AdminMember: "AdminMember", f.AdminNonMember: "AdminNonMember", f.Removed: "Removed"}
	projectName := map[uuid.UUID]string{f.Public: "Public", f.Private: "Private", f.Flipped: "Flipped"}
	cookies := map[uuid.UUID]*http.Cookie{}
	for _, u := range f.Users() {
		cookies[u] = e.cookieOf(u)
	}

	for _, archived := range []bool{false, true} {
		if archived {
			e.exec(`UPDATE projects SET archived_at = now() WHERE id = ANY($1)`, f.Projects())
		}
		for _, key := range slices.Sorted(maps.Keys(matrix)) {
			r := matrix[key]
			method, pattern, _ := strings.Cut(key, " ")
			call := func(id, body string, c *http.Cookie) *httptest.ResponseRecorder {
				return e.doH(method, strings.Replace(pattern, "{id}", id, 1), body, c, map[string]string{"X-Client-Mutation-Id": "cm-matrix"})
			}
			for _, u := range f.Users() {
				c := cookies[u]
				unknown := make([]string, len(r.bodies))
				for i, body := range r.bodies {
					rec := call(uuid.Must(uuid.NewV7()).String(), body, c)
					unknown[i] = answer(rec)
					if i == 0 {
						require.Equal(t, 404, rec.Code, "%s unknown id: %s", key, rec.Body.String())
						require.Equal(t, r.notFound, errOf(t, rec), key)
						assert.Equal(t, unknown[0], answer(call("bukan-uuid", body, c)), "%s malformed id", key)
					}
				}
				for _, p := range f.Projects() {
					at := fmt.Sprintf("%s as %s on %s (archived=%v)", key, userName[u], projectName[p], archived)
					if f.Expect(u, p) {
						tgt := e.matrixTarget(p, f.AdminMember)
						if r.gone != nil {
							assert.Equal(t, unknown[0], answer(call(r.gone(tgt).String(), r.bodies[0], c)), "%s: a page in the trash", at)
						}
						rec := call(r.id(tgt).String(), r.bodies[0], c)
						want := r.want
						if archived {
							want = r.wantArchived
						}
						assert.Equal(t, want(isAdmin[u]), rec.Code, "%s: %s", at, rec.Body.String())
						switch rec.Code {
						case 403:
							assert.Equal(t, "forbidden", errOf(t, rec).Code, at)
						case 409:
							assert.Equal(t, "project_archived", errOf(t, rec).Code, at)
						}
						continue
					}
					tgt := e.matrixTarget(p, u) // their own page: it makes no difference
					before := e.pagesState(p)
					for i, body := range r.bodies {
						assert.Equal(t, unknown[i], answer(call(r.id(tgt).String(), body, c)), "%s body %.40q", at, body)
						if r.gone != nil {
							assert.Equal(t, unknown[i], answer(call(r.gone(tgt).String(), body, c)), "%s: in the trash, body %.40q", at, body)
						}
					}
					assert.Equal(t, before, e.pagesState(p), "%s changed something", at)
				}
			}
			rec := call(r.id(e.matrixTarget(f.Public, f.AdminMember)).String(), r.bodies[0], nil)
			assert.Equal(t, 401, rec.Code, "%s without a session", key)
		}
	}
}

// TestPagesPositionIsNoOracle: the ids a create or a move names (parent_id,
// after_id, before_id) are answered alike for a page hidden from the user and
// for one that does not exist.
func TestPagesPositionIsNoOracle(t *testing.T) {
	e := newCollabEnv(t)
	f := testutil.NewVisFixture(t, e.pool)
	c := e.cookieOf(f.NonMember)
	own := e.matrixTarget(f.Public, f.NonMember)
	hidden := e.matrixTarget(f.Private, f.NonMember)
	for _, field := range []string{"parent_id", "after_id", "before_id"} {
		body := func(id uuid.UUID) string { return `{"` + field + `":"` + id.String() + `"}` }
		for _, req := range [][2]string{{"POST", "/api/projects/" + f.Public.String() + "/pages"}, {"PATCH", "/api/pages/" + own.live.String()}} {
			unknown := e.do(req[0], req[1], body(uuid.Must(uuid.NewV7())), c)
			require.Equal(t, 422, unknown.Code, "%s %s: %s", req[0], field, unknown.Body.String())
			assert.Equal(t, answer(unknown), answer(e.do(req[0], req[1], body(hidden.live), c)), "%s %s", req[0], field)
		}
	}
}

// TestInternalAccessMatrix: every user opens a page in every project they can
// see (a token, so a grant), then Removed leaves Private and Flipped turns
// private. Each user has a page of their own per project, so nobody else's
// grant opens it. With the change made through the API (which may delete
// grants) and with the rows changed behind its back (all grants still there),
// check answers none, and load and store 403 no_grant, for whoever lost the
// project or never had it.
func TestInternalAccessMatrix(t *testing.T) {
	changes := map[string]func(t *testing.T, e *env, f testutil.VisFixture){
		"through the api": func(t *testing.T, e *env, f testutil.VisFixture) {
			admin := e.cookieOf(f.AdminMember)
			rec := e.do("DELETE", "/api/projects/"+f.Private.String()+"/members/"+f.Removed.String(), "", admin)
			require.Equal(t, 204, rec.Code, rec.Body.String())
			rec = e.do("PATCH", "/api/projects/"+f.Flipped.String(), `{"is_private":true}`, admin)
			require.Equal(t, 200, rec.Code, rec.Body.String())
		},
		"rows only": func(t *testing.T, e *env, f testutil.VisFixture) {
			e.exec(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, f.Private, f.Removed)
			e.exec(`UPDATE projects SET is_private = true WHERE id = $1`, f.Flipped)
		},
	}
	for name, change := range changes {
		t.Run(name, func(t *testing.T) {
			e := newCollabEnv(t)
			require.Equal(t, []string{"POST /internal/collab/check", "POST /internal/collab/load", "POST /internal/collab/store"},
				pagesRoutes(t, e.internal()), "every internal route is asked below")
			f := testutil.NewVisFixture(t, e.pool)
			// Back to before the fixture's own changes.
			e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, f.Private, f.Removed)
			e.exec(`UPDATE projects SET is_private = false WHERE id = $1`, f.Flipped)

			type cell struct {
				user, project, session uuid.UUID
				page                   uuid.UUID
				granted                bool
			}
			var cells []cell
			for _, u := range f.Users() {
				ck := e.cookieOf(u)
				for _, p := range f.Projects() {
					c := cell{user: u, project: p, session: e.sessionOf(ck), page: e.matrixTarget(p, u).live}
					rec, tok := e.collabToken(c.page, ck)
					c.granted = f.Expect(u, p) || p == f.Flipped || (p == f.Private && u == f.Removed)
					if c.granted {
						require.Equal(t, 200, rec.Code, rec.Body.String())
						require.Equal(t, pages.ModeWrite, tok.Mode)
						require.Equal(t, 200, e.load(c.page).Code)
					} else {
						require.Equal(t, 404, rec.Code, rec.Body.String())
					}
					cells = append(cells, c)
				}
			}
			change(t, e, f)

			store := func(c cell, state string) *httptest.ResponseRecorder {
				return e.callInternal("/internal/collab/store", j(pages.StoreRequest{PageID: c.page, BaseRev: 1,
					StateB64: base64.StdEncoding.EncodeToString([]byte(state)), Content: json.RawMessage(pdoc(para("tulisan baru"))),
					EditorIDs: []uuid.UUID{c.user}, LastEditorID: &c.user}))
			}
			noGrant := func(rec *httptest.ResponseRecorder, at string) {
				t.Helper()
				assert.Equal(t, 403, rec.Code, "%s: %s", at, rec.Body.String())
				assert.JSONEq(t, `{"error":{"code":"no_grant","message":"Halaman tidak punya hibah collab yang hidup."}}`, rec.Body.String(), at)
			}
			at := func(c cell) string { return fmt.Sprintf("user %s project %s granted=%v", c.user, c.project, c.granted) }
			// Before collab asks: load and store decide on their own.
			for _, c := range cells {
				if f.Expect(c.user, c.project) {
					assert.Equal(t, 200, e.load(c.page).Code, at(c))
					continue
				}
				before := e.pagesState(c.project)
				noGrant(e.load(c.page), "load "+at(c))
				noGrant(store(c, "diam-diam"), "store "+at(c))
				assert.Equal(t, before, e.pagesState(c.project), "store "+at(c))
			}

			var ask []checkPage
			for _, c := range cells {
				ask = append(ask, checkPage{PageID: c.page.String(), Users: []checkUser{{UserID: c.user.String(), SessionID: c.session.String()}}})
			}
			res := e.check(ask...)
			require.Len(t, res, len(cells))
			for i, c := range cells {
				want, grants := "none", 0
				if f.Expect(c.user, c.project) {
					want, grants = pages.ModeWrite, 1
				}
				require.Equal(t, c.page.String(), res[i].PageID)
				assert.Equal(t, want, res[i].Users[0].Mode, at(c))
				var n int
				require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT count(*) FROM collab_grants WHERE page_id = $1`, c.page).Scan(&n))
				assert.Equal(t, grants, n, "grants left: %s", at(c))
			}

			for _, c := range cells {
				if f.Expect(c.user, c.project) {
					assert.Equal(t, 200, e.load(c.page).Code, at(c))
					rec := store(c, "sah")
					assert.Equal(t, 200, rec.Code, "store %s: %s", at(c), rec.Body.String())
					continue
				}
				noGrant(e.load(c.page), "load "+at(c))
				noGrant(store(c, "diam-diam"), "store "+at(c))
			}
			// Coming back needs a new token: check never creates a grant.
			e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, f.Private, f.Removed)
			for _, c := range cells {
				if c.user == f.Removed && c.project == f.Private {
					got := e.check(checkPage{PageID: c.page.String(), Users: []checkUser{{UserID: c.user.String(), SessionID: c.session.String()}}})
					assert.Equal(t, "none", got[0].Users[0].Mode)
					noGrant(e.load(c.page), "load after coming back")
				}
			}
			for _, ev := range e.pageEventsOf(f.Private) {
				assert.NotContains(t, string(ev.Payload), "diam-diam")
			}
		})
	}
}

func (e *env) pageEventsOf(project uuid.UUID) []events.Event {
	e.t.Helper()
	evs, err := events.LoadSince(context.Background(), e.pool, project, 0, 100000)
	require.NoError(e.t, err)
	return slices.DeleteFunc(evs, func(ev events.Event) bool { return !strings.HasPrefix(ev.Type, "page.") })
}
