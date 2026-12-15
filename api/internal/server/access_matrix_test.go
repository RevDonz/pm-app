package server_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/projects"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

// secretMarker is in every name, title and text of the private project: it
// must appear in no answer to somebody who cannot see that project.
const secretMarker = "Zebrakata"

// privateProject is the private project of the matrix with one object of
// every kind a route takes by id.
type privateProject struct {
	seeded
	Comment, View, Status, Webhook, Revision, Trashed uuid.UUID
}

// idRoutes says which object of the private project each route with an {id}
// takes, and a body that would be accepted from somebody with access. A route
// with an {id} that is neither here nor in notProjectRoutes fails the test.
func idRoutes(p privateProject) map[string]struct {
	id   uuid.UUID
	body string
} {
	type r = struct {
		id   uuid.UUID
		body string
	}
	text := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x"}]}]}`
	proj, item := p.Project, p.Item
	return map[string]r{
		"GET /api/projects/{id}/snapshot":               {proj, ""},
		"GET /api/projects/{id}/members":                {proj, ""},
		"POST /api/projects/{id}/members":               {proj, `{"user_id":"` + uuid.NewString() + `"}`},
		"DELETE /api/projects/{id}/members/{userId}":    {proj, ""},
		"PATCH /api/projects/{id}":                      {proj, `{"name":"x"}`},
		"POST /api/projects/{id}/archive":               {proj, ""},
		"POST /api/projects/{id}/unarchive":             {proj, ""},
		"POST /api/projects/{id}/archive-closed":        {proj, `{"status_id":"` + p.Status.String() + `"}`},
		"GET /api/projects/{id}/archived":               {proj, ""},
		"POST /api/projects/{id}/items":                 {proj, `{"title":"x"}`},
		"POST /api/projects/{id}/labels":                {proj, `{"name":"y","color":"#000000"}`},
		"POST /api/projects/{id}/statuses":              {proj, `{"name":"y","category":"started","color":"#000000"}`},
		"PUT /api/projects/{id}/statuses/order":         {proj, `{"status_ids":[]}`},
		"GET /api/projects/{id}/statuses/usage":         {proj, ""},
		"POST /api/projects/{id}/cycles":                {proj, `{"name":"y","start_date":"2030-01-01","end_date":"2030-01-02"}`},
		"POST /api/projects/{id}/modules":               {proj, `{"name":"y"}`},
		"GET /api/projects/{id}/intake":                 {proj, ""},
		"GET /api/projects/{id}/views":                  {proj, ""},
		"POST /api/projects/{id}/views":                 {proj, `{"name":"y","scope":"personal","filter":{"v":1},"layout":"board"}`},
		"GET /api/projects/{id}/progress":               {proj, ""},
		"GET /api/projects/{id}/analytics":              {proj, ""},
		"GET /api/projects/{id}/pages":                  {proj, ""},
		"POST /api/projects/{id}/pages":                 {proj, `{"title":"y"}`},
		"GET /api/projects/{id}/pages/trash":            {proj, ""},
		"GET /api/projects/{id}/webhooks":               {proj, ""},
		"POST /api/projects/{id}/webhooks":              {proj, `{"url":"https://example.com/h"}`},
		"POST /api/projects/{id}/import/jira":           {proj, "x"},
		"POST /api/projects/{id}/import/jira/preview":   {proj, "x"},
		"POST /api/projects/{id}/import/linear":         {proj, "x"},
		"POST /api/projects/{id}/import/linear/preview": {proj, "x"},
		"POST /api/projects/{id}/import/trello":         {proj, `{}`},
		"GET /api/items/{id}":                           {item, ""},
		"PATCH /api/items/{id}":                         {item, `{"title":"x"}`},
		"DELETE /api/items/{id}":                        {item, ""},
		"POST /api/items/{id}/move":                     {item, `{"status_id":"` + p.Status.String() + `"}`},
		"POST /api/items/{id}/archive":                  {item, ""},
		"POST /api/items/{id}/unarchive":                {item, ""},
		"POST /api/items/{id}/comments":                 {item, `{"body":` + text + `}`},
		"POST /api/items/{id}/relations":                {item, `{"kind":"relates_to","item_id":"` + p.Sub.String() + `"}`},
		"GET /api/items/{id}/attachments":               {item, ""},
		"POST /api/items/{id}/attachments":              {item, "x"},
		"POST /api/items/{id}/requester/resend":         {item, ""},
		"POST /api/items/{id}/intake/accept":            {item, `{"status_id":"` + p.Status.String() + `"}`},
		"POST /api/items/{id}/intake/decline":           {item, `{}`},
		"POST /api/items/{id}/intake/duplicate":         {item, `{"item_id":"` + p.Other.String() + `"}`},
		"POST /api/items/{id}/intake/reopen":            {item, ""},
		"POST /api/items/{id}/intake/snooze":            {item, `{"until":"` + time.Now().Add(31*time.Hour).UTC().Format(time.DateOnly) + `"}`},
		"GET /api/attachments/{id}":                     {p.Attachment, ""},
		"GET /api/attachments/{id}/thumb":               {p.Attachment, ""},
		"DELETE /api/attachments/{id}":                  {p.Attachment, ""},
		"PATCH /api/comments/{id}":                      {p.Comment, `{"body":` + text + `}`},
		"DELETE /api/comments/{id}":                     {p.Comment, ""},
		"DELETE /api/relations/{id}":                    {p.Relation, ""},
		"PATCH /api/labels/{id}":                        {p.Label, `{"name":"z"}`},
		"DELETE /api/labels/{id}":                       {p.Label, ""},
		"PATCH /api/statuses/{id}":                      {p.Status, `{"name":"z"}`},
		"DELETE /api/statuses/{id}":                     {p.Status, ""},
		"PATCH /api/cycles/{id}":                        {p.Cycle, `{"name":"z"}`},
		"DELETE /api/cycles/{id}":                       {p.Cycle, ""},
		"GET /api/cycles/{id}/burndown":                 {p.Cycle, ""},
		"POST /api/cycles/{id}/carry-over":              {p.Cycle, `{"to_cycle_id":null}`},
		"PATCH /api/modules/{id}":                       {p.Module, `{"name":"z"}`},
		"DELETE /api/modules/{id}":                      {p.Module, ""},
		"PATCH /api/views/{id}":                         {p.View, `{"name":"z"}`},
		"DELETE /api/views/{id}":                        {p.View, ""},
		"GET /api/pages/{id}":                           {p.Page, ""},
		"PATCH /api/pages/{id}":                         {p.Page, `{"title":"z"}`},
		"DELETE /api/pages/{id}":                        {p.Page, ""},
		"POST /api/pages/{id}/restore":                  {p.Trashed, ""},
		"GET /api/pages/{id}/revisions":                 {p.Page, ""},
		"GET /api/page-revisions/{id}":                  {p.Revision, ""},
		"POST /api/pages/{id}/collab-token":             {p.Page, ""},
		"GET /api/items/{id}/share":                     {item, ""},
		"POST /api/items/{id}/share":                    {item, ""},
		"DELETE /api/items/{id}/share":                  {item, ""},
		"GET /api/pages/{id}/share":                     {p.Page, ""},
		"POST /api/pages/{id}/share":                    {p.Page, ""},
		"DELETE /api/pages/{id}/share":                  {p.Page, ""},
		"PATCH /api/webhooks/{id}":                      {p.Webhook, `{"description":"x"}`},
		"DELETE /api/webhooks/{id}":                     {p.Webhook, ""},
		"GET /api/webhooks/{id}/deliveries":             {p.Webhook, ""},
		"POST /api/webhooks/{id}/ping":                  {p.Webhook, ""},
		"POST /api/webhooks/{id}/resume":                {p.Webhook, `{"from":"now"}`},
		"POST /api/webhooks/{id}/rotate-secret":         {p.Webhook, ""},
	}
}

// Routes whose {id} is no object of a project.
var notProjectRoutes = map[string]bool{
	"PATCH /api/users/{id}": true, "DELETE /api/users/{id}": true,
	"DELETE /api/me/tokens/{id}": true, "DELETE /api/admin/tokens/{id}": true,
	"PATCH /api/stakeholders/{id}": true, "DELETE /api/stakeholders/{id}": true,
}

func (c *contract) privateProject() privateProject {
	c.t.Helper()
	p := privateProject{seeded: c.out}
	one := func(q string, args ...any) uuid.UUID {
		c.t.Helper()
		var id uuid.UUID
		require.NoError(c.t, c.Pool.QueryRow(c.t.Context(), q, args...).Scan(&id), q)
		return id
	}
	c.Exec(`UPDATE projects SET name = $2 WHERE id = $1`, p.Project, secretMarker+" proyek")
	p.Comment = one(`SELECT id FROM comments WHERE item_id = $1 LIMIT 1`, p.Item)
	p.View = one(`SELECT id FROM saved_views WHERE project_id = $1 LIMIT 1`, p.Project)
	p.Status = one(`SELECT id FROM statuses WHERE project_id = $1 AND category = 'started' LIMIT 1`, p.Project)
	p.Webhook = one(`INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq, description)
		VALUES (gen_random_uuid(), $1, $2, 'https://example.com/RAHASIA', 'whsec_x', 'active', 0, $3) RETURNING id`, p.Project, c.UID, secretMarker)
	p.Revision = one(`INSERT INTO page_revisions (id, page_id, project_id, content_text, created_at)
		VALUES (gen_random_uuid(), $1, $2, $3, now()) RETURNING id`, p.Page, p.Project, secretMarker)
	p.Trashed = idAt(c.t, c.session("POST", "/api/projects/"+p.Project.String()+"/pages", `{"title":"`+secretMarker+` sampah"}`, 201), "page")
	c.session("DELETE", "/api/pages/"+p.Trashed.String(), "", 204)
	return p
}

type caller struct {
	name string
	do   func(method, path, body string) *httptest.ResponseRecorder
}

// callers are the user's session and three kinds of token.
func (c *contract) callers(email string, user uuid.UUID) []caller {
	c.t.Helper()
	cookie := c.Login(email)
	token := func(name string, o testutil.TokenOpts) caller {
		raw := c.token(user, o)
		return caller{name, func(m, p, b string) *httptest.ResponseRecorder { return c.DoToken(m, p, b, raw) }}
	}
	return []caller{
		{"session", func(m, p, b string) *httptest.ResponseRecorder { return c.Do(m, p, b, cookie) }},
		token("all-projects token", testutil.TokenOpts{}),
		token("token of another project", testutil.TokenOpts{ProjectIDs: []uuid.UUID{c.in.Project}}),
		token("read token", testutil.TokenOpts{Scope: "read"}),
	}
}

// digest changes when anything of the private project changes.
func (c *contract) digest(project uuid.UUID) string {
	c.t.Helper()
	var s string
	require.NoError(c.t, c.Pool.QueryRow(c.t.Context(), `SELECT md5(concat_ws('/',
		(SELECT row_to_json(p)::text FROM projects p WHERE id = $1),
		(SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.id) FROM work_items t WHERE project_id = $1),
		(SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.id) FROM pages t WHERE project_id = $1),
		(SELECT string_agg(row_to_json(t)::text, '' ORDER BY t.id) FROM webhooks t WHERE project_id = $1),
		(SELECT max(seq) FROM project_events WHERE project_id = $1),
		(SELECT count(*) FROM project_members WHERE project_id = $1),
		(SELECT count(*) FROM collab_grants WHERE project_id = $1)))`, project).Scan(&s))
	return s
}

// comparable is an answer without what differs between any two requests.
func comparable(rec *httptest.ResponseRecorder) (int, http.Header, string) {
	h := rec.Header().Clone()
	h.Del("Date")
	h.Del("X-Request-Id")
	return rec.Code, h, rec.Body.String()
}

// Somebody who cannot see a private project learns nothing about it on any
// route that takes one of its ids, and an object of it answers exactly like
// one that does not exist.
func TestAccessMatrix(t *testing.T) {
	c := newContract(t)
	priv := c.privateProject()
	routes := idRoutes(priv)

	for _, rt := range walk(t, c.H) {
		key := rt.method + " " + rt.pattern
		if strings.Contains(rt.pattern, "{id}") && !notProjectRoutes[key] && !strings.HasPrefix(rt.pattern, "/api/share/") {
			_, ok := routes[key]
			assert.True(t, ok, "classify %s: which project object does its {id} name?", key)
		}
	}

	// Who cannot see it. An admin has no bypass for a private project.
	outsider := c.User("o@x.test", "Orang Luar", "member")
	foreignAdmin := c.User("f@x.test", "Admin Lain", "admin")
	removed := c.User("r@x.test", "Bekas Anggota", "member")
	members := "/api/projects/" + priv.Project.String() + "/members"
	c.session("POST", members, `{"user_id":"`+removed.String()+`"}`, 204)
	removedCallers := c.callers("r@x.test", removed)
	c.session("DELETE", members+"/"+removed.String(), "", 204)

	allowed := map[string]bool{
		"project_not_found": true, "item_not_found": true, "attachment_not_found": true, "comment_not_found": true,
		"relation_not_found": true, "label_not_found": true, "status_not_found": true, "cycle_not_found": true,
		"module_not_found": true, "view_not_found": true, "page_not_found": true, "webhook_not_found": true,
		"forbidden": true, "token_not_allowed": true, "token_read_only": true,
	}
	before := c.digest(priv.Project)
	for who, callers := range map[string][]caller{
		"non-member":     c.callers("o@x.test", outsider),
		"admin outsider": c.callers("f@x.test", foreignAdmin),
		"removed member": removedCallers,
	} {
		for _, call := range callers {
			for key, r := range routes {
				method, pattern, _ := strings.Cut(key, " ")
				path := func(id uuid.UUID) string {
					pattern := pattern
					if key == "GET /api/projects/{id}/intake" {
						pattern += "?state=declined"
					}
					return strings.ReplaceAll(strings.ReplaceAll(pattern, "{id}", id.String()), "{userId}", c.UID.String())
				}
				rec := call.do(method, path(r.id), r.body)
				at := who + ", " + call.name + ": " + key
				status, header, body := comparable(rec)
				if !assert.Contains(t, []int{403, 404}, status, "%s: %s", at, body) {
					continue
				}
				got := code(t, rec)
				assert.True(t, allowed[got], "%s: code %q", at, got)
				assert.NotContains(t, body, secretMarker, at)
				assert.NotContains(t, body, "RAHASIA", at)
				status2, header2, body2 := comparable(call.do(method, path(uuid.Must(uuid.NewV7())), r.body))
				assert.Equal(t, status2, status, "%s: hidden and missing differ", at)
				assert.Equal(t, body2, body, "%s: hidden and missing differ", at)
				assert.Equal(t, header2, header, "%s: hidden and missing differ", at)
			}
			// Lists and searches answer, without anything of it.
			for _, path := range []string{"/api/projects", "/api/projects?archived=1", "/api/search?q=" + secretMarker,
				"/api/search?q=" + secretMarker + "&project_id=" + priv.Project.String(), "/api/analytics/overview"} {
				rec := call.do("GET", path, "")
				require.Equal(t, http.StatusOK, rec.Code, "%s, %s: %s: %s", who, call.name, path, rec.Body.String())
				assert.NotContains(t, rec.Body.String(), priv.Project.String(), "%s, %s: %s", who, call.name, path)
				assert.NotContains(t, rec.Body.String(), priv.Item.String(), "%s, %s: %s", who, call.name, path)
				assert.NotContains(t, rec.Body.String(), priv.Page.String(), "%s, %s: %s", who, call.name, path)
			}
			rec := call.do("GET", "/api/items/lookup?key=PRV-1", "")
			assert.Equal(t, http.StatusNotFound, rec.Code, "%s, %s: lookup", who, call.name)
		}
	}
	assert.Equal(t, before, c.digest(priv.Project), "nothing changed")

	// A member sees it; a token limited to another project does not, not
	// even the owner's: 403 on the token routes, closed elsewhere.
	member := c.User("m@x.test", "Anggota", "member")
	c.session("POST", members, `{"user_id":"`+member.String()+`"}`, 204)
	before = c.digest(priv.Project)
	for who, callers := range map[string][]caller{"member": c.callers("m@x.test", member), "admin member": c.callers("a@x.test", c.UID)} {
		session, bound := callers[0], callers[2]
		rec := session.do("GET", "/api/projects/"+priv.Project.String()+"/snapshot", "")
		require.Equal(t, http.StatusOK, rec.Code, "%s sees it: %s", who, rec.Body.String())
		for key, r := range routes {
			method, pattern, _ := strings.Cut(key, " ")
			path := strings.ReplaceAll(strings.ReplaceAll(pattern, "{id}", r.id.String()), "{userId}", c.UID.String())
			rec := bound.do(method, path, r.body)
			want := "token_not_allowed"
			if inTable(route{method, pattern}) {
				want = "token_project_forbidden"
			}
			assert.Equal(t, http.StatusForbidden, rec.Code, "%s bound token: %s: %s", who, key, rec.Body.String())
			assert.Equal(t, want, code(t, rec), "%s bound token: %s", who, key)
			assert.NotContains(t, rec.Body.String(), secretMarker, key)
		}
	}
	assert.Equal(t, before, c.digest(priv.Project), "nothing changed")

	// The system project is no project for any token, on any route.
	raw := c.token(c.UID, testutil.TokenOpts{})
	for _, r := range server.TokenRoutes {
		if strings.HasPrefix(r.Pattern, "/api/projects/{id}/") && r.Pattern != "/api/projects/{id}/pages" {
			path := strings.ReplaceAll(r.Pattern, "{id}", projects.SystemID.String())
			rec := c.DoToken(r.Method, path, `{"title":"x"}`, raw)
			assert.Equal(t, "system_project", code(t, rec), "%s %s", r.Method, path)
		}
	}
}

// The collab server's own endpoints give nothing for a page without a live
// grant.
func TestAccessMatrixCollabInternal(t *testing.T) {
	c := newContract(t)
	priv := c.privateProject()
	outsider := c.User("o@x.test", "Orang Luar", "member")
	h := server.NewInternal(server.InternalDeps{Pool: c.Pool, Secret: internalSecret, Now: time.Now})
	post := func(path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+string(internalSecret))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	rec := post("/internal/collab/check", `{"checks":[{"page_id":"`+priv.Page.String()+`","users":[{"user_id":"`+
		outsider.String()+`","session_id":"`+uuid.NewString()+`"}]}]}`)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var out struct {
		Results []struct {
			Users []struct{ Mode string } `json:"users"`
		} `json:"results"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	require.Len(t, out.Results, 1)
	assert.Equal(t, "none", out.Results[0].Users[0].Mode)

	rec = post("/internal/collab/load", `{"page_id":"`+priv.Page.String()+`"}`)
	assert.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())
	assert.NotContains(t, rec.Body.String(), secretMarker)

	// An API token is not the collab secret.
	req := httptest.NewRequest(http.MethodPost, "/internal/collab/load", strings.NewReader(`{"page_id":"`+priv.Page.String()+`"}`))
	req.Header.Set("Authorization", "Bearer "+c.token(c.UID, testutil.TokenOpts{}))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	assert.Equal(t, http.StatusUnauthorized, w.Code)
}
