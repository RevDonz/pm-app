package server_test

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"regexp"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
)

// What the Fase 2 api (af314c0, protocol 3) answers to the requests of its
// own web bundle, recorded by that api itself. To record again, copy this
// file into api/internal/server of af314c0 and run
//
//	go test ./internal/server -run TestRecordFase2Answers -record-fase2 -fase2-answers <file>
//
// This file therefore uses nothing that af314c0 does not have.
const fase2AnswersPath = "testdata/fase2-answers.jsonl"

var (
	recordFase2  = flag.Bool("record-fase2", false, "record the Fase 2 answers (only on af314c0)")
	fase2Answers = flag.String("fase2-answers", fase2AnswersPath, "where -record-fase2 writes")
)

func TestRecordFase2Answers(t *testing.T) {
	if !*recordFase2 {
		t.Skip("records the answers of af314c0")
	}
	var out []byte // one step per line
	for _, s := range fase2Scenario(newEnv(t)) {
		b, err := json.Marshal(s)
		require.NoError(t, err)
		out = append(append(out, b...), '\n')
	}
	require.NoError(t, os.WriteFile(*fase2Answers, out, 0o644))
}

// fase2Step is one request and what came back, with ids, times and dates
// replaced by placeholders.
type fase2Step struct {
	Name   string `json:"name"`
	Status int    `json:"status"`
	Body   any    `json:"body"`
}

var volatile = []struct {
	re  *regexp.Regexp
	out string
}{
	{regexp.MustCompile(`\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)`), "<time>"},
	{regexp.MustCompile(`\d{4}-\d\d-\d\d`), "<date>"},
	{regexp.MustCompile(`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`), "<id>"},
}

func stable(v any) any {
	switch v := v.(type) {
	case map[string]any:
		for k, x := range v {
			v[k] = stable(x)
		}
	case []any:
		for i, x := range v {
			v[i] = stable(x)
		}
	case string:
		for _, p := range volatile {
			v = p.re.ReplaceAllString(v, p.out)
		}
		return v
	}
	return v
}

// fase2Scenario sends what a Fase 2 tab sends (web/src of af314c0:
// useCreateItem, useItemPatch, useMoveItem, description.ts, comments.ts, the
// inbox, the board's snapshot) and returns every answer, then every event
// payload the project's log holds (what the socket would push).
//
// Not recorded: progress and burndown, archiving and archived lists, lookup,
// attachments, the status settings, the public requester page, and the
// socket's own frames (subscribed, presence, notification). Their packages'
// tests cover them; testFase2InboxPageRow covers the notification frame.
func fase2Scenario(e *env) []fase2Step {
	t := e.t
	ctx := context.Background()
	var steps []fase2Step
	step := func(name, method, path, body string) map[string]any {
		t.Helper()
		rec := e.do(method, path, body)
		s := fase2Step{Name: name, Status: rec.Code}
		var raw map[string]any
		if rec.Body.Len() > 0 {
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &s.Body), "%s: %s", name, rec.Body.String())
			_ = json.Unmarshal(rec.Body.Bytes(), &raw)
		}
		s.Body = stable(s.Body)
		steps = append(steps, s)
		return raw
	}
	admin := e.c
	var budi uuid.UUID
	require.NoError(t, db.WithTx(ctx, e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		budi, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: "budi@x.test", Name: "Budi", Password: "rahasia123", Role: "member"})
		return err
	}))
	// The colour follows from the random user id.
	_, err := e.pool.Exec(ctx, `UPDATE users SET avatar_color = '#334155'`)
	require.NoError(t, err)
	project := "/api/projects/" + e.pid.String()
	step("add member", "POST", project+"/members", `{"user_id":"`+budi.String()+`"}`)
	label := step("create label", "POST", project+"/labels", `{"name":"Penting","color":"#ef4444"}`)
	cycle := step("create cycle", "POST", project+"/cycles", `{"name":"Sprint 1","start_date":"`+e.date(-1)+`","end_date":"`+e.date(5)+`"}`)
	module := step("create module", "POST", project+"/modules", `{"name":"Laporan"}`)
	step("create shared view", "POST", project+"/views", `{"name":"Punya Budi","scope":"shared","filter":{"v":1,"filters":{"type":["bug"]}},"layout":"board"}`)
	id := func(m map[string]any) string { s, _ := m["id"].(string); return s }

	parent := step("quick add", "POST", project+"/items",
		`{"type":"task","title":"Laporan bulanan","status_id":"`+e.status("unstarted").String()+`","priority":"high","assignee_ids":["`+budi.String()+`"],"sort_key":"a0"}`)
	child := step("sub-task in a cycle and a module", "POST", project+"/items",
		`{"type":"bug","title":"Angka salah","status_id":"`+e.status("started").String()+`","sort_key":"a1","parent_id":"`+id(parent)+`","cycle_id":"`+id(cycle)+`","module_ids":["`+id(module)+`"]}`)
	step("intake request", "POST", project+"/items", `{"title":"Minta ekspor","requester_email":"sari@kantor.id","intake":true}`)
	item := "/api/items/" + id(child)
	doc := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Halo"}]}]}`
	for i, body := range []string{
		`{"title":"Angka salah di laporan"}`, `{"priority":"urgent"}`, `{"start_date":"` + e.date(0) + `","due_date":"` + e.date(3) + `"}`,
		`{"estimate_points":5}`, `{"label_ids":["` + id(label) + `"]}`, `{"assignee_ids":["` + budi.String() + `"]}`,
		`{"bug":{"severity":"major","app_version":"1.2.3","environment":"production","steps":"Buka laporan"}}`,
		`{"requester_name":"Sari","requester_email":"sari@kantor.id"}`, `{"description":` + doc + `,"expected_description_rev":0}`,
		`{"description":` + doc + `,"expected_description_rev":0}`, `{"title":""}`, `{"estimate_points":null}`, `{"cycle_id":null}`,
		`{"module_ids":[]}`, `{"parent_id":null}`, `{"cycle_id":"` + id(cycle) + `"}`,
	} {
		step(fmt.Sprintf("patch %d %s", i+1, stable(body)), "PATCH", item, body)
	}
	step("move", "POST", item+"/move", `{"status_id":"`+e.status("review").String()+`","sort_key":"a0"}`)
	step("relation", "POST", item+"/relations", `{"kind":"blocks","item_id":"`+id(parent)+`"}`)
	mention := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Tolong cek "},{"type":"mention","attrs":{"id":"` + budi.String() + `","label":"Budi"}}]}]}`
	step("comment", "POST", item+"/comments", `{"body":`+mention+`}`)
	step("comment of an unknown task", "POST", "/api/items/"+uuid.NewString()+"/comments", `{"body":`+doc+`}`)
	step("open task", "GET", item, "")
	step("unknown task", "GET", "/api/items/"+uuid.NewString(), "")
	step("snapshot", "GET", project+"/snapshot", "")
	step("snapshot of an unknown project", "GET", "/api/projects/"+uuid.NewString()+"/snapshot", "")
	step("search", "GET", "/api/search?q=laporan", "")
	step("projects", "GET", "/api/projects", "")

	rec := e.do("POST", "/api/auth/login", `{"email":"budi@x.test","password":"rahasia123"}`)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	for _, ck := range rec.Result().Cookies() {
		if ck.Name == auth.CookieName {
			e.c = ck
		}
	}
	inbox := step("inbox", "GET", "/api/notifications?limit=50", "")
	step("unread count", "GET", "/api/notifications/unread-count", "")
	rows, _ := inbox["notifications"].([]any)
	require.NotEmpty(t, rows)
	step("open a notification", "POST", "/api/notifications/read", `{"ids":["`+id(rows[0].(map[string]any))+`"]}`)
	step("inbox, page two", "GET", "/api/notifications?limit=1", "")
	step("mark all read", "POST", "/api/notifications/read", `{"all":true}`)
	e.c = admin
	step("delete task", "DELETE", item, "")

	evs, err := e.pool.Query(ctx, `SELECT type, version, payload FROM project_events WHERE project_id = $1 ORDER BY seq`, e.pid)
	require.NoError(t, err)
	defer evs.Close()
	for evs.Next() {
		var typ string
		var version *int64
		var payload any
		require.NoError(t, evs.Scan(&typ, &version, &payload))
		steps = append(steps, fase2Step{Name: "event " + typ, Body: map[string]any{"version": version, "payload": stable(payload)}})
	}
	require.NoError(t, evs.Err())
	return steps
}
