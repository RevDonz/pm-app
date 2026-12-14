package webhooks_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/items"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
	"pmapp/internal/webhooks"
)

const publicBase = "https://pm.example.id"

// build runs webhooks.Build; body is nil when the event is not sent.
func (e *hookEnv) build(hook uuid.UUID, types []string, ev events.Event) map[string]any {
	e.T.Helper()
	body, out, err := webhooks.Build(e.T.Context(), dbq.New(e.Pool), publicBase, hook, types, ev)
	require.NoError(e.T, err, ev.Type)
	require.NotEqual(e.T, webhooks.Unreadable, out, ev.Type)
	if out != webhooks.Send {
		require.Nil(e.T, body)
		return nil
	}
	require.True(e.T, utf8.Valid(body))
	var m map[string]any
	require.NoError(e.T, json.Unmarshal(body, &m))
	return m
}

func dig(t *testing.T, v any, path ...string) any {
	t.Helper()
	for _, p := range path {
		m, ok := v.(map[string]any)
		require.True(t, ok, "%v: no object at %s", path, p)
		v, ok = m[p]
		require.True(t, ok, "%v: no key %s", path, p)
	}
	return v
}

// Strings that must never leave: the requester's name and email, and texts
// the payload contract excludes.
const (
	piiName  = "Zulkarnain Xq7"
	piiEmail = "rahasia+x7@contoh.id"
)

var forbidden = []string{"Zulkarnain", "Xq7", "rahasia+x7", "contoh.id", "DESKRIPSI-TASK", "CATATAN-SELESAI", "LANGKAH-BUG", "cm-mutasi"}

func textDoc(s string) string {
	b, _ := json.Marshal(map[string]any{"type": "doc", "content": []any{map[string]any{"type": "paragraph",
		"content": []any{map[string]any{"type": "text", "text": s}}}}})
	return string(b)
}

// everyMutation runs every kind of project mutation over the API, with a
// requester whose name and email are in every place they can get into, and
// returns the ids of items that are (or were deleted) in Intake.
func (e *hookEnv) everyMutation() (intake []uuid.UUID) {
	e.T.Helper()
	n := 0
	do := func(method, path, body string, dst any) {
		e.T.Helper()
		n++ // a repeated id would replay the first create
		rec := e.Do(method, path, body, e.C, "X-Client-Mutation-Id", fmt.Sprintf("cm-mutasi-%d", n))
		require.Less(e.T, rec.Code, 300, "%s %s %s: %s", method, path, body, rec.Body.String())
		if dst != nil {
			require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), dst))
		}
	}
	type ref struct{ ID uuid.UUID }
	proj := "/api/projects/" + e.P.ID.String()
	item := func(id uuid.UUID, rest string) string { return "/api/items/" + id.String() + rest }
	requester := fmt.Sprintf(`"requester_name":%q,"requester_email":%q`, piiName, piiEmail)
	upload := func(id uuid.UUID) {
		rec := e.Do("POST", item(id, "/attachments"), "isi berkas", e.C, "X-File-Name", "catatan.txt", "Content-Type", "application/octet-stream")
		require.Equal(e.T, http.StatusCreated, rec.Code, rec.Body.String())
	}
	attachment := func(id uuid.UUID) (a ref) {
		upload(id)
		require.NoError(e.T, e.Pool.QueryRow(e.T.Context(), `SELECT id FROM attachments WHERE item_id = $1 ORDER BY created_at DESC LIMIT 1`, id).Scan(&a.ID))
		return a
	}

	var label, label2, cycle, module, parent, full ref
	do("POST", proj+"/labels", `{"name":"backend","color":"#112233"}`, &label)
	do("POST", proj+"/labels", `{"name":"buang","color":"#112233"}`, &label2)
	do("PATCH", "/api/labels/"+label2.ID.String(), `{"name":"buang2"}`, nil)
	do("POST", proj+"/cycles", `{"name":"Siklus 1","goal":"Rilis","start_date":"2027-01-04","end_date":"2027-01-15"}`, &cycle)
	do("PATCH", "/api/cycles/"+cycle.ID.String(), `{"name":"Siklus satu"}`, nil)
	do("POST", proj+"/modules", fmt.Sprintf(`{"name":"API","description":"Modul API","lead_user_id":%q,"start_date":"2027-01-04","target_date":"2027-02-01"}`, e.UID), &module)
	do("PATCH", "/api/modules/"+module.ID.String(), `{"name":"API v2"}`, nil)
	do("POST", proj+"/items", `{"title":"Induk"}`, &parent)
	do("POST", proj+"/items", fmt.Sprintf(`{"title":"Lengkap","type":"bug","priority":"high","assignee_ids":[%q],"label_ids":[%q,%q],"module_ids":[%q],"due_date":"2027-01-10","start_date":"2027-01-05","estimate_points":3,"parent_id":%q,"cycle_id":%q,%s}`,
		e.UID, label.ID, label2.ID, module.ID, parent.ID, cycle.ID, requester), &full)
	do("PATCH", item(full.ID, ""), `{"description":`+textDoc("DESKRIPSI-TASK "+piiName)+`,"expected_description_rev":0}`, nil)
	do("PATCH", item(full.ID, ""), `{"title":"Lengkap 2","bug":{"steps":"LANGKAH-BUG `+piiEmail+`"}}`, nil)

	// The confirmation flow: a note, requester replies and reject, a member's
	// answers to the requester, confirm.
	var c1, c2 ref
	do("POST", item(full.ID, "/comments"), `{"body":`+textDoc("Catatan tim")+`}`, &c1)
	do("PATCH", "/api/comments/"+c1.ID.String(), `{"body":`+textDoc("Catatan tim 2")+`}`, nil)
	do("POST", item(full.ID, "/move"), fmt.Sprintf(`{"status_id":%q,"completion_note":"CATATAN-SELESAI untuk %s"}`, e.Status("done"), piiName), nil)
	public := func(verb, body string) {
		rec := e.Do("POST", "/api/r/"+e.RequesterToken(full.ID)+"/"+verb, body, nil)
		require.Equal(e.T, http.StatusOK, rec.Code, "%s: %s", verb, rec.Body.String())
	}
	round := func() (id uuid.UUID) {
		require.NoError(e.T, e.Pool.QueryRow(e.T.Context(), `SELECT id FROM confirmations WHERE item_id = $1 AND status = 'pending'`, full.ID).Scan(&id))
		return id
	}
	said := `Saya ` + piiName + `, balas ke ` + piiEmail
	public("reply", `{"comment":"`+said+`"}`)
	do("POST", item(full.ID, "/comments"), `{"body":`+textDoc("Halo "+piiName+" ("+piiEmail+")")+`,"to_requester":true}`, &c2)
	do("PATCH", "/api/comments/"+c2.ID.String(), `{"body":`+textDoc("Halo lagi "+piiName)+`}`, nil)
	e.Exec(`UPDATE email_outbox SET status = 'sent', sent_at = now()`)
	public("reject", fmt.Sprintf(`{"confirmation_id":%q,"comment":%q}`, round(), said))
	do("POST", item(full.ID, "/move"), fmt.Sprintf(`{"status_id":%q,"completion_note":"CATATAN-SELESAI"}`, e.Status("done")), nil)
	public("confirm", fmt.Sprintf(`{"confirmation_id":%q}`, round()))
	do("DELETE", "/api/comments/"+c1.ID.String(), "", nil)

	var rel struct{ Relation ref }
	do("POST", item(parent.ID, "/relations"), fmt.Sprintf(`{"kind":"blocks","item_id":%q}`, e.Create("Terhalang").ID), &rel)
	do("DELETE", "/api/relations/"+rel.Relation.ID.String(), "", nil)
	do("DELETE", "/api/attachments/"+attachment(full.ID).ID.String(), "", nil)

	var st ref
	do("POST", proj+"/statuses", `{"name":"Review","category":"started","color":"#445566"}`, nil)
	require.NoError(e.T, e.Pool.QueryRow(e.T.Context(), `SELECT id FROM statuses WHERE name = 'Review'`).Scan(&st.ID))
	do("DELETE", "/api/statuses/"+st.ID.String(), "", nil)
	do("DELETE", "/api/labels/"+label2.ID.String(), "", nil)
	do("DELETE", "/api/modules/"+module.ID.String(), "", nil)
	do("DELETE", "/api/cycles/"+cycle.ID.String(), "", nil)
	do("PATCH", proj, `{"name":"Nama baru"}`, nil)
	do("POST", proj+"/archive", ``, nil)
	do("POST", proj+"/unarchive", ``, nil)
	do("POST", proj+"/views", `{"name":"Papan tim","scope":"shared","layout":"board","filter":{"v":1,"filters":{}}}`, nil)
	do("POST", proj+"/members", fmt.Sprintf(`{"user_id":%q}`, e.User("cara@x.test", "Cara", "member")), nil)
	done := e.Done("Diarsipkan")
	do("POST", item(done.ID, "/archive"), "", nil)
	do("DELETE", item(e.Create("Dihapus").ID, ""), "", nil)

	// Intake: pending, snoozed, declined as a duplicate (which makes a
	// relation), and deleted while still there; then one accepted.
	request := func(title string) uuid.UUID {
		var d ref
		do("POST", proj+"/items", `{"title":"`+title+`","intake":true,`+requester+`}`, &d)
		return d.ID
	}
	talk := func(id uuid.UUID) {
		var c ref
		do("POST", item(id, "/comments"), `{"body":`+textDoc("Soal "+piiName)+`}`, &c)
		do("PATCH", "/api/comments/"+c.ID.String(), `{"body":`+textDoc("Soal "+piiEmail)+`}`, nil)
		do("DELETE", "/api/comments/"+c.ID.String(), "", nil)
		do("POST", item(id, "/comments"), `{"body":`+textDoc("Untuk "+piiName)+`}`, nil)
		do("DELETE", "/api/attachments/"+attachment(id).ID.String(), "", nil)
		upload(id)
	}
	pending, snoozed, dup, gone := request("Permintaan 1"), request("Permintaan 2"), request("Permintaan 3"), request("Permintaan 4")
	for _, id := range []uuid.UUID{pending, snoozed, dup, gone} {
		talk(id)
	}
	do("POST", item(snoozed, "/intake/snooze"), `{"until":"`+time.Now().AddDate(0, 0, 20).Format(time.DateOnly)+`"}`, nil)
	do("POST", item(dup, "/intake/duplicate"), fmt.Sprintf(`{"item_id":%q,"notify_requester":false}`, parent.ID), nil)
	require.NoError(e.T, e.Pool.QueryRow(e.T.Context(), `SELECT id FROM item_relations WHERE from_item_id = $1 OR to_item_id = $1`, dup).Scan(&rel.Relation.ID))
	do("DELETE", "/api/relations/"+rel.Relation.ID.String(), "", nil)
	do("DELETE", item(gone, ""), "", nil)
	accepted := request("Diterima")
	talk(accepted)
	do("POST", item(accepted, "/intake/accept"), fmt.Sprintf(`{"status_id":%q}`, e.Status("unstarted")), nil)
	return []uuid.UUID{pending, snoozed, dup, gone}
}

// pageEvents are the page payloads of Fase 3b, as its api emitted them, moved
// into the test project.
func (e *hookEnv) pageEvents() (out []events.Event) {
	e.T.Helper()
	raw, err := os.ReadFile("testdata/page_events.json")
	require.NoError(e.T, err)
	raw = bytes.ReplaceAll(raw, []byte("01a2685d-aabb-751b-9a56-a7fb9a1a66c0"), []byte(e.P.ID.String()))
	var byType map[string][]json.RawMessage
	require.NoError(e.T, json.Unmarshal(raw, &byType))
	for _, typ := range slices.Sorted(maps.Keys(byType)) {
		for i, p := range byType[typ] {
			out = append(out, events.Event{ProjectID: e.P.ID, Seq: int64(900000 + i), Type: typ, ActorUserID: &e.UID,
				ActorKind: events.ActorMember, Payload: p, CreatedAt: time.Now()})
		}
	}
	return out
}

// golden is a node of testdata/public_keys.json: an object lists its exact
// keys, an array its element, a string is a scalar.
type goldenCheck struct {
	t    *testing.T
	seen map[string]bool // paths of objects and array elements met non-null
}

func (g goldenCheck) match(path string, want, got any) {
	g.t.Helper()
	switch want := want.(type) {
	case map[string]any:
		if got == nil {
			return
		}
		m, ok := got.(map[string]any)
		if !assert.True(g.t, ok, "%s is no object: %v", path, got) {
			return
		}
		g.seen[path] = true
		assert.ElementsMatch(g.t, slices.Collect(maps.Keys(want)), slices.Collect(maps.Keys(m)), "keys of %s", path)
		for k, w := range want {
			g.match(path+"."+k, w, m[k])
		}
	case []any:
		a, ok := got.([]any)
		if !assert.True(g.t, ok, "%s is no array: %v", path, got) {
			return
		}
		for _, v := range a {
			g.seen[path+"[]"] = true
			g.match(path+"[]", want[0], v)
		}
	default:
		if s, ok := want.(string); ok && strings.HasPrefix(s, "see ") {
			return
		}
		switch got.(type) {
		case map[string]any, []any:
			assert.Fail(g.t, "scalar expected", "%s: %v", path, got)
		}
	}
}

// paths lists the objects and arrays of a golden node.
func paths(path string, want any) (out []string) {
	switch want := want.(type) {
	case map[string]any:
		out = append(out, path)
		for k, w := range want {
			out = append(out, paths(path+"."+k, w)...)
		}
	case []any:
		out = append(out, path+"[]")
		if _, scalar := want[0].(string); !scalar {
			out = append(out, paths(path+"[]", want[0])...)
		}
	}
	return out
}

func readGolden(t *testing.T) (g struct {
	Envelope    any
	Actor, Data map[string]any
}) {
	t.Helper()
	raw, err := os.ReadFile("testdata/public_keys.json")
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(raw, &g))
	return g
}

// variant names the golden entry of an envelope's data.
func variant(m map[string]any) string {
	typ := m["type"].(string)
	if d, ok := m["data"].(map[string]any); ok {
		if c, ok := d["comment"].(map[string]any); ok {
			if o, ok := c["body_omitted"].(string); ok {
				return typ + " " + o
			}
		}
	}
	return typ
}

// Every forwarded type, from real mutations (pages: payloads recorded from
// 3b), has exactly the keys of testdata/public_keys.json at every level.
func TestPublicKeySetsExact(t *testing.T) {
	e := newHookEnv(t)
	hook := uuid.New()
	g := readGolden(t)
	e.everyMutation()
	evs := slices.Concat(e.Events(), e.pageEvents(),
		[]events.Event{e.event(events.ProjectResync, `{"reason":"cycle_deleted","items":120}`)}) // as items.BulkEmitter writes it
	for _, ev := range evs {
		if ev.Type == events.ItemUpdated { // one through a token, for "via"
			ev.ActorVia = events.ViaAPI
			evs = append(evs, ev)
			break
		}
	}
	bodies := make([]map[string]any, 0, len(evs)+2)
	for _, ev := range evs {
		if m := e.build(hook, nil, ev); m != nil {
			bodies = append(bodies, m)
		}
	}
	at := time.Now()
	for _, f := range []func() ([]byte, error){
		func() ([]byte, error) {
			return webhooks.BuildPing(t.Context(), dbq.New(e.Pool), hook, e.P.ID, uuid.New(), at)
		},
		func() ([]byte, error) {
			return webhooks.BuildGap(t.Context(), dbq.New(e.Pool), hook, e.P.ID, 5, 9, "pruned", at)
		},
	} {
		b, err := f()
		require.NoError(t, err)
		var m map[string]any
		require.NoError(t, json.Unmarshal(b, &m))
		bodies = append(bodies, m)
	}

	chk := goldenCheck{t, map[string]bool{}}
	for _, m := range bodies {
		v := variant(m)
		require.Contains(t, g.Data, v)
		chk.match("envelope", g.Envelope, m)
		chk.match(v, g.Data[v], m["data"])
		actor := m["actor"].(map[string]any)
		a := actor["type"].(string)
		if _, ok := actor["via"]; ok {
			a += " via api"
		}
		require.Contains(t, g.Actor, a)
		chk.match(a, g.Actor[a], actor)
	}
	// Nothing in the golden file went untested, and it covers every type.
	for v, want := range g.Data {
		for _, p := range paths(v, want) {
			assert.True(t, chk.seen[p], "no event exercised %s", p)
		}
	}
	for a, want := range g.Actor {
		for _, p := range paths(a, want) {
			assert.True(t, chk.seen[p], "no event exercised actor %s", p)
		}
	}
	for _, typ := range webhooks.EventTypesV1 {
		assert.Contains(t, g.Data, typ)
	}
}

// The keys of a public object that are not the same-named field of the stored
// payload, by type and path. TestPublicValuesMatchEvent checks them one by one.
var derivedKeys = map[string][]string{
	"item":             {"status", "assignees", "labels", "has_requester", "url"},
	"comment":          {"item_key", "author", "body_text", "body_truncated", "body_omitted"},
	"attachment":       {"url"},
	"module":           {"lead"},
	"page":             {"url"},
	"project":          {"archived"},
	events.ItemDeleted: {"key"},
}

// Every public field carries the value of its own field in the event: a
// mapping that swaps two fields of one type (from and to, start and target)
// keeps the key set and must fail here.
func TestPublicValuesMatchEvent(t *testing.T) {
	e := newHookEnv(t)
	hook := uuid.New()
	e.everyMutation()
	compared := map[string]bool{}
	distinct := map[string]bool{} // pairs a swap would otherwise hide in
	pinned := map[string]bool{}   // public keys; true: compared with a stored value
	for _, ev := range slices.Concat(e.Events(), e.pageEvents()) {
		m := e.build(hook, nil, ev)
		if m == nil {
			continue
		}
		var in map[string]any
		require.NoError(t, json.Unmarshal(ev.Payload, &in))
		if a, ok := in["attachment"].(map[string]any); ok {
			in = a
		}
		name, out := ev.Type, m["data"].(map[string]any)
		for _, wrapper := range []string{"item", "comment", "page", "project"} {
			if o, ok := out[wrapper].(map[string]any); ok {
				name, out = wrapper, o
			}
		}
		switch ev.Type {
		case events.AttachmentCreated:
			name = "attachment"
		case events.ModuleCreated, events.ModuleUpdated:
			name = "module"
		}
		at := fmt.Sprintf("%s seq %d", ev.Type, ev.Seq)
		for k, v := range out {
			if slices.Contains(derivedKeys[name], k) {
				continue
			}
			stored, ok := in[k]
			if !ok { // an optional key the item did not have
				assert.Empty(t, v, "%s: %s", at, k)
				pinned[name+" "+k] = pinned[name+" "+k]
				continue
			}
			pinned[name+" "+k] = true
			if k == "statuses" {
				stored := stored.([]any)
				require.Len(t, v, len(stored), at)
				for i, s := range v.([]any) {
					for sk, sv := range s.(map[string]any) {
						assert.Equal(t, dig(t, stored[i], sk), sv, "%s: statuses[%d].%s", at, i, sk)
					}
				}
				continue
			}
			assert.Equal(t, stored, v, "%s: %s", at, k)
		}
		compared[ev.Type] = true
		for _, pair := range [][2]string{{"from_item_id", "to_item_id"}, {"start_date", "target_date"}, {"start_date", "end_date"},
			{"start_date", "due_date"}, {"created_at", "updated_at"}, {"created_at", "edited_at"}, {"cycle_id", "parent_id"}, {"id", "item_id"}} {
			a, b := out[pair[0]], out[pair[1]]
			if a != nil && b != nil && a != b {
				distinct[name+" "+pair[0]+" "+pair[1]] = true
			}
		}

		switch name {
		case "item":
			var name, category string
			require.NoError(t, e.Pool.QueryRow(t.Context(), `SELECT name, category FROM statuses WHERE id = $1`, in["status_id"]).Scan(&name, &category), at)
			require.NotEqual(t, name, category)
			assert.Equal(t, map[string]any{"id": in["status_id"], "name": name, "category": category}, out["status"], at)
			assert.Equal(t, in["assignee_ids"], idsOf(out["assignees"]), at)
			assert.Equal(t, in["label_ids"], idsOf(out["labels"]), at)
			assert.Equal(t, in["requester"] != nil, out["has_requester"], at)
			assert.Equal(t, publicBase+"/p/HOK?item="+in["key"].(string), out["url"], at)
		case "comment":
			assert.Equal(t, e.Load(uuid.MustParse(in["item_id"].(string))).Key, out["item_key"], at)
			switch {
			case in["kind"] == "requester":
				assert.Equal(t, map[string]any{"type": "requester"}, out["author"], at)
				assert.Equal(t, "requester", out["body_omitted"], at)
				distinct["comment requester"] = true
			case in["to_requester"] == true:
				assert.Equal(t, in["author_user_id"], dig(t, out, "author", "id"), at)
				assert.Equal(t, "to_requester", out["body_omitted"], at)
				distinct["comment to_requester"] = true
			default:
				assert.Equal(t, map[string]any{"type": "member", "id": in["author_user_id"], "name": "Admin"}, out["author"], at)
				assert.Equal(t, in["body_text"], out["body_text"], at)
				assert.Equal(t, false, out["body_truncated"], at)
				assert.NotContains(t, out, "body_omitted", at)
				continue
			}
			assert.Nil(t, out["body_text"], at)
			assert.NotContains(t, out, "body_truncated", at)
		case "attachment":
			assert.Equal(t, publicBase+"/api/attachments/"+in["id"].(string), out["url"], at)
		case "module":
			assert.Equal(t, map[string]any{"id": in["lead_user_id"], "name": "Admin"}, out["lead"], at)
		case "page":
			assert.Equal(t, publicBase+"/p/HOK/pages/"+in["id"].(string), out["url"], at)
		case "project":
			assert.Equal(t, in["archived_at"] != nil, out["archived"], at)
			distinct[fmt.Sprintf("project archived %v", out["archived"])] = true
		case events.ItemDeleted:
			assert.Equal(t, e.keyOf(in["id"].(string)), out["key"], at)
			distinct["item.deleted "+out["reason"].(string)] = true
		}
	}
	for _, typ := range webhooks.EventTypesV1 {
		if typ != events.ProjectResync { // its one value: TestMalformedPayloadsAreSkippedPublic
			assert.True(t, compared[typ], typ)
		}
	}
	for k, ok := range pinned {
		assert.True(t, ok, "%s was never in a stored payload", k)
	}
	for _, d := range []string{"relation.created from_item_id to_item_id", "module start_date target_date", "cycle.created start_date end_date",
		"item start_date due_date", "item created_at updated_at", "item cycle_id parent_id", "comment created_at edited_at", "comment id item_id",
		"attachment id item_id", "comment.deleted id item_id", "attachment.deleted id item_id", "comment requester", "comment to_requester",
		"project archived true", "project archived false", "item.deleted archived", "item.deleted deleted"} {
		assert.True(t, distinct[d], "the scenario never had %s", d)
	}
}

func idsOf(refs any) []any {
	out := []any{}
	for _, r := range refs.([]any) {
		out = append(out, r.(map[string]any)["id"])
	}
	return out
}

// keyOf is an item's key, also of a deleted one.
func (e *hookEnv) keyOf(id string) (key string) {
	e.T.Helper()
	require.NoError(e.T, e.Pool.QueryRow(e.T.Context(), `SELECT p.key || '-' || w.number FROM work_items w JOIN projects p ON p.id = w.project_id WHERE w.id = $1`, id).Scan(&key))
	return key
}

func TestRequesterPIIFuzz(t *testing.T) {
	e := newHookEnv(t)
	hook := uuid.New()
	intake := e.everyMutation()
	evs := e.Events()
	var stored bytes.Buffer
	sent := map[string]int{}
	for _, ev := range evs {
		stored.Write(ev.Payload)
		body, out, err := webhooks.Build(t.Context(), dbq.New(e.Pool), publicBase, hook, nil, ev)
		require.NoError(t, err)
		if out != webhooks.Send {
			continue
		}
		sent[ev.Type]++
		for _, bad := range forbidden {
			assert.NotContains(t, string(body), bad, "%s seq %d", ev.Type, ev.Seq)
		}
		for _, id := range intake {
			assert.NotContains(t, string(body), id.String(), "%s seq %d names an Intake item", ev.Type, ev.Seq)
		}
	}
	// The scenario really put the strings into the log, and really sent things.
	for _, bad := range []string{piiName, piiEmail, "CATATAN-SELESAI"} {
		assert.Contains(t, stored.String(), bad)
	}
	for _, typ := range webhooks.EventTypesV1 {
		if !strings.HasPrefix(typ, "page.") && typ != events.ProjectResync {
			assert.Positive(t, sent[typ], typ)
		}
	}
	// One relation was removed on the board and one on an Intake item.
	assert.Equal(t, 1, sent[events.RelationDeleted])
	assert.Equal(t, 1, sent[events.RelationCreated])
}

// A key the payload structs do not name never passes, wherever it appears.
func TestPublicUnknownKeysNeverPass(t *testing.T) {
	e := newHookEnv(t)
	e.everyMutation()
	const leak = "BOCOR-KUNCI-BARU"
	var inject func(v any) any
	inject = func(v any) any {
		switch v := v.(type) {
		case map[string]any:
			for k, x := range v {
				v[k] = inject(x)
			}
			v["kunci_baru"] = leak
			v["email"] = leak
			v["body"] = leak
			v["requester_name"] = leak
		case []any:
			for i, x := range v {
				v[i] = inject(x)
			}
		}
		return v
	}
	tried := map[string]bool{}
	for _, ev := range slices.Concat(e.Events(), e.pageEvents()) {
		var v any
		require.NoError(t, json.Unmarshal(ev.Payload, &v))
		ev.Payload, _ = json.Marshal(inject(v))
		body, out, err := webhooks.Build(t.Context(), dbq.New(e.Pool), publicBase, uuid.New(), nil, ev)
		require.NoError(t, err)
		if out == webhooks.Send {
			tried[ev.Type] = true
			assert.NotContains(t, string(body), leak, ev.Type)
			assert.NotContains(t, string(body), "kunci_baru", ev.Type)
		}
	}
	for _, typ := range webhooks.EventTypesV1 {
		if typ != events.ProjectResync { // below: the scenario has no bulk change
			assert.True(t, tried[typ], typ)
		}
	}
	m := e.build(uuid.New(), nil, e.event(events.ProjectResync, `{"reason":"cycle_deleted","items":120,"kunci_baru":"`+leak+`"}`))
	assert.Equal(t, map[string]any{"reason": "cycle_deleted"}, m["data"])
}

// event is an unstored event of the test project, acted by the admin.
func (e *hookEnv) event(typ, payload string) events.Event {
	return events.Event{ProjectID: e.P.ID, Seq: 7, Type: typ, ActorUserID: &e.UID, ActorKind: events.ActorMember,
		Payload: json.RawMessage(payload), CreatedAt: time.Now()}
}

func TestSkipRules(t *testing.T) {
	e := newHookEnv(t)
	hook := uuid.New()
	it := e.Create("Task")
	e.ok(http.StatusCreated, "POST", "/api/items/"+it.ID.String()+"/comments", `{"body":`+textDoc("halo")+`}`, e.C, nil)
	evs := e.Events()
	created, comment := apienv.OfType(evs, events.ItemCreated)[0], apienv.OfType(evs, events.CommentCreated)[0]

	// Selection.
	assert.NotNil(t, e.build(hook, nil, created))
	assert.NotNil(t, e.build(hook, []string{events.ItemCreated}, created))
	assert.Nil(t, e.build(hook, []string{events.CommentCreated}, created))

	// Types that are never forwarded, also when something stored a selection
	// with them.
	for _, typ := range []string{events.ActivityCreated, events.IntakeCreated, events.IntakeUpdated, events.IntakeDeleted,
		events.ViewCreated, events.ViewUpdated, events.ViewDeleted, events.ProjectMembersChanged, "page.purged", "webhook.ping"} {
		ev := created
		ev.Type = typ
		assert.Nil(t, e.build(hook, nil, ev), typ)
		assert.Nil(t, e.build(hook, []string{typ}, ev), typ)
	}

	// page.updated: only a new title or parent.
	page := func(fields string) events.Event {
		return e.event("page.updated", `{"id":"`+uuid.NewString()+`","project_id":"`+e.P.ID.String()+`","title":"x","parent_id":null`+fields+`}`)
	}
	for fields, want := range map[string]bool{`,"fields":["content"]`: false, `,"fields":["order"]`: false, `,"fields":[]`: false, ``: false,
		`,"fields":["title"]`: true, `,"fields":["parent","order"]`: true, `,"fields":["content","title"]`: true} {
		assert.Equal(t, want, e.build(hook, nil, page(fields)) != nil, fields)
	}

	// System comments: by their payload, and by their row for the delete.
	assert.NotNil(t, e.build(hook, nil, comment))
	sys := comment
	sys.Payload = json.RawMessage(strings.Replace(string(comment.Payload), `"member"`, `"system"`, 1))
	require.NotEqual(t, string(comment.Payload), string(sys.Payload))
	assert.Nil(t, e.build(hook, nil, sys))
	del := e.event(events.CommentDeleted, fmt.Sprintf(`{"id":%q,"item_id":%q}`, comment.EntityID, it.ID))
	assert.NotNil(t, e.build(hook, nil, del))
	e.Exec(`UPDATE comments SET kind = 'system' WHERE id = $1`, comment.EntityID)
	assert.Nil(t, e.build(hook, nil, del))
	e.Exec(`UPDATE comments SET kind = 'member' WHERE id = $1`, comment.EntityID)

	// Comments, attachments and relations follow the item's place now.
	other := e.Create("Lain")
	var rel struct{ Relation struct{ ID uuid.UUID } }
	e.ok(http.StatusCreated, "POST", "/api/items/"+other.ID.String()+"/relations", fmt.Sprintf(`{"kind":"blocks","item_id":%q}`, it.ID), e.C, &rel)
	e.ok(http.StatusNoContent, "DELETE", "/api/relations/"+rel.Relation.ID.String(), "", e.C, nil)
	evs = e.Events()
	about := []events.Event{comment, del,
		apienv.OfType(evs, events.RelationCreated)[0], apienv.OfType(evs, events.RelationDeleted)[0],
		e.event(events.AttachmentCreated, fmt.Sprintf(`{"attachment":{"id":%q,"item_id":%q,"file_name":"a.txt","content_type":"text/plain","size_bytes":3},"attachment_count":1}`, uuid.New(), it.ID)),
		e.event(events.AttachmentDeleted, fmt.Sprintf(`{"id":%q,"item_id":%q,"attachment_count":0}`, uuid.New(), it.ID)),
	}
	check := func(want bool, when string) {
		t.Helper()
		for _, ev := range about {
			assert.Equal(t, want, e.build(hook, nil, ev) != nil, "%s: %s", when, ev.Type)
		}
	}
	check(true, "on the board")
	declined := `, intake_declined_at = now()`
	for _, state := range []string{"pending", "snoozed", "declined"} {
		set := `UPDATE work_items SET intake_state = $2`
		if state == "declined" {
			set += declined
		}
		e.Exec(set+` WHERE id = $1`, it.ID, state)
		check(false, state)
		e.Exec(`UPDATE work_items SET deleted_at = now() WHERE id = $1`, it.ID)
		check(false, "deleted while "+state)
		e.Exec(`UPDATE work_items SET deleted_at = NULL WHERE id = $1`, it.ID)
	}
	e.Exec(`UPDATE work_items SET intake_state = 'accepted' WHERE id = $1`, it.ID)
	check(true, "accepted")
	e.Exec(`UPDATE work_items SET deleted_at = now() WHERE id = $1`, it.ID)
	check(true, "deleted on the board")

	// relation.deleted of a Fase 2 image names only the relation: its items
	// are unknown, and one may be in Intake.
	old := about[3]
	old.Payload = json.RawMessage(fmt.Sprintf(`{"id":%q}`, old.EntityID))
	_, out, err := webhooks.Build(t.Context(), dbq.New(e.Pool), publicBase, hook, nil, old)
	require.NoError(t, err)
	assert.Equal(t, webhooks.Unreadable, out)

	// An item of another project: nothing about it is sent.
	p2 := e.Project(e.C, "LAIN", true)
	e.Exec(`UPDATE work_items SET deleted_at = NULL, project_id = $2 WHERE id = $1`, it.ID, p2.ID)
	check(false, "another project")
	moved := created
	moved.Payload = json.RawMessage(strings.Replace(string(created.Payload), e.P.ID.String(), p2.ID.String(), 1))
	_, out, err = webhooks.Build(t.Context(), dbq.New(e.Pool), publicBase, hook, nil, moved)
	require.NoError(t, err)
	assert.Equal(t, webhooks.Unreadable, out, "a payload of another project")
}

// One bad event never stops the queue: it is skipped, with a log line that
// names the event but none of its content.
func TestMalformedPayloadsAreSkippedPublic(t *testing.T) {
	e := newHookEnv(t)
	e.everyMutation()
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	seen := map[string]events.Event{}
	for _, ev := range slices.Concat(e.Events(), e.pageEvents(), []events.Event{e.event(events.ProjectResync, `{"reason":"x"}`)}) {
		if slices.Contains(webhooks.EventTypesV1, ev.Type) {
			if _, ok := seen[ev.Type]; !ok {
				seen[ev.Type] = ev
			}
		}
	}
	require.Len(t, seen, len(webhooks.EventTypesV1))
	for typ, ev := range seen {
		for _, bad := range []string{``, `null`, `[]`, `"RAHASIA"`, `12345`, `{"id":12345,"item":"RAHASIA","statuses":"RAHASIA","attachment":[],"reason":{"a":1},"name":7}`, `{`,
			`{"id":"RAHASIA-bukan-uuid","statuses":[{"id":"RAHASIA"}],"attachment":{"id":"RAHASIA"},"reason":["RAHASIA"]}`} {
			logs.Reset()
			ev.Payload = json.RawMessage(bad)
			body, out, err := webhooks.Build(t.Context(), dbq.New(e.Pool), publicBase, uuid.New(), nil, ev)
			require.NoError(t, err, "%s %s", typ, bad)
			require.Equal(t, webhooks.Unreadable, out, "%s %s: %s", typ, bad, body)
			assert.Contains(t, logs.String(), "type="+typ, bad)
			assert.Contains(t, logs.String(), fmt.Sprintf("seq=%d", ev.Seq))
			assert.NotContains(t, logs.String(), "RAHASIA")
			assert.NotContains(t, logs.String(), "12345")
		}
	}

	// Nor does a panic in here reach the worker.
	logs.Reset()
	assert.NotPanics(t, func() {
		_, out, err := webhooks.Build(t.Context(), nil, publicBase, uuid.New(), nil, seen[events.ItemCreated])
		assert.NoError(t, err)
		assert.Equal(t, webhooks.Unreadable, out)
	})
	assert.Contains(t, logs.String(), "level=ERROR")
	assert.Contains(t, logs.String(), "type=item.created")

	// A database failure is no bad event: it is returned, to be retried.
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, out, err := webhooks.Build(ctx, dbq.New(e.Pool), publicBase, uuid.New(), nil, seen[events.ItemCreated])
	assert.ErrorIs(t, err, context.Canceled)
	assert.Equal(t, webhooks.Skip, out)

	// An older, smaller item payload is not malformed: what it lacks is null.
	it := e.Create("Lama")
	old := e.event(events.ItemUpdated, fmt.Sprintf(`{"id":%q,"project_id":%q,"number":3,"key":"HOK-3","type":"task","title":"Lama","status_id":%q,"priority":"none","version":2,"created_at":"2026-01-02T03:04:05Z","updated_at":"2026-01-02T03:04:05Z"}`,
		it.ID, e.P.ID, e.Status("done")))
	item := dig(t, e.build(uuid.New(), nil, old), "data", "item").(map[string]any)
	assert.Nil(t, item["due_date"])
	assert.Nil(t, item["estimate_points"])
	assert.Equal(t, []any{}, item["assignees"])
	assert.Equal(t, []any{}, item["module_ids"])
	assert.Equal(t, false, item["has_requester"])
	// item.deleted without a reason means deleted (before Fase 2).
	d := dig(t, e.build(uuid.New(), nil, e.event(events.ItemDeleted, fmt.Sprintf(`{"id":%q}`, it.ID))), "data")
	assert.Equal(t, map[string]any{"id": it.ID.String(), "key": it.Key, "reason": "deleted"}, d)
	// Imports do not say why; the receiver is told it was one. Any other
	// resync still tells it to fetch everything again, without a reason.
	for payload, reason := range map[string]any{`{"imported_items":12}`: "import", `{}`: nil, `{"reason":""}`: nil,
		`{"reason":"Zulkarnain Xq7 <rahasia+x7@contoh.id>"}`: nil, `{"reason":"cycle_deleted"}`: "cycle_deleted"} {
		d = dig(t, e.build(uuid.New(), nil, e.event(events.ProjectResync, payload)), "data")
		assert.Equal(t, map[string]any{"reason": reason}, d, payload)
	}
}

// What happened to an item while it was in Intake is never sent, however late
// the delivery: triage is internal (G44), and its comments name the requester.
func TestIntakePeriodEventsNeverSent(t *testing.T) {
	e := newHookEnv(t)
	hook := uuid.New()
	board := e.Create("Di papan")
	type ref struct{ ID uuid.UUID }
	comment := func(id uuid.UUID, text string) (c ref) {
		e.ok(http.StatusCreated, "POST", "/api/items/"+id.String()+"/comments", `{"body":`+textDoc(text)+`}`, e.C, &c)
		return c
	}
	attach := func(id uuid.UUID, name string) {
		rec := e.Do("POST", "/api/items/"+id.String()+"/attachments", "isi", e.C, "X-File-Name", name, "Content-Type", "application/octet-stream")
		require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	}
	relation := func(source uuid.UUID, payload string) events.Event {
		return e.event(events.RelationCreated, fmt.Sprintf(`{"id":%q,"project_id":%q,"kind":"duplicate_of",%s}`, source, e.P.ID, payload))
	}
	accept := func(id uuid.UUID) {
		e.ok(http.StatusOK, "POST", "/api/items/"+id.String()+"/intake/accept", fmt.Sprintf(`{"status_id":%q}`, e.Status("unstarted")), e.C, nil)
	}
	for name, before := range map[string][]string{
		"pending":  {},
		"snoozed":  {"/intake/snooze", `{"until":"` + time.Now().AddDate(0, 0, 20).Format(time.DateOnly) + `"}`},
		"declined": {"/intake/decline", `{"reason":"Dari ` + piiName + `","notify_requester":false}`, "/intake/reopen", `{}`},
	} {
		t.Run(name, func(t *testing.T) {
			from := e.seq()
			id := e.CreateIn(e.P, `{"title":"Permintaan","intake":true,"requester_name":"`+piiName+`","requester_email":"`+piiEmail+`"}`).ID
			c := comment(id, "Kata "+piiName)
			attach(id, piiName+".txt")
			for i := 0; i < len(before); i += 2 {
				e.ok(http.StatusOK, "POST", "/api/items/"+id.String()+before[i], before[i+1], e.C, nil)
			}
			old := []events.Event{
				relation(uuid.New(), fmt.Sprintf(`"from_item_id":%q,"to_item_id":%q`, id, board.ID)),
				relation(uuid.New(), fmt.Sprintf(`"from_item_id":%q,"to_item_id":%q`, board.ID, id)),
			}
			removed := e.event(events.RelationDeleted, fmt.Sprintf(`{"id":%q,"from_item_id":%q,"to_item_id":%q}`, uuid.New(), board.ID, id))
			old = append(old, removed)
			for _, ev := range e.Events() {
				if ev.Seq > from {
					old = append(old, ev)
				}
			}
			require.Len(t, apienv.OfType(old, events.AttachmentCreated), 1)
			require.NotEmpty(t, apienv.OfType(old, events.CommentCreated))
			for i := range old[:3] { // not from the log: timed by it
				require.NoError(t, e.Pool.QueryRow(t.Context(), `SELECT now()`).Scan(&old[i].CreatedAt))
			}
			last := e.seq()
			accept(id)
			for _, ev := range old {
				assert.Nil(t, e.build(hook, nil, ev), ev.Type)
			}

			// The accept itself is sent: the first the receiver hears of it.
			var created []events.Event
			for _, ev := range apienv.OfType(e.Events(), events.ItemCreated) {
				if ev.Seq > last {
					created = append(created, ev)
				}
			}
			require.Len(t, created, 1)
			assert.NotNil(t, e.build(hook, nil, created[0]))
			// So is what happens next, but not a triage comment that is only
			// edited now: its text is of the Intake period.
			comment(id, "Sudah di papan")
			attach(id, "baru.txt")
			e.ok(http.StatusOK, "PATCH", "/api/comments/"+c.ID.String(), `{"body":`+textDoc("Tetap soal "+piiName)+`}`, e.C, nil)
			evs := e.Events()
			tail := func(typ string) map[string]any {
				l := apienv.OfType(evs, typ)
				require.Greater(t, l[len(l)-1].Seq, created[0].Seq)
				return e.build(hook, nil, l[len(l)-1])
			}
			assert.NotNil(t, tail(events.CommentCreated))
			assert.NotNil(t, tail(events.AttachmentCreated))
			assert.Nil(t, tail(events.CommentUpdated))

			// created_at is when a transaction began. An accept that began
			// first but waited for the project while a comment was written is
			// the later one: the seqs say so.
			triage := apienv.OfType(old, events.CommentCreated)[0]
			e.Exec(`UPDATE activities SET created_at = $2::timestamptz - interval '1 second' WHERE item_id = $1 AND kind = 'intake_accepted'`, id, triage.CreatedAt)
			e.Exec(`UPDATE project_events SET created_at = $3::timestamptz - interval '1 second' WHERE project_id = $1 AND seq = $2`, e.P.ID, created[0].Seq, triage.CreatedAt)
			assert.Nil(t, e.build(hook, nil, triage), "accept waited for the comment")
			// Its edit comes after the accept by seq; the comment's own time
			// cannot tell, so edits of comments from that minute stay back.
			edited := apienv.OfType(e.Events(), events.CommentUpdated)
			assert.Nil(t, e.build(hook, nil, edited[len(edited)-1]), "an edit of that comment")
			// A comment written later than that is forwarded when edited.
			e.Exec(`UPDATE activities SET created_at = $2::timestamptz - interval '61 seconds' WHERE item_id = $1 AND kind = 'intake_accepted'`, id, triage.CreatedAt)
			assert.NotNil(t, e.build(hook, nil, edited[len(edited)-1]), "an edit of a board comment")
		})
	}
}

func TestActorFromKindAndVia(t *testing.T) {
	e := newHookEnv(t)
	tok := testutil.InsertAPIToken(t, e.Pool, e.UID, testutil.TokenOpts{})
	it := e.Create("Task")
	require.Equal(t, http.StatusOK, e.DoToken("PATCH", "/api/items/"+it.ID.String(), `{"title":"Lewat token"}`, tok).Code)
	upd := apienv.OfType(e.Events(), events.ItemUpdated)
	ev := upd[len(upd)-1]
	actor := func(ev events.Event) any { return dig(t, e.build(uuid.New(), nil, ev), "actor") }
	member := map[string]any{"type": "member", "id": e.UID.String(), "name": "Admin"}

	assert.Equal(t, map[string]any{"type": "member", "id": e.UID.String(), "name": "Admin", "via": "api"}, actor(ev))
	ev.ActorVia = ""
	assert.Equal(t, member, actor(ev))
	ev.ActorUserID, ev.ActorKind = nil, events.ActorRequester
	assert.Equal(t, map[string]any{"type": "requester"}, actor(ev))
	ev.ActorKind = events.ActorSystem
	assert.Equal(t, map[string]any{"type": "system"}, actor(ev))

	// Rows of before 0031, as LoadSince reads them.
	e.Exec(`UPDATE project_events SET actor_kind = NULL, actor_via = NULL`)
	upd = apienv.OfType(e.Events(), events.ItemUpdated)
	assert.Equal(t, member, actor(upd[0]))
	e.Exec(`UPDATE project_events SET actor_user_id = NULL`)
	assert.Equal(t, map[string]any{"type": "system"}, actor(apienv.OfType(e.Events(), events.ItemUpdated)[0]))
	// Never a name for a kind that has none, whatever the row says.
	ev.ActorUserID, ev.ActorKind, ev.ActorVia = &e.UID, events.ActorRequester, events.ViaAPI
	assert.Equal(t, map[string]any{"type": "requester"}, actor(ev))
}

func TestNamesLookedUpDeletedNull(t *testing.T) {
	e := newHookEnv(t)
	hook := uuid.New()
	var label struct{ ID uuid.UUID }
	e.ok(http.StatusCreated, "POST", "/api/projects/"+e.P.ID.String()+"/labels", `{"name":"lama","color":"#112233"}`, e.C, &label)
	it := e.CreateIn(e.P, fmt.Sprintf(`{"title":"Judul saat itu","label_ids":[%q],"assignee_ids":[%q]}`, label.ID, e.UID))
	ev := apienv.OfType(e.Events(), events.ItemCreated)[0]

	m := e.build(hook, nil, ev)
	assert.Equal(t, "pm.webhook.v1", m["schema"])
	assert.Equal(t, "item.created", m["type"])
	assert.EqualValues(t, ev.Seq, m["seq"])
	assert.Equal(t, webhooks.DeliveryID(hook, ev), m["id"])
	assert.Equal(t, ev.CreatedAt.UTC().Format(time.RFC3339Nano), m["occurred_at"])
	assert.Equal(t, map[string]any{"id": e.P.ID.String(), "key": "HOK", "name": "Proyek HOK"}, m["project"])
	assert.Equal(t, publicBase+"/p/HOK?item="+it.Key, dig(t, m, "data", "item", "url"))

	// Later changes: names are the current ones, the rest is of the event.
	e.ok(http.StatusOK, "PATCH", "/api/items/"+it.ID.String(), `{"title":"Judul masa depan","priority":"urgent"}`, e.C, nil)
	e.Exec(`UPDATE labels SET name = 'baru' WHERE id = $1`, label.ID)
	e.Exec(`UPDATE users SET name = 'Admin Baru' WHERE id = $1`, e.UID)
	item := dig(t, e.build(hook, nil, ev), "data", "item").(map[string]any)
	assert.Equal(t, "Judul saat itu", item["title"])
	assert.Equal(t, "none", item["priority"])
	assert.Equal(t, []any{map[string]any{"id": label.ID.String(), "name": "baru"}}, item["labels"])
	assert.Equal(t, []any{map[string]any{"id": e.UID.String(), "name": "Admin Baru"}}, item["assignees"])

	// Deleted since: id without a name.
	var payload items.DTO
	require.NoError(t, json.Unmarshal(ev.Payload, &payload))
	gone := uuid.New()
	ev.Payload = json.RawMessage(strings.ReplaceAll(string(ev.Payload), payload.StatusID.String(), gone.String()))
	e.Exec(`DELETE FROM work_item_labels WHERE label_id = $1`, label.ID)
	e.Exec(`DELETE FROM labels WHERE id = $1`, label.ID)
	item = dig(t, e.build(hook, nil, ev), "data", "item").(map[string]any)
	assert.Equal(t, map[string]any{"id": gone.String(), "name": nil, "category": nil}, item["status"])
	assert.Equal(t, []any{map[string]any{"id": label.ID.String(), "name": nil}}, item["labels"])

	// A status or label of another project is a deleted one here: no name of
	// a private project leaks through an id.
	p2 := e.Project(e.C, "LAIN", true)
	ev.Payload = json.RawMessage(strings.ReplaceAll(string(ev.Payload), gone.String(), e.StatusIn(p2.ID, "done").String()))
	assert.Nil(t, dig(t, e.build(hook, nil, ev), "data", "item", "status", "name"))
}

func TestCommentBodyTruncatedOnRuneBoundary(t *testing.T) {
	e := newHookEnv(t)
	it := e.Create("Task")
	post := func(text string) map[string]any {
		e.ok(http.StatusCreated, "POST", "/api/items/"+it.ID.String()+"/comments", `{"body":`+textDoc(text)+`}`, e.C, nil)
		evs := apienv.OfType(e.Events(), events.CommentCreated)
		return dig(t, e.build(uuid.New(), nil, evs[len(evs)-1]), "data", "comment").(map[string]any)
	}
	const limit = 16 << 10
	long := "x" + strings.Repeat("é", 10<<10) // 20 KiB + 1: the cut falls inside an é
	c := post(long)
	body := c["body_text"].(string)
	assert.LessOrEqual(t, len(body), limit)
	assert.Equal(t, limit-1, len(body))
	assert.True(t, utf8.ValidString(body))
	assert.True(t, strings.HasPrefix(long, body))
	assert.NotContains(t, body, "�")
	assert.Equal(t, true, c["body_truncated"])
	assert.Equal(t, it.Key, c["item_key"])

	exact := strings.Repeat("a", limit)
	c = post(exact)
	assert.Equal(t, exact, c["body_text"])
	assert.Equal(t, false, c["body_truncated"])
}

func TestBuildPingAndGapPublic(t *testing.T) {
	e := newHookEnv(t)
	hook, ping := uuid.New(), uuid.New()
	at := time.Now()
	decode := func(b []byte, err error) (m map[string]any) {
		require.NoError(t, err)
		require.NoError(t, json.Unmarshal(b, &m))
		return m
	}
	m := decode(webhooks.BuildPing(t.Context(), dbq.New(e.Pool), hook, e.P.ID, ping, at))
	assert.Equal(t, webhooks.PingDeliveryID(hook, ping), m["id"])
	assert.Equal(t, "webhook.ping", m["type"])
	assert.Nil(t, m["seq"])
	assert.Contains(t, m, "seq")
	assert.Equal(t, map[string]any{"message": "pong"}, m["data"])
	assert.Equal(t, map[string]any{"type": "system"}, m["actor"])
	assert.Equal(t, at.UTC().Format(time.RFC3339Nano), m["occurred_at"])

	m = decode(webhooks.BuildGap(t.Context(), dbq.New(e.Pool), hook, e.P.ID, 5, 9, "restore", at))
	assert.Equal(t, webhooks.GapDeliveryID(hook, 9), m["id"])
	assert.Equal(t, "webhook.gap", m["type"])
	assert.EqualValues(t, 9, m["seq"])
	assert.Equal(t, map[string]any{"from_seq": 5.0, "to_seq": 9.0, "reason": "restore"}, m["data"])
}
