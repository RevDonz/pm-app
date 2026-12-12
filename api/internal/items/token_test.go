package items_test

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
)

const msgRequesterData = "Data pemohon hanya bisa diubah lewat aplikasi."

func tokenSetup(t *testing.T) (*apienv.Env, uuid.UUID, string) {
	t.Helper()
	e := apienv.New(t, "TOK", nil)
	budi := e.User("budi@x.test", "Budi", "member")
	return e, budi, testutil.InsertAPIToken(t, e.Pool, budi, testutil.TokenOpts{})
}

func TestTokenCreateOrPatchWithRequesterFieldsForbidden(t *testing.T) {
	e, _, tok := tokenSetup(t)
	it := e.Create("Sudah ada")
	createPath := "/api/projects/" + e.P.ID.String() + "/items"
	patchPath := "/api/items/" + it.ID.String()
	items0 := e.Count(`SELECT count(*) FROM work_items`)
	version0 := e.Load(it.ID).Version
	for _, field := range []string{
		`"requester_email":null`, `"requester_email":""`, `"requester_email":"a@b.co"`,
		`"requester_name":"X"`, `"requester_name":null`,
	} {
		for _, c := range []struct{ method, path, body string }{
			{"POST", createPath, `{"title":"Baru",` + field + `}`},
			{"PATCH", patchPath, `{"title":"Ubah",` + field + `}`},
			{"PATCH", patchPath, `{` + field + `}`},
		} {
			rec := e.DoToken(c.method, c.path, c.body, tok)
			require.Equal(t, http.StatusForbidden, rec.Code, "%s %s: %s", c.method, c.body, rec.Body.String())
			assert.Equal(t, apienv.APIErr{Code: "token_not_allowed", Message: msgRequesterData}, apienv.ErrOf(t, rec), c.body)
		}
	}
	assert.Equal(t, items0, e.Count(`SELECT count(*) FROM work_items`), "no item created")
	assert.Equal(t, version0, e.Load(it.ID).Version, "no item changed")

	// The same bodies without the keys are served.
	rec := e.DoToken("POST", createPath, `{"title":"Baru"}`, tok)
	assert.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	rec = e.DoToken("PATCH", patchPath, `{"title":"Ubah"}`, tok)
	assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())

	// Sessions keep setting requester data.
	rec = e.Do("PATCH", patchPath, `{"requester_name":"Sari","requester_email":"sari@kantor.id"}`, e.C)
	assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
}

// G61 is decided after visibility: a hidden or missing item answers 404,
// never token_not_allowed, so the refusal is no existence oracle.
func TestTokenRequesterFieldsOnHiddenItemIs404(t *testing.T) {
	e, _, tok := tokenSetup(t)
	priv := e.Project(e.C, "PRV", true) // Budi is not a member
	hidden := e.CreateIn(priv, `{"title":"Rahasia"}`)
	for _, path := range []string{"/api/items/" + hidden.ID.String(), "/api/items/" + uuid.Must(uuid.NewV7()).String()} {
		rec := e.DoToken("PATCH", path, `{"requester_email":"a@b.co"}`, tok)
		assert.Equal(t, http.StatusNotFound, rec.Code, rec.Body.String())
	}
	for _, pid := range []uuid.UUID{priv.ID, uuid.Must(uuid.NewV7())} {
		rec := e.DoToken("POST", "/api/projects/"+pid.String()+"/items", `{"title":"x","requester_name":"X"}`, tok)
		assert.Equal(t, http.StatusNotFound, rec.Code, rec.Body.String())
	}
}

// Every activity a token can cause carries the label "{Name} (API)" (G36).
// The test drives every write route of server.TokenRoutes and requires each
// activity kind those routes can log, so a new write route or kind has to be
// added here.
func TestTokenActivityLabelSaysAPI(t *testing.T) {
	e, budi, tok := tokenSetup(t)
	project := "/api/projects/" + e.P.ID.String()
	used := map[string]bool{}
	id := func(rec *httptest.ResponseRecorder) uuid.UUID {
		t.Helper()
		var out struct{ ID uuid.UUID }
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
		require.NotEqual(t, uuid.Nil, out.ID, rec.Body.String())
		return out.ID
	}
	call := func(method, pattern, path, body string) *httptest.ResponseRecorder {
		t.Helper()
		used[method+" "+pattern] = true
		rec := e.DoToken(method, path, body, tok)
		require.Less(t, rec.Code, 300, "%s %s: %s", method, body, rec.Body.String())
		return rec
	}
	create := func(body string) uuid.UUID {
		t.Helper()
		return id(call("POST", "/api/projects/{id}/items", project+"/items", body))
	}
	patch := func(item uuid.UUID, body string) {
		t.Helper()
		call("PATCH", "/api/items/{id}", "/api/items/"+item.String(), body)
	}
	move := func(item uuid.UUID, category, extra string) {
		t.Helper()
		call("POST", "/api/items/{id}/move", "/api/items/"+item.String()+"/move", fmt.Sprintf(`{"status_id":%q%s}`, e.Status(category), extra))
	}
	var label, module uuid.UUID
	require.NoError(t, e.Pool.QueryRow(t.Context(), `INSERT INTO labels (id, project_id, name, color)
		VALUES (gen_random_uuid(), $1, 'uji', '#123456') RETURNING id`, e.P.ID).Scan(&label))
	require.NoError(t, e.Pool.QueryRow(t.Context(), `INSERT INTO modules (id, project_id, name, created_by)
		VALUES (gen_random_uuid(), $1, 'Modul', $2) RETURNING id`, e.P.ID, e.UID).Scan(&module))

	// Creation: a task, a sub-task (also with an assignee, whose notification
	// carries the label) and an intake request.
	task := create(`{"title":"Dari API"}`)
	sub := create(fmt.Sprintf(`{"title":"Sub-task","parent_id":%q,"assignee_ids":[%q]}`, task, e.UID))
	request := create(`{"title":"Permintaan","intake":true}`)
	for name, item := range map[string]uuid.UUID{"task": task, "sub-task": sub, "intake request": request} {
		acts := e.Activities(item)
		require.Len(t, acts, 1, name)
		assert.Equal(t, "created", acts[0].Kind, name)
		assert.Equal(t, "Budi (API)", *acts[0].ActorLabel, name)
	}

	patch(sub, `{"title":"Judul baru","type":"bug","priority":"high","start_date":"2026-12-01","due_date":"2026-12-20","estimate_points":3}`)
	patch(sub, fmt.Sprintf(`{"parent_id":null,"assignee_ids":[%q],"label_ids":[%q],"module_ids":[%q]}`, budi, label, module))
	patch(sub, `{"assignee_ids":[],"label_ids":[],"module_ids":[]}`)
	move(task, "started", "")
	withRequester := e.CreateIn(e.P, `{"title":"Ada pemohon","requester_email":"sari@kantor.id"}`)
	move(withRequester.ID, "done", `,"close_without_confirmation_reason":"selesai di telepon"`)
	call("POST", "/api/items/{id}/comments", "/api/items/"+task.String()+"/comments",
		`{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"dari skrip"}]}]}}`)
	rec := call("POST", "/api/items/{id}/relations", "/api/items/"+task.String()+"/relations",
		fmt.Sprintf(`{"item_id":%q,"kind":"blocks"}`, sub))
	var added struct {
		Relation struct{ ID uuid.UUID }
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &added))
	call("DELETE", "/api/relations/{id}", "/api/relations/"+added.Relation.ID.String(), "")

	for _, r := range server.TokenRoutes {
		if r.Scope == auth.ScopeWrite {
			assert.True(t, used[r.Method+" "+r.Pattern], "write route %s %s is not exercised here", r.Method, r.Pattern)
		}
	}
	labels := func(q string) map[string][]string { // kind -> the labels of Budi's rows
		t.Helper()
		rows, err := e.Pool.Query(t.Context(), q, budi)
		require.NoError(t, err)
		defer rows.Close()
		out := map[string][]string{}
		for rows.Next() {
			var kind, l string
			require.NoError(t, rows.Scan(&kind, &l))
			out[kind] = append(out[kind], l)
		}
		require.NoError(t, rows.Err())
		return out
	}
	byKind := labels(`SELECT kind, coalesce(actor_label, '') FROM activities WHERE actor_user_id = $1`)
	assert.ElementsMatch(t, []string{"created", "title_changed", "type_changed", "priority_changed", "start_changed", "due_changed",
		"estimate_changed", "parent_changed", "assignee_added", "assignee_removed", "label_added", "label_removed", "module_added",
		"module_removed", "status_changed", "closed_without_confirmation", "comment_added", "relation_added", "relation_removed"},
		slices.Collect(maps.Keys(byKind)), "every activity kind a token can cause")
	notified := labels(`SELECT kind, coalesce(actor_label, '') FROM notifications WHERE actor_user_id = $1`)
	assert.NotEmpty(t, notified)
	for what, m := range map[string]map[string][]string{"activity": byKind, "notification": notified} {
		for kind, ls := range m {
			for _, l := range ls {
				assert.Equal(t, "Budi (API)", l, "%s %s", what, kind)
			}
		}
	}

	// The comment itself is the owner's.
	var author string
	require.NoError(t, e.Pool.QueryRow(t.Context(), `SELECT author_label FROM comments WHERE item_id = $1`, task).Scan(&author))
	assert.Equal(t, "Budi", author, "a comment through a token is the owner's comment")

	// Every event but the admin's own names the owner, and a session of the
	// same user keeps the plain name.
	for _, ev := range e.Events() {
		if ev.ActorUserID != nil && *ev.ActorUserID != e.UID {
			assert.Equal(t, budi, *ev.ActorUserID, "event %s", ev.Type)
		}
	}
	rec = e.Do("POST", project+"/items", `{"title":"Dari aplikasi"}`, e.Login("budi@x.test"))
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	assert.Equal(t, "Budi", *apienv.LastActivity(e.Activities(id(rec))).ActorLabel)
}

// encoding/json matches field names case-insensitively, with Unicode
// folding (ſ U+017F folds to s, K U+212A to k): every spelling the decoder
// maps onto requester_name/requester_email is refused for a token, and served
// for a session exactly as before.
func TestTokenRequesterFieldCaseVariantsForbidden(t *testing.T) {
	e, _, tok := tokenSetup(t)
	it := e.Create("Sudah ada")
	createPath := "/api/projects/" + e.P.ID.String() + "/items"
	patchPath := "/api/items/" + it.ID.String()
	variants := []string{
		`"Requester_Email":"a@b.co"`, `"REQUESTER_NAME":"X"`, "\"requeſter_email\":\"a@b.co\"",
		`"Requester_Email":null`, "\"REQUEſTER_NAME\":\"\"",
	}
	items0 := e.Count(`SELECT count(*) FROM work_items`)
	version0 := e.Load(it.ID).Version
	for _, v := range variants {
		for _, c := range []struct{ method, path, body string }{
			{"POST", createPath, `{"title":"Baru",` + v + `}`},
			{"PATCH", patchPath, `{"title":"Ubah",` + v + `}`},
			{"PATCH", patchPath, `{` + v + `}`},
		} {
			rec := e.DoToken(c.method, c.path, c.body, tok)
			require.Equal(t, http.StatusForbidden, rec.Code, "%s %s: %s", c.method, c.body, rec.Body.String())
			assert.Equal(t, apienv.APIErr{Code: "token_not_allowed", Message: msgRequesterData}, apienv.ErrOf(t, rec), c.body)
		}
	}
	assert.Equal(t, items0, e.Count(`SELECT count(*) FROM work_items`))
	assert.Equal(t, version0, e.Load(it.ID).Version)

	// Sessions: the same spellings keep working as in Fase 2.
	rec := e.Do("POST", createPath, `{"title":"Sesi","Requester_Email":"sari@kantor.id","REQUESTER_NAME":"Sari"}`, e.C)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	rec = e.Do("PATCH", patchPath, "{\"requeſter_name\":\"Sari\",\"requester_email\":\"sari@kantor.id\"}", e.C)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Equal(t, 2, e.Count(`SELECT count(*) FROM work_items WHERE requester_email = 'sari@kantor.id'`))
}

// A create body is decoded once, the same way for every principal: what a
// session may send (data after the JSON value is ignored, as DecodeJSON
// does), a token may send too.
func TestTokenCreateDecodesLikeSession(t *testing.T) {
	e, _, tok := tokenSetup(t)
	path := "/api/projects/" + e.P.ID.String() + "/items"
	body := `{"title":"Ekor"} sisa`
	s := e.Do("POST", path, body, e.C)
	k := e.DoToken("POST", path, body, tok)
	assert.Equal(t, http.StatusCreated, s.Code, s.Body.String())
	assert.Equal(t, s.Code, k.Code, k.Body.String())
	// null from a session still means "no requester"
	n := e.Do("POST", path, `{"title":"Tanpa","requester_name":null,"requester_email":null}`, e.C)
	assert.Equal(t, http.StatusCreated, n.Code, n.Body.String())
	assert.Zero(t, e.Count(`SELECT count(*) FROM work_items WHERE requester_email IS NOT NULL`))
}
