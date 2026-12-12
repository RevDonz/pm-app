package items_test

import (
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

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

func TestTokenActivityLabelSaysAPI(t *testing.T) {
	e, budi, tok := tokenSetup(t)
	it := e.Create("Judul lama")
	rec := e.DoToken("PATCH", "/api/items/"+it.ID.String(), `{"title":"Judul baru"}`, tok)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	last := apienv.LastActivity(e.Activities(it.ID))
	require.NotNil(t, last.ActorLabel)
	assert.Equal(t, "Budi (API)", *last.ActorLabel)
	assert.Equal(t, budi, *last.ActorUserID)

	rec = e.DoToken("POST", "/api/items/"+it.ID.String()+"/comments",
		`{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"dari skrip"}]}]}}`, tok)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var label string
	require.NoError(t, e.Pool.QueryRow(t.Context(), `SELECT author_label FROM comments WHERE item_id = $1`, it.ID).Scan(&label))
	assert.Equal(t, "Budi", label, "a comment through a token is the owner's comment")
	assert.Equal(t, "Budi (API)", *apienv.LastActivity(e.Activities(it.ID)).ActorLabel)

	created := e.DoToken("POST", "/api/projects/"+e.P.ID.String()+"/items", `{"title":"Dari API"}`, tok)
	require.Equal(t, http.StatusCreated, created.Code)
	for _, ev := range e.Events() {
		if ev.ActorUserID != nil && *ev.ActorUserID != e.UID {
			assert.Equal(t, budi, *ev.ActorUserID, "event %s", ev.Type)
		}
	}
	var budiEvents int
	for _, ev := range e.Events() {
		if ev.ActorUserID != nil && *ev.ActorUserID == budi {
			budiEvents++
		}
	}
	assert.GreaterOrEqual(t, budiEvents, 3, "PATCH, comment and create are the owner's events")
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
