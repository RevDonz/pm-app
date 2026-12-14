package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/getkin/kin-openapi/openapi3filter"
	"github.com/getkin/kin-openapi/routers"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/pages"
	"pmapp/internal/projects"
	"pmapp/internal/server"
	"pmapp/internal/storage"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
	"pmapp/internal/token"
)

// Codes of x-pm-errors this suite does not provoke, and why.
var untriggerable = map[string]string{
	"internal":           "needs a database or server fault",
	"project_busy":       "needs a 15 s wait for the project lock; covered by the mutation tests",
	"search_timeout":     "needs a statement over its time limit; covered by the search tests",
	"analytics_timeout":  "needs a statement over its time limit; covered by the analytics tests",
	"stale":              "needs a confirmation answered between the read and the write of a move",
	"too_many_relations": "needs 100 relations on one task; covered by the relation tests",
}

// seeded is one project's objects.
type seeded struct {
	Project                                                uuid.UUID
	Item, Other, Cycle, Attachment, Relation, Page, Module uuid.UUID
	Label, Sub                                             uuid.UUID
}

type contract struct {
	*tokenEnv
	t      *testing.T
	doc    *openapi3.T
	in     seeded // in the per-project token's project
	out    seeded // in the owner's private project, outside that token
	write  string // token of all projects
	read   string
	bound  string          // write token limited to in.Project
	seen   map[string]bool // codes observed
	passed map[string]bool // "METHOD pattern" that answered with success
}

func (c *contract) session(method, path, body string, want int, hdr ...string) []byte {
	c.t.Helper()
	rec := c.Do(method, path, body, c.C, hdr...)
	require.Equal(c.t, want, rec.Code, "%s %s: %s", method, path, rec.Body.String())
	return rec.Body.Bytes()
}

// idAt reads the id at body[key].id, or body.id when key is "".
func idAt(t *testing.T, body []byte, key string) uuid.UUID {
	t.Helper()
	var m map[string]any
	require.NoError(t, json.Unmarshal(body, &m), "%s", body)
	if key != "" {
		m, _ = m[key].(map[string]any)
	}
	id, err := uuid.Parse(m["id"].(string))
	require.NoError(t, err, "%s", body)
	return id
}

func (c *contract) seed(p uuid.UUID, today string) seeded {
	c.t.Helper()
	s := seeded{Project: p}
	base := "/api/projects/" + p.String()
	s.Cycle = idAt(c.t, c.session("POST", base+"/cycles", `{"name":"Pekan 1","goal":"rilis","start_date":"`+today+`","end_date":"`+today+`"}`, 201), "")
	s.Module = idAt(c.t, c.session("POST", base+"/modules", `{"name":"Pembayaran"}`, 201), "")
	s.Label = idAt(c.t, c.session("POST", base+"/labels", `{"name":"penting","color":"#ff0000"}`, 201), "")
	item := func(body string) uuid.UUID {
		c.t.Helper()
		return idAt(c.t, c.session("POST", base+"/items", body, 201), "")
	}
	s.Item = item(`{"title":"Zebrakata satu","cycle_id":"` + s.Cycle.String() + `","module_ids":["` + s.Module.String() +
		`"],"label_ids":["` + s.Label.String() + `"],"assignee_ids":["` + c.UID.String() + `"],"due_date":"` + today +
		`","start_date":"` + today + `","estimate_points":3,"type":"bug","requester_name":"Budi"}`)
	s.Other = item(`{"title":"Dua"}`)
	s.Sub = item(`{"title":"Sub","parent_id":"` + s.Item.String() + `"}`)
	c.session("POST", "/api/items/"+s.Item.String()+"/comments", commentBody, 201)
	s.Relation = idAt(c.t, c.session("POST", "/api/items/"+s.Item.String()+"/relations", `{"kind":"relates_to","item_id":"`+s.Other.String()+`"}`, 201), "relation")
	s.Attachment = idAt(c.t, c.session("POST", "/api/items/"+s.Item.String()+"/attachments", "isi berkas", 201,
		"X-File-Name", "catatan.txt", "Content-Type", "application/octet-stream"), "attachment")
	s.Page = idAt(c.t, c.session("POST", base+"/pages", `{"title":"Zebrakata halaman"}`, 201), "page")
	c.session("POST", base+"/views", `{"name":"Bug saja","scope":"shared","filter":{"v":1},"layout":"board"}`, 201)
	return s
}

func newContract(t *testing.T) *contract {
	t.Helper()
	e := newTokenEnv(t)
	store, err := storage.NewDiskStore(t.TempDir())
	require.NoError(t, err)
	e.H = server.New(server.Deps{Pool: e.Pool, BaseURL: apienv.BaseURL, Workflow: e.WF, Store: store,
		Collab:         pages.CollabConfig{Enabled: true, TokenSecret: internalSecret},
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}})
	c := &contract{tokenEnv: e, t: t, doc: loadSpec(t), seen: map[string]bool{}, passed: map[string]bool{}}
	today := time.Now().UTC().Add(7 * time.Hour).Format(time.DateOnly)
	c.in = c.seed(e.P.ID, today)
	c.out = c.seed(e.Private.ID, today)
	c.write = e.token(e.UID, testutil.TokenOpts{})
	c.read = e.token(e.UID, testutil.TokenOpts{Scope: "read"})
	c.bound = e.token(e.UID, testutil.TokenOpts{ProjectIDs: []uuid.UUID{e.P.ID}})
	return c
}

// call is one request with a token. want 0 means "success": the request is
// validated too. Every answer is validated against the document.
type call struct {
	route string // "GET /api/items/{id}"
	id    uuid.UUID
	query string
	body  string
	token string // "" = the all-projects write token
	code  string // the expected error code; "" = success
	hdr   []string
}

func (c *contract) do(k call) []byte {
	c.t.Helper()
	method, pattern, ok := strings.Cut(k.route, " ")
	require.True(c.t, ok)
	item := c.doc.Paths.Value(pattern)
	require.NotNil(c.t, item, "undocumented path %s", pattern)
	op := item.GetOperation(method)
	require.NotNil(c.t, op, "undocumented operation %s", k.route)
	path := strings.ReplaceAll(pattern, "{id}", k.id.String())
	if k.query != "" {
		path += "?" + k.query
	}
	raw := k.token
	if raw == "" {
		raw = c.write
	}
	rec := c.DoToken(method, path, k.body, raw, k.hdr...)

	req := httptest.NewRequest(method, path, strings.NewReader(k.body))
	if k.body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	input := &openapi3filter.RequestValidationInput{
		Request: req, PathParams: map[string]string{"id": k.id.String()},
		Route:   &routers.Route{Spec: c.doc, Path: pattern, PathItem: item, Method: method, Operation: op},
		Options: &openapi3filter.Options{AuthenticationFunc: openapi3filter.NoopAuthenticationFunc, IncludeResponseStatus: true},
	}
	at := k.route + " " + k.code
	if k.code == "" {
		require.Less(c.t, rec.Code, 300, "%s: %s", at, rec.Body.String())
		require.NoError(c.t, openapi3filter.ValidateRequest(context.Background(), input), at)
		c.passed[k.route] = true
	} else {
		require.GreaterOrEqual(c.t, rec.Code, 400, "%s: %s", at, rec.Body.String())
		got := apienv.ErrOf(c.t, rec).Code
		require.Equal(c.t, k.code, got, "%s: %d %s", at, rec.Code, rec.Body.String())
		c.seen[got] = true
		documented, _ := op.Extensions["x-pm-errors"].([]any)
		assert.True(c.t, slices.Contains(documented, any(got)), "%s: code %s is not in x-pm-errors", k.route, got)
	}
	body := rec.Body.Bytes()
	require.NoError(c.t, openapi3filter.ValidateResponse(context.Background(), &openapi3filter.ResponseValidationInput{
		RequestValidationInput: input, Status: rec.Code, Header: rec.Header(),
		Body: io.NopCloser(bytes.NewReader(body)), Options: input.Options,
	}), "%s: %d %s", at, rec.Code, body)
	if ref := op.Responses.Status(rec.Code); ref != nil && rec.Header().Get("Content-Type") == "application/json" {
		if mt := ref.Value.Content.Get("application/json"); mt != nil {
			var v any
			require.NoError(c.t, json.Unmarshal(body, &v))
			assert.Empty(c.t, undocumented(mt.Schema, v, "$"), "%s: fields the document does not name", at)
		}
	}
	return body
}

// undocumented lists the keys of v that the schema does not name. A schema
// without properties (a free document) allows any.
func undocumented(ref *openapi3.SchemaRef, v any, at string) []string {
	if ref == nil || ref.Value == nil {
		return nil
	}
	s := ref.Value
	if len(s.AnyOf) > 0 { // the variant that names the most keys
		var best []string
		for i, one := range s.AnyOf {
			if got := undocumented(one, v, at); i == 0 || len(got) < len(best) {
				best = got
			}
		}
		return best
	}
	props := openapi3.Schemas{}
	for name, p := range s.Properties {
		props[name] = p
	}
	for _, all := range s.AllOf {
		for name, p := range all.Value.Properties {
			props[name] = p
		}
	}
	var out []string
	switch v := v.(type) {
	case map[string]any:
		if len(props) == 0 {
			return nil
		}
		for k, child := range v {
			p, ok := props[k]
			if !ok {
				out = append(out, at+"."+k)
				continue
			}
			out = append(out, undocumented(p, child, at+"."+k)...)
		}
	case []any:
		items := s.Items
		for _, all := range s.AllOf {
			if items == nil {
				items = all.Value.Items
			}
		}
		for _, child := range v {
			out = append(out, undocumented(items, child, at+"[]")...)
		}
	}
	sort.Strings(out)
	return slices.Compact(out)
}

// Every route of the token table, called with a token: success and the
// errors it documents, request and response checked against openapi.yaml.
func TestEveryTokenRouteMatchesSpec(t *testing.T) {
	c := newContract(t)
	in, out := c.in, c.out
	missing := uuid.Must(uuid.NewV7())
	today := time.Now().UTC().Add(7 * time.Hour).Format(time.DateOnly)

	// Success, then an unknown id and an object outside the token.
	type read struct {
		route             string
		in, out           uuid.UUID
		query, notFoundAs string
	}
	for _, r := range []read{
		{route: "GET /api/projects/{id}/snapshot", in: in.Project, out: out.Project, notFoundAs: "project_not_found"},
		{route: "GET /api/projects/{id}/members", in: in.Project, out: out.Project, notFoundAs: "project_not_found"},
		{route: "GET /api/projects/{id}/progress", in: in.Project, out: out.Project, notFoundAs: "project_not_found"},
		{route: "GET /api/projects/{id}/archived", in: in.Project, out: out.Project, notFoundAs: "project_not_found"},
		{route: "GET /api/projects/{id}/pages", in: in.Project, out: out.Project, notFoundAs: "project_not_found"},
		{route: "GET /api/projects/{id}/analytics", in: in.Project, out: out.Project, notFoundAs: "project_not_found"},
		{route: "GET /api/items/{id}", in: in.Item, out: out.Item, notFoundAs: "item_not_found"},
		{route: "GET /api/items/{id}/attachments", in: in.Item, out: out.Item, notFoundAs: "item_not_found"},
		{route: "GET /api/attachments/{id}", in: in.Attachment, out: out.Attachment, notFoundAs: "attachment_not_found"},
		{route: "GET /api/cycles/{id}/burndown", in: in.Cycle, out: out.Cycle, notFoundAs: "cycle_not_found"},
		{route: "GET /api/pages/{id}", in: in.Page, out: out.Page, notFoundAs: "page_not_found"},
	} {
		c.do(call{route: r.route, id: r.in, token: c.read})
		c.do(call{route: r.route, id: r.in, token: c.bound})
		c.do(call{route: r.route, id: missing, code: r.notFoundAs})
		c.do(call{route: r.route, id: r.out, token: c.bound, code: "token_project_forbidden"})
	}
	for _, route := range []string{"GET /api/projects/{id}/snapshot", "GET /api/projects/{id}/members",
		"GET /api/projects/{id}/progress", "GET /api/projects/{id}/archived", "GET /api/projects/{id}/analytics"} {
		c.do(call{route: route, id: projects.SystemID, code: "system_project"})
	}
	c.do(call{route: "GET /api/projects", token: c.read})
	c.do(call{route: "GET /api/projects", query: "archived=1"})
	c.do(call{route: "GET /api/projects", query: "archived=2", code: "invalid_archived_param"})
	c.do(call{route: "GET /api/openapi.json", token: c.read})
	c.do(call{route: "GET /api/items/lookup", query: "key=TOK-1", token: c.read})
	c.do(call{route: "GET /api/items/lookup", query: "key=TOK-999", code: "item_not_found"})
	c.do(call{route: "GET /api/items/lookup", query: "key=PRV-1", token: c.bound, code: "item_not_found"})
	c.do(call{route: "GET /api/search", query: "q=zebrakata", token: c.read})
	c.do(call{route: "GET /api/search", query: "q=lewat&limit=5&scope=active&project_id=" + in.Project.String()})
	c.do(call{route: "GET /api/search", code: "invalid_query"})
	c.do(call{route: "GET /api/search", query: "q=a&project_id=x", code: "invalid_project_id"})
	c.do(call{route: "GET /api/search", query: "q=a&scope=x", code: "invalid_scope"})
	c.do(call{route: "GET /api/search", query: "q=a&limit=0", code: "invalid_limit"})
	c.do(call{route: "GET /api/cycles/{id}/burndown", id: in.Cycle, query: "metric=count"})
	c.do(call{route: "GET /api/cycles/{id}/burndown", id: in.Cycle, query: "metric=x", code: "invalid_metric"})
	c.do(call{route: "GET /api/projects/{id}/archived", id: in.Project, query: "cursor=x", code: "invalid_cursor"})
	c.do(call{route: "GET /api/projects/{id}/archived", id: in.Project, query: "q=%00", code: "invalid_query"})
	analytics := "GET /api/projects/{id}/analytics"
	c.do(call{route: analytics, id: in.Project, query: "from=" + today + "&to=" + today + "&bucket=week"})
	c.do(call{route: analytics, id: in.Project, query: "bucket=x", code: "invalid_range"})
	c.do(call{route: analytics, id: in.Project, query: "filter=x", code: "invalid_filter"})
	c.do(call{route: analytics, id: in.Project, query: "sv=" + missing.String(), code: "view_not_found"})
	c.do(call{route: "GET /api/analytics/overview", token: c.read})
	c.do(call{route: "GET /api/analytics/overview", token: c.bound})
	c.do(call{route: "GET /api/analytics/overview", query: "bucket=x", code: "invalid_range"})

	// Writes: success.
	create, patch := "POST /api/projects/{id}/items", "PATCH /api/items/{id}"
	move, comment, relate := "POST /api/items/{id}/move", "POST /api/items/{id}/comments", "POST /api/items/{id}/relations"
	unrelate := "DELETE /api/relations/{id}"
	mid := []string{"X-Client-Mutation-Id", "kontrak-1"}
	made := idAt(t, c.do(call{route: create, id: in.Project, body: `{"title":"Dari skrip","priority":"high"}`, hdr: mid}), "")
	c.do(call{route: create, id: in.Project, body: `{"title":"Dari skrip"}`, hdr: mid, token: c.bound}) // the replay: 200
	c.do(call{route: patch, id: made, body: `{"title":"Diubah","assignee_ids":["` + c.UID.String() + `"]}`, token: c.bound})
	c.do(call{route: patch, id: made, body: `{"description":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"isi"}]}]},"expected_description_rev":0}`})
	c.do(call{route: move, id: made, body: `{"status_id":"` + c.Status("started").String() + `"}`})
	c.do(call{route: comment, id: made, body: commentBody})
	rel := idAt(t, c.do(call{route: relate, id: made, body: `{"kind":"blocks","item_id":"` + in.Other.String() + `"}`}), "relation")

	// Writes: the errors every one of them shares.
	for _, w := range []struct {
		route   string
		in, out uuid.UUID
		body    string
		missing string
	}{
		{create, in.Project, out.Project, `{"title":"x"}`, "project_not_found"},
		{patch, made, out.Item, `{"title":"x"}`, "item_not_found"},
		{move, made, out.Item, `{"status_id":"` + missing.String() + `"}`, "item_not_found"},
		{comment, made, out.Item, commentBody, "item_not_found"},
		{relate, made, out.Item, `{"kind":"blocks","item_id":"` + in.Sub.String() + `"}`, "item_not_found"},
		{unrelate, rel, out.Relation, "", "relation_not_found"},
	} {
		c.do(call{route: w.route, id: w.in, body: w.body, token: c.read, code: "token_read_only"})
		c.do(call{route: w.route, id: missing, body: w.body, code: w.missing})
		c.do(call{route: w.route, id: w.out, body: w.body, token: c.bound, code: "token_project_forbidden"})
		c.do(call{route: w.route, id: w.in, body: w.body, hdr: []string{"X-Client-Mutation-Id", "ada spasi"}, code: "invalid_mutation_id"})
		if w.body != "" {
			c.do(call{route: w.route, id: w.in, body: `{"tidak_dikenal":1}`, code: "invalid_json"})
			c.do(call{route: w.route, id: w.in, body: `{"x":"` + strings.Repeat("a", 1<<20) + `"}`, code: "payload_too_large"})
		}
	}

	// Writes: each field's own refusal.
	for code, body := range map[string]string{
		"invalid_title":          `{"title":""}`,
		"invalid_type":           `{"title":"x","type":"epik"}`,
		"invalid_priority":       `{"title":"x","priority":"genting"}`,
		"invalid_due_date":       `{"title":"x","due_date":"besok"}`,
		"invalid_start_date":     `{"title":"x","start_date":"besok"}`,
		"invalid_dates":          `{"title":"x","start_date":"2026-02-02","due_date":"2026-02-01"}`,
		"invalid_estimate":       `{"title":"x","estimate_points":101}`,
		"invalid_sort_key":       `{"title":"x","sort_key":"!"}`,
		"invalid_assignee":       `{"title":"x","assignee_ids":["` + missing.String() + `"]}`,
		"invalid_label":          `{"title":"x","label_ids":["` + missing.String() + `"]}`,
		"invalid_module":         `{"title":"x","module_ids":["` + missing.String() + `"]}`,
		"invalid_parent":         `{"title":"x","parent_id":"` + missing.String() + `"}`,
		"invalid_cycle":          `{"title":"x","cycle_id":"` + missing.String() + `"}`,
		"invalid_status":         `{"title":"x","status_id":"` + missing.String() + `"}`,
		"invalid_initial_status": `{"title":"x","status_id":"` + c.Status("done").String() + `"}`,
		"item_in_intake":         `{"title":"x","intake":true,"cycle_id":"` + in.Cycle.String() + `"}`,
		"token_not_allowed":      `{"title":"x","requester_email":"p@x.test"}`,
	} {
		c.do(call{route: create, id: in.Project, body: body, code: code})
	}
	c.do(call{route: create, id: projects.SystemID, body: `{"title":"x"}`, code: "system_project"})

	c.do(call{route: patch, id: made, body: `{"status_id":"` + missing.String() + `"}`, code: "use_move"})
	c.do(call{route: patch, id: made, body: `{"description":null}`, code: "reload_required"})
	c.do(call{route: patch, id: made, body: `{"description":null,"expected_description_rev":0}`, code: "version_conflict"})
	c.do(call{route: patch, id: made, body: `{"description":{"type":"x"},"expected_description_rev":1}`, code: "invalid_description"})
	c.do(call{route: patch, id: made, body: `{"bug":{"severity":"parah"}}`, code: "invalid_bug_field"})
	c.do(call{route: patch, id: made, body: `{"requester_name":"Budi"}`, code: "token_not_allowed"})

	// The requester flow: what a token may not finish.
	asked := idAt(t, c.session("POST", "/api/projects/"+in.Project.String()+"/items", `{"title":"Diminta","requester_email":"p@x.test"}`, 201), "")
	c.do(call{route: move, id: asked, body: `{"status_id":"` + c.Status("done").String() + `"}`, code: "token_not_allowed"})
	c.do(call{route: comment, id: asked, body: `{"body":` + bodyOf(commentBody) + `,"to_requester":true}`, code: "token_not_allowed"})
	c.session("POST", "/api/items/"+asked.String()+"/move", `{"status_id":"`+c.Status("done").String()+`"}`, 200)
	c.do(call{route: move, id: asked, body: `{"status_id":"` + c.Status("done").String() + `"}`, code: "confirmation_pending"})
	c.do(call{route: move, id: asked, body: `{"status_id":"` + c.Status("done").String() + `","close_without_confirmation_reason":" "}`, code: "reason_required"})
	c.do(call{route: move, id: asked, body: `{"status_id":"` + c.Status("done").String() + `","close_without_confirmation_reason":"` + strings.Repeat("a", 1001) + `"}`, code: "invalid_reason"})
	c.do(call{route: move, id: made, body: `{"status_id":"` + c.Status("awaiting_confirmation").String() + `"}`, code: "requester_required"})
	c.do(call{route: move, id: made, body: `{"status_id":"` + c.Status("done").String() + `","completion_note":"` + strings.Repeat("a", 2001) + `"}`, code: "invalid_completion_note"})

	c.do(call{route: comment, id: made, body: `{"body":{"type":"doc","content":[{"type":"paragraph"}]}}`, code: "empty_comment"})
	c.do(call{route: comment, id: made, body: `{"body":{"type":"x"}}`, code: "invalid_body"})
	mentions := make([]string, 51)
	for i := range mentions {
		mentions[i] = `{"type":"mention","attrs":{"id":"` + uuid.NewString() + `","label":"a"}}`
	}
	c.do(call{route: comment, id: made, body: `{"body":{"type":"doc","content":[{"type":"paragraph","content":[` + strings.Join(mentions, ",") + `]}]}}`, code: "too_many_mentions"})

	c.do(call{route: relate, id: made, body: `{"kind":"x","item_id":"` + in.Other.String() + `"}`, code: "invalid_kind"})
	c.do(call{route: relate, id: made, body: `{"kind":"blocks","item_id":"` + made.String() + `"}`, code: "invalid_relation"})
	c.do(call{route: relate, id: made, body: `{"kind":"blocks","item_id":"` + in.Other.String() + `"}`, code: "relation_exists"})
	c.do(call{route: relate, id: in.Other, body: `{"kind":"blocks","item_id":"` + made.String() + `"}`, code: "relation_cycle"})

	// An intake request, an archived task and an archived project.
	request := idAt(t, c.session("POST", "/api/projects/"+in.Project.String()+"/items", `{"title":"Permintaan","intake":true}`, 201), "")
	c.do(call{route: move, id: request, body: `{"status_id":"` + c.Status("started").String() + `"}`, code: "item_in_intake"})
	c.do(call{route: patch, id: request, body: `{"cycle_id":"` + in.Cycle.String() + `"}`, code: "item_in_intake"})
	old := idAt(t, c.session("POST", "/api/projects/"+in.Project.String()+"/items", `{"title":"Lama"}`, 201), "")
	c.session("POST", "/api/items/"+old.String()+"/move", `{"status_id":"`+c.Status("done").String()+`"}`, 200)
	c.session("POST", "/api/items/"+old.String()+"/archive", "", 200)
	c.do(call{route: patch, id: old, body: `{"title":"x"}`, code: "item_archived"})
	c.do(call{route: move, id: old, body: `{"status_id":"` + c.Status("started").String() + `"}`, code: "item_archived"})
	c.do(call{route: comment, id: old, body: commentBody, code: "item_archived"})

	c.do(call{route: unrelate, id: rel})

	c.session("POST", "/api/projects/"+out.Project.String()+"/archive", "", 200)
	c.do(call{route: create, id: out.Project, body: `{"title":"x"}`, code: "project_archived"})
	for route, body := range map[string]string{patch: `{"title":"x"}`, move: `{"status_id":"` + missing.String() + `"}`, comment: commentBody,
		relate: `{"kind":"relates_to","item_id":"` + out.Sub.String() + `"}`} {
		c.do(call{route: route, id: out.Item, body: body, code: "project_archived"})
	}
	c.do(call{route: unrelate, id: out.Relation, code: "project_archived"})

	// Authentication and limits, on every route.
	expired := c.token(c.UID, testutil.TokenOpts{ExpiresAt: time.Now().Add(-time.Minute)})
	c.do(call{route: "GET /api/projects", token: expired, code: "token_expired"})
	bad, _ := token.NewAPI() // well formed, unknown: counted by the per-IP limiter
	for _, r := range server.TokenRoutes {
		c.do(call{route: r.Method + " " + r.Pattern, id: missing, query: queryFor(r.Pattern), token: bad, code: "invalid_token"})
	}
	var limited *httptest.ResponseRecorder
	for range 40 {
		if limited = c.DoToken("GET", "/api/projects", "", bad); limited.Code == http.StatusTooManyRequests {
			break
		}
	}
	require.Equal(t, http.StatusTooManyRequests, limited.Code)
	c.do(call{route: "GET /api/projects", token: bad, code: "rate_limited"})

	for _, r := range server.TokenRoutes {
		assert.True(t, c.passed[r.Method+" "+r.Pattern], "no successful call of %s %s", r.Method, r.Pattern)
	}

	t.Run("EveryErrorCodeSeenIsDocumented", func(t *testing.T) {
		var never []string
		for _, item := range c.doc.Paths.Map() {
			for _, op := range item.Operations() {
				codes, _ := op.Extensions["x-pm-errors"].([]any)
				require.NotEmpty(t, codes)
				for _, code := range codes {
					name := code.(string)
					if !c.seen[name] && untriggerable[name] == "" {
						never = append(never, name)
					}
				}
			}
		}
		sort.Strings(never)
		assert.Empty(t, slices.Compact(never), "documented codes never observed and not listed as untriggerable")
	})
}

// bodyOf is the "body" value of a comment request.
func bodyOf(request string) string {
	return strings.TrimSuffix(strings.TrimPrefix(request, `{"body":`), "}")
}

// queryFor gives a route the query parameters the document requires.
func queryFor(pattern string) string {
	switch pattern {
	case "/api/items/lookup":
		return url.Values{"key": {"TOK-1"}}.Encode()
	case "/api/search":
		return "q=a"
	}
	return ""
}
