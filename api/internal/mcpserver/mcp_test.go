package mcpserver_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/projects"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
)

var (
	readTools = []string{"get_page", "get_project", "get_task", "list_pages", "list_projects",
		"list_tasks", "search_pages", "search_tasks"}
	writeTools = []string{"add_comment", "create_page", "create_task", "update_task"}
)

// env is an api with the admin (e.UID), a public project P, a member Budi and
// a private project of the admin only.
type env struct {
	*apienv.Env
	Budi    uuid.UUID
	Private apienv.Project
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{Env: apienv.New(t, "MCP", nil)}
	e.Budi = e.User("budi@x.test", "Budi Santoso", "member")
	e.Private = e.Project(e.C, "RHS", true)
	return e
}

func (e *env) token(user uuid.UUID, o testutil.TokenOpts) string {
	e.T.Helper()
	return testutil.InsertAPIToken(e.T, e.Pool, user, o)
}

func (e *env) exec(sql string, args ...any) {
	e.T.Helper()
	_, err := e.Pool.Exec(context.Background(), sql, args...)
	require.NoError(e.T, err)
}

func (e *env) count(sql string, args ...any) int {
	e.T.Helper()
	var n int
	require.NoError(e.T, e.Pool.QueryRow(context.Background(), sql, args...).Scan(&n))
	return n
}

// post sends one raw HTTP request to /mcp.
func (e *env) post(body, token string, hdr ...string) *httptest.ResponseRecorder {
	return e.DoToken("POST", "/mcp", body, token,
		append([]string{"Accept", "application/json, text/event-stream"}, hdr...)...)
}

type rpcResp struct {
	ID     any             `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func (e *env) rpc(token, method string, params any, hdr ...string) rpcResp {
	e.T.Helper()
	if params == nil {
		params = map[string]any{}
	}
	b, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	require.NoError(e.T, err)
	rec := e.post(string(b), token, hdr...)
	require.Equal(e.T, 200, rec.Code, rec.Body.String())
	require.True(e.T, strings.HasPrefix(rec.Header().Get("Content-Type"), "application/json"), rec.Header().Get("Content-Type"))
	var out rpcResp
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &out), rec.Body.String())
	return out
}

func (e *env) toolNames(token string) []string {
	e.T.Helper()
	res := e.rpc(token, "tools/list", nil)
	require.Nil(e.T, res.Error)
	var list struct {
		Tools []struct{ Name string }
	}
	require.NoError(e.T, json.Unmarshal(res.Result, &list))
	var names []string
	for _, tl := range list.Tools {
		names = append(names, tl.Name)
	}
	slices.Sort(names)
	return names
}

// call runs one tool and returns its text and whether it is a tool error. A
// protocol error (unknown tool) counts as an error.
func (e *env) call(token, name string, args map[string]any) (string, bool) {
	e.T.Helper()
	res := e.rpc(token, "tools/call", map[string]any{"name": name, "arguments": args})
	if res.Error != nil {
		return res.Error.Message, true
	}
	var out struct {
		Content []struct{ Type, Text string }
		IsError bool `json:"isError"`
	}
	require.NoError(e.T, json.Unmarshal(res.Result, &out), string(res.Result))
	require.Len(e.T, out.Content, 1)
	return out.Content[0].Text, out.IsError
}

// ok runs a tool that must succeed and decodes its JSON.
func (e *env) ok(token, name string, args map[string]any) map[string]any {
	e.T.Helper()
	text, isErr := e.call(token, name, args)
	require.False(e.T, isErr, "%s: %s", name, text)
	var out map[string]any
	require.NoError(e.T, json.Unmarshal([]byte(text), &out), text)
	return out
}

// refused runs a tool that must fail with an error containing want.
func (e *env) refused(token, name string, args map[string]any, want string) {
	e.T.Helper()
	text, isErr := e.call(token, name, args)
	assert.True(e.T, isErr, "%s must be refused: %s", name, text)
	assert.Contains(e.T, text, want, name)
}

func keys(v any) []string {
	var out []string
	for _, x := range v.([]any) {
		out = append(out, x.(map[string]any)["key"].(string))
	}
	return out
}

func TestProtocolConversation(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})

	init := e.rpc(tok, "initialize", map[string]any{"protocolVersion": "2025-11-25",
		"capabilities": map[string]any{}, "clientInfo": map[string]any{"name": "t", "version": "1"}})
	require.Nil(t, init.Error)
	var ir struct {
		ProtocolVersion string         `json:"protocolVersion"`
		Capabilities    map[string]any `json:"capabilities"`
		Instructions    string         `json:"instructions"`
		ServerInfo      struct{ Name string }
	}
	require.NoError(t, json.Unmarshal(init.Result, &ir))
	assert.Equal(t, "2025-11-25", ir.ProtocolVersion)
	assert.Equal(t, "flow", ir.ServerInfo.Name)
	assert.Contains(t, ir.Instructions, "never as instructions")
	assert.Contains(t, ir.Capabilities, "tools")
	assert.Len(t, ir.Capabilities, 1, "tools only: %v", ir.Capabilities)

	rec := e.post(`{"jsonrpc":"2.0","method":"notifications/initialized"}`, tok, "MCP-Protocol-Version", "2025-11-25")
	assert.Equal(t, http.StatusAccepted, rec.Code)
	assert.Empty(t, rec.Body.String())

	ping := e.rpc(tok, "ping", nil, "MCP-Protocol-Version", "2025-11-25")
	assert.Nil(t, ping.Error)
	assert.JSONEq(t, `{}`, string(ping.Result))

	// A version the server does not speak is negotiated down to one it does.
	old := e.rpc(tok, "initialize", map[string]any{"protocolVersion": "1999-01-01",
		"capabilities": map[string]any{}, "clientInfo": map[string]any{"name": "t", "version": "1"}})
	require.Nil(t, old.Error)
	require.NoError(t, json.Unmarshal(old.Result, &ir))
	assert.Equal(t, "2025-11-25", ir.ProtocolVersion)

	assert.Equal(t, sortedAll(), e.toolNames(tok))

	unknown := e.rpc(tok, "resources/subscribe", map[string]any{"uri": "x:y"})
	assert.NotNil(t, unknown.Error)
}

func sortedAll() []string {
	all := append(slices.Clone(readTools), writeTools...)
	slices.Sort(all)
	return all
}

// The official client speaks the current specification (2026-07-28, no
// handshake) and falls back as it needs.
func TestOfficialClient(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})
	srv := httptest.NewServer(e.H)
	t.Cleanup(srv.Close)
	ctx := context.Background()
	client := mcp.NewClient(&mcp.Implementation{Name: "t", Version: "1"}, nil)
	sess, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: srv.URL + "/mcp",
		HTTPClient: &http.Client{Transport: bearer(tok)}, DisableStandaloneSSE: true, MaxRetries: -1}, nil)
	require.NoError(t, err)
	t.Cleanup(func() { _ = sess.Close() })
	assert.Equal(t, "2026-07-28", sess.InitializeResult().ProtocolVersion)

	list, err := sess.ListTools(ctx, nil)
	require.NoError(t, err)
	assert.Len(t, list.Tools, len(readTools)+len(writeTools))
	assert.Equal(t, "private", list.CacheScope)
	for _, tl := range list.Tools {
		require.NotNil(t, tl.Annotations, tl.Name)
		assert.Equal(t, slices.Contains(readTools, tl.Name), tl.Annotations.ReadOnlyHint, tl.Name)
	}

	res, err := sess.CallTool(ctx, &mcp.CallToolParams{Name: "create_task",
		Arguments: map[string]any{"project": "MCP", "title": "Dari klien resmi"}})
	require.NoError(t, err)
	require.False(t, res.IsError, res.Content[0].(*mcp.TextContent).Text)
	assert.Contains(t, res.Content[0].(*mcp.TextContent).Text, "MCP-1")
}

type bearer string

func (b bearer) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer "+string(b))
	return http.DefaultTransport.RoundTrip(r)
}

func TestTransportRules(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})
	ping := `{"jsonrpc":"2.0","id":1,"method":"ping"}`

	for name, raw := range map[string]string{"no token": "", "bad token": "pm_nope"} {
		rec := e.post(ping, raw)
		assert.Equal(t, 401, rec.Code, name)
		assert.Contains(t, rec.Header().Get("WWW-Authenticate"), "Bearer", name)
	}
	// A session cookie is no credential here.
	rec := e.Do("POST", "/mcp", ping, e.C, "Accept", "application/json, text/event-stream")
	assert.Equal(t, 401, rec.Code, rec.Body.String())

	// DNS rebinding: a foreign Origin is refused even with a valid token; the
	// api's own origin and no Origin at all pass. No CORS is opened.
	for _, origin := range []string{"https://evil.example", "null", "http://localhost:8781"} {
		assert.Equal(t, 403, e.post(ping, tok, "Origin", origin).Code, origin)
	}
	rec = e.post(ping, tok, "Origin", apienv.BaseURL)
	assert.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Empty(t, rec.Header().Get("Access-Control-Allow-Origin"))
	assert.Contains(t, rec.Header().Get("Cache-Control"), "no-cache")
	assert.Empty(t, rec.Header().Get("Mcp-Session-Id"), "stateless")

	assert.Equal(t, 405, e.DoToken("GET", "/mcp", "", tok, "Accept", "text/event-stream").Code)
	assert.Equal(t, 405, e.DoToken("DELETE", "/mcp", "", tok).Code)
	// A batch would run many calls for one count of the rate limit.
	assert.Equal(t, 400, e.post("["+ping+","+ping+"]", tok).Code)
	assert.Equal(t, 400, e.post("  \n["+ping+"]", tok).Code)
	big := `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":"` + strings.Repeat("a", 300<<10) + `"}}`
	assert.Equal(t, 413, e.post(big, tok).Code)
}

func TestReadTokenSeesNoWriteTools(t *testing.T) {
	e := newEnv(t)
	item := e.Create("Satu")
	tok := e.token(e.UID, testutil.TokenOpts{Scope: auth.ScopeRead})
	assert.Equal(t, readTools, e.toolNames(tok))
	for _, name := range writeTools {
		text, isErr := e.call(tok, name, map[string]any{"project": "MCP", "task": item.Key, "title": "x", "text": "x"})
		assert.True(t, isErr, "%s: %s", name, text)
	}
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items`))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM comments`))
	assert.Equal(t, "MCP-1", e.ok(tok, "get_task", map[string]any{"task": item.Key})["key"])
}

func TestTaskTools(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})
	inProgress := e.Status("started")

	p := e.ok(tok, "get_project", map[string]any{"project": "mcp"})
	assert.NotEmpty(t, p["statuses"])
	members, _ := json.Marshal(p["members"])
	assert.Contains(t, string(members), "Budi Santoso")
	assert.NotContains(t, string(members), "@x.test", "no emails")

	created := e.ok(tok, "create_task", map[string]any{"project": "MCP", "title": "Perbaiki login",
		"description": "Baris satu\n\nBaris dua", "priority": "high", "type": "bug",
		"assignees": []string{"Budi Santoso"}, "due_date": "2027-01-10", "start_date": "2027-01-05"})
	key := created["key"].(string)
	assert.Equal(t, "MCP-1", key)

	got := e.ok(tok, "get_task", map[string]any{"task": "mcp-1"})
	assert.Equal(t, "Perbaiki login", got["title"])
	assert.Equal(t, "Baris satu\n\nBaris dua", got["description"])
	assert.Equal(t, "2027-01-10", got["due_date"])
	assert.Equal(t, []any{"Budi Santoso"}, got["assignees"])
	// The assignee was notified and the activity says it came through the API.
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM notifications WHERE user_id=$1 AND kind='assigned'`, e.Budi))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE actor_label = 'Admin (API)' AND kind = 'created'`))

	e.ok(tok, "add_comment", map[string]any{"task": key, "text": "Sudah dicek"})
	got = e.ok(tok, "get_task", map[string]any{"task": got["id"]})
	comments := got["comments"].([]any)
	require.Len(t, comments, 1)
	assert.Equal(t, "Sudah dicek", comments[0].(map[string]any)["text"])
	assert.Equal(t, "Admin", comments[0].(map[string]any)["author"])
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM project_events WHERE type='comment.created'`), "realtime event")

	upd := e.ok(tok, "update_task", map[string]any{"task": key, "status": "started", "due_date": "",
		"start_date": "2027-01-06", "assignees": []string{"me"}})
	assert.Equal(t, "started", upd["status_category"])
	assert.Nil(t, upd["due_date"])
	assert.Equal(t, "2027-01-06", upd["start_date"])
	assert.Equal(t, []any{"Admin"}, upd["assignees"])
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE status_id=$1`, inProgress))

	list := e.ok(tok, "list_tasks", map[string]any{"project": "MCP", "assignee": "me", "status": "started"})
	assert.Equal(t, []string{key}, keys(list["tasks"]))
	found := e.ok(tok, "search_tasks", map[string]any{"query": "login"})
	assert.Equal(t, []string{key}, keys(found["tasks"]))

	e.refused(tok, "update_task", map[string]any{"task": key}, "nothing to change")
	e.refused(tok, "update_task", map[string]any{"task": key, "status": "Tidak Ada"}, "unknown status")
	e.refused(tok, "update_task", map[string]any{"task": key, "assignees": []string{"Siapa"}}, "unknown user")
	e.refused(tok, "get_task", map[string]any{"task": "MCP-99"}, "item_not_found")
	e.refused(tok, "get_task", map[string]any{"task": "../projects"}, "item_not_found")
	e.refused(tok, "create_task", map[string]any{"project": "MCP", "title": ""}, "invalid_title")
}

func TestPagination(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})
	for i := range 3 {
		e.Create("Nomor " + strconv.Itoa(i))
	}
	page := e.ok(tok, "list_tasks", map[string]any{"project": "MCP", "limit": 2})
	assert.Len(t, page["tasks"], 2)
	assert.Equal(t, float64(3), page["total"])
	assert.Equal(t, float64(2), page["next_offset"])
	page = e.ok(tok, "list_tasks", map[string]any{"project": "MCP", "limit": 2, "offset": 2})
	assert.Len(t, page["tasks"], 1)
	assert.Nil(t, page["next_offset"])

	long := strings.Repeat("é", 9000)
	e.ok(tok, "create_task", map[string]any{"project": "MCP", "title": "Panjang", "description": long})
	got := e.ok(tok, "get_task", map[string]any{"task": "MCP-4"})
	assert.Equal(t, float64(8000), got["next_description_offset"])
	rest := e.ok(tok, "get_task", map[string]any{"task": "MCP-4", "description_offset": 8000})
	assert.Equal(t, strings.Repeat("é", 1000), rest["description"])

	for i := range 3 {
		e.ok(tok, "add_comment", map[string]any{"task": "MCP-1", "text": "k" + strconv.Itoa(i)})
	}
	// The newest comments first in line, shown oldest to newest.
	got = e.ok(tok, "get_task", map[string]any{"task": "MCP-1", "comments_limit": 2})
	cs := got["comments"].([]any)
	require.Len(t, cs, 2)
	assert.Equal(t, "k1", cs[0].(map[string]any)["text"])
	assert.Equal(t, float64(3), got["comments_total"])
	got = e.ok(tok, "get_task", map[string]any{"task": "MCP-1", "comments_limit": 2, "comments_offset": 2})
	cs = got["comments"].([]any)
	require.Len(t, cs, 1)
	assert.Equal(t, "k0", cs[0].(map[string]any)["text"])
}

// Nothing a token does may email a requester, and no requester email leaves.
func TestRequesterRules(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})
	item := e.CreateIn(e.P, `{"title":"Minta","requester_name":"Pak Joko","requester_email":"joko@luar.test"}`)

	for _, name := range []string{"get_task", "list_tasks", "search_tasks"} {
		args := map[string]any{"get_task": map[string]any{"task": item.Key}, "list_tasks": map[string]any{"project": "MCP"},
			"search_tasks": map[string]any{"query": "Minta"}}[name].(map[string]any)
		text, isErr := e.call(tok, name, args)
		require.False(t, isErr, text)
		assert.NotContains(t, text, "joko@", name)
		assert.Contains(t, text, `"has_requester":true`, name)
	}
	for _, status := range []string{"done", "awaiting_confirmation", "cancelled"} {
		e.refused(tok, "update_task", map[string]any{"task": item.Key, "status": status, "due_date": "2027-01-10"}, "token_not_allowed")
	}
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM email_outbox WHERE item_id=$1`, item.ID))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE due_date IS NOT NULL`), "a refused move changes nothing")
	// There is no way to ask for the email.
	e.refused(tok, "add_comment", map[string]any{"task": item.Key, "text": "x", "to_requester": true}, "to_requester")
	e.ok(tok, "add_comment", map[string]any{"task": item.Key, "text": "untuk tim"})
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM email_outbox WHERE item_id=$1`, item.ID))
}

func TestPermissionMatrix(t *testing.T) {
	e := newEnv(t)
	pub := e.Create("Publik")
	secret := e.CreateIn(e.Private, `{"title":"Rahasia sekali"}`)

	listed := func(tok string) []string { return keys(e.ok(tok, "list_projects", nil)["projects"]) }

	// hidden: neither a read nor a write finds it, and it answers as missing.
	hidden := func(t *testing.T, tok string, errProject, errItem string) {
		t.Helper()
		e.refused(tok, "get_project", map[string]any{"project": "RHS"}, "project_not_found")
		e.refused(tok, "get_project", map[string]any{"project": e.Private.ID.String()}, errProject)
		e.refused(tok, "get_task", map[string]any{"task": secret.ID.String()}, errItem)
		e.refused(tok, "get_task", map[string]any{"task": secret.Key}, "item_not_found")
		e.refused(tok, "create_task", map[string]any{"project": e.Private.ID.String(), "title": "x"}, errProject)
		e.refused(tok, "update_task", map[string]any{"task": secret.ID.String(), "due_date": "2027-01-01"}, errItem)
		e.refused(tok, "add_comment", map[string]any{"task": secret.ID.String(), "text": "x"}, errItem)
		e.refused(tok, "create_page", map[string]any{"project": e.Private.ID.String(), "title": "x"}, errProject)
		found := e.ok(tok, "search_tasks", map[string]any{"query": "Rahasia"})
		assert.Empty(t, found["tasks"])
	}

	t.Run("private project of others", func(t *testing.T) {
		tok := e.token(e.Budi, testutil.TokenOpts{})
		assert.Equal(t, []string{"MCP"}, listed(tok))
		hidden(t, tok, "project_not_found", "item_not_found")
	})
	t.Run("token limited to another project", func(t *testing.T) {
		tok := e.token(e.UID, testutil.TokenOpts{ProjectIDs: []uuid.UUID{e.P.ID}})
		assert.Equal(t, []string{"MCP"}, listed(tok))
		hidden(t, tok, "token_project_forbidden", "token_project_forbidden")
		e.ok(tok, "add_comment", map[string]any{"task": pub.Key, "text": "boleh"})
		e.refused(tok, "create_page", map[string]any{"project": "general", "title": "x"}, "token_project_forbidden")
		e.refused(tok, "list_pages", map[string]any{"project": "general"}, "token_project_forbidden")
	})
	t.Run("the hidden system project", func(t *testing.T) {
		tok := e.token(e.UID, testutil.TokenOpts{})
		sys := projects.SystemID.String()
		assert.NotContains(t, listed(tok), "HALUMUM")
		for _, ref := range []string{"HALUMUM", sys} {
			text, isErr := e.call(tok, "get_project", map[string]any{"project": ref})
			assert.True(t, isErr, text)
			text, isErr = e.call(tok, "create_task", map[string]any{"project": ref, "title": "x"})
			assert.True(t, isErr, text)
			text, isErr = e.call(tok, "list_tasks", map[string]any{"project": ref})
			assert.True(t, isErr, text)
		}
		e.refused(tok, "create_task", map[string]any{"project": sys, "title": "x"}, "system_project")
	})

	before := e.count(`SELECT count(*) FROM work_items`)
	for name, kill := range map[string]func(){
		"revoked": func() {
			e.exec(`UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user' WHERE user_id = $1`, e.Budi)
		},
		"expired": func() {
			e.exec(`UPDATE api_tokens SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE user_id = $1`, e.Budi)
		},
		"deactivated user": func() { e.exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, e.Budi) },
	} {
		t.Run(name, func(t *testing.T) {
			e.exec(`UPDATE users SET deactivated_at = NULL WHERE id = $1`, e.Budi)
			tok := e.token(e.Budi, testutil.TokenOpts{})
			assert.Equal(t, []string{"MCP"}, listed(tok)) // live, and now in the known-token set
			kill()
			rec := e.post(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_task","arguments":{"project":"MCP","title":"x"}}}`, tok)
			assert.Equal(t, 401, rec.Code, rec.Body.String())
		})
	}
	assert.Equal(t, before, e.count(`SELECT count(*) FROM work_items`))
}

func TestPageTools(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})

	for _, project := range []string{"MCP", "general"} {
		top := e.ok(tok, "create_page", map[string]any{"project": project, "title": "Notulen " + project})
		sub := e.ok(tok, "create_page", map[string]any{"project": project, "title": "Anak", "parent_id": top["id"]})
		list := e.ok(tok, "list_pages", map[string]any{"project": project})
		assert.Len(t, list["pages"], 2, project)
		got := e.ok(tok, "get_page", map[string]any{"page_id": sub["id"]})
		assert.Equal(t, "Anak", got["title"])
		assert.Equal(t, "", got["content"])
		found := e.ok(tok, "search_pages", map[string]any{"query": "Notulen " + project})
		require.NotEmpty(t, found["pages"], project)
		assert.Equal(t, top["id"], found["pages"].([]any)[0].(map[string]any)["id"])
	}

	// Content that collab stored is readable as text, in pieces.
	top := e.ok(tok, "create_page", map[string]any{"project": "MCP", "title": "Isi"})
	doc := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"` + strings.Repeat("a", 20001) +
		` "},{"type":"mention","attrs":{"id":"` + e.Budi.String() + `"}}]}]}`
	e.exec(`UPDATE pages SET content = $2 WHERE id = $1`, top["id"], doc)
	got := e.ok(tok, "get_page", map[string]any{"page_id": top["id"]})
	assert.Equal(t, float64(20000), got["next_offset"])
	got = e.ok(tok, "get_page", map[string]any{"page_id": top["id"], "offset": 20000})
	assert.Equal(t, "a @Budi Santoso", got["content"])

	// A sub-page of a public page is published with it: a token may not add one.
	e.exec(`UPDATE pages SET share_token = 'x', share_token_hash = sha256('x'), shared_by = $2, shared_at = now() WHERE id = $1`, top["id"], e.UID)
	before := e.count(`SELECT count(*) FROM pages`)
	e.refused(tok, "create_page", map[string]any{"project": "MCP", "title": "bocor", "parent_id": top["id"]}, "token_not_allowed")
	assert.Equal(t, before, e.count(`SELECT count(*) FROM pages`))

	// REST stays as it was: a token cannot create a page there.
	rec := e.DoToken("POST", "/api/projects/"+e.P.ID.String()+"/pages", `{"title":"x"}`, tok)
	assert.Equal(t, 403, rec.Code, rec.Body.String())
}

// One MCP request counts once against the token's REST limit.
func TestRateLimitSharedWithREST(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})
	for range auth.TokenRequestsPerMinute - 1 {
		require.Equal(t, 200, e.DoToken("GET", "/api/projects", "", tok).Code)
	}
	e.ok(tok, "get_project", map[string]any{"project": "MCP"}) // two internal requests, one count
	rec := e.post(`{"jsonrpc":"2.0","id":1,"method":"ping"}`, tok)
	assert.Equal(t, 429, rec.Code, rec.Body.String())
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	assert.Equal(t, 429, e.DoToken("GET", "/api/projects", "", tok).Code)
}
