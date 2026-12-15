package stakeholders_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
)

type entry struct {
	ID    uuid.UUID `json:"id"`
	Name  string    `json:"name"`
	Email string    `json:"email"`
}

func setup(t *testing.T) (*apienv.Env, *http.Cookie) {
	t.Helper()
	e := apienv.New(t, "STK", nil)
	e.User("m@x.test", "Anggota", "member")
	return e, e.Login("m@x.test")
}

func list(t *testing.T, e *apienv.Env, c *http.Cookie) []entry {
	t.Helper()
	rec := e.Do("GET", "/api/stakeholders", "", c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	var out []entry
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out
}

func add(t *testing.T, e *apienv.Env, name, email string) entry {
	t.Helper()
	b, _ := json.Marshal(map[string]string{"name": name, "email": email})
	rec := e.Do("POST", "/api/stakeholders", string(b), e.C)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var out entry
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out
}

func TestAdminAddsEditsDeletes(t *testing.T) {
	e, member := setup(t)
	assert.Equal(t, []entry{}, list(t, e, e.C), "an empty list is [], not null")

	sari := add(t, e, "  Sari Dewi ", " Sari@Kantor.ID ")
	assert.Equal(t, "Sari Dewi", sari.Name)
	assert.Equal(t, "sari@kantor.id", sari.Email)
	budi := add(t, e, "budi", "budi@kantor.id")
	assert.Equal(t, []entry{budi, sari}, list(t, e, member), "ordered by name, case ignored; a member reads it")

	rec := e.Do("PATCH", "/api/stakeholders/"+sari.ID.String(), `{"name":"Sari D.","email":"SARI.D@kantor.id"}`, e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, []entry{budi, {sari.ID, "Sari D.", "sari.d@kantor.id"}}, list(t, e, e.C))

	// Saving an entry with its own email again is not a duplicate.
	rec = e.Do("PATCH", "/api/stakeholders/"+budi.ID.String(), `{"name":"Budi","email":"BUDI@kantor.id"}`, e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())

	rec = e.Do("DELETE", "/api/stakeholders/"+budi.ID.String(), "", e.C)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	assert.Len(t, list(t, e, e.C), 1)
	for _, method := range []string{"PATCH", "DELETE"} {
		body := ""
		if method == "PATCH" {
			body = `{"name":"x","email":"x@y.id"}`
		}
		for _, id := range []string{budi.ID.String(), "bukan-uuid"} {
			rec = e.Do(method, "/api/stakeholders/"+id, body, e.C)
			assert.Equal(t, 404, rec.Code, "%s %s", method, id)
			assert.Equal(t, "stakeholder_not_found", apienv.ErrOf(t, rec).Code)
		}
	}
}

func TestValidationAndUniqueEmail(t *testing.T) {
	e, _ := setup(t)
	sari := add(t, e, "Sari", "sari@kantor.id")
	budi := add(t, e, "Budi", "budi@kantor.id")
	for _, c := range []struct {
		body   string
		status int
		code   string
	}{
		{`{"name":"","email":"a@b.id"}`, 422, "invalid_name"},
		{`{"name":"   ","email":"a@b.id"}`, 422, "invalid_name"},
		{`{"name":"` + strings.Repeat("a", 101) + `","email":"a@b.id"}`, 422, "invalid_name"},
		{`{"name":"a\u0000b","email":"a@b.id"}`, 422, "invalid_name"},
		{`{"name":"A","email":""}`, 422, "invalid_email"},
		{`{"name":"A","email":"bukan-email"}`, 422, "invalid_email"},
		{`{"name":"A","email":"A <a@b.id>"}`, 422, "invalid_email"},
		{`{"name":"A","email":"` + strings.Repeat("a", 250) + `@b.id"}`, 422, "invalid_email"},
		{`{"name":"A","email":"a@b.id","phone":"1"}`, 400, "invalid_json"},
		{`{"name":"A","email":"SARI@Kantor.id"}`, 409, "stakeholder_email_exists"},
	} {
		rec := e.Do("POST", "/api/stakeholders", c.body, e.C)
		assert.Equal(t, c.status, rec.Code, c.body)
		assert.Equal(t, c.code, apienv.ErrOf(t, rec).Code, c.body)
	}
	rec := e.Do("PATCH", "/api/stakeholders/"+budi.ID.String(), `{"name":"Budi","email":"Sari@kantor.id"}`, e.C)
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, []entry{budi, sari}, list(t, e, e.C))
}

func TestOnlyAdminsWrite(t *testing.T) {
	e, member := setup(t)
	sari := add(t, e, "Sari", "sari@kantor.id")
	for _, c := range [][3]string{
		{"POST", "/api/stakeholders", `{"name":"X","email":"x@y.id"}`},
		{"PATCH", "/api/stakeholders/" + sari.ID.String(), `{"name":"X","email":"x@y.id"}`},
		{"DELETE", "/api/stakeholders/" + sari.ID.String(), ""},
	} {
		rec := e.Do(c[0], c[1], c[2], member)
		assert.Equal(t, 403, rec.Code, c[0])
		assert.Equal(t, "forbidden", apienv.ErrOf(t, rec).Code, c[0])
		rec = e.Do(c[0], c[1], c[2], nil)
		assert.Equal(t, 401, rec.Code, c[0])
		rec = e.Do(c[0], c[1], c[2], e.C, "Origin", "https://jahat.example")
		assert.Equal(t, 403, rec.Code, "cross-origin %s", c[0])
	}
	assert.Equal(t, []entry{sari}, list(t, e, e.C))
}

func TestNeverForOutsiders(t *testing.T) {
	e, member := setup(t)
	add(t, e, "Sari", "sari@kantor.id")

	assert.Equal(t, 401, e.Do("GET", "/api/stakeholders", "", nil).Code)

	// No API token reaches it, an admin's included.
	for _, scope := range []string{"read", "write"} {
		raw := testutil.InsertAPIToken(t, e.Pool, e.UID, testutil.TokenOpts{Scope: scope})
		for _, c := range [][3]string{
			{"GET", "/api/stakeholders", ""},
			{"POST", "/api/stakeholders", `{"name":"X","email":"x@y.id"}`},
		} {
			rec := e.DoToken(c[0], c[1], c[2], raw)
			assert.Equal(t, 403, rec.Code, "%s token %s", scope, c[0])
			want := "token_not_allowed"
			if scope == "read" && c[0] != "GET" {
				want = "token_read_only" // the principal refuses the write before the route table
			}
			assert.Equal(t, want, apienv.ErrOf(t, rec).Code)
			assert.NotContains(t, rec.Body.String(), "sari@kantor.id")
		}
	}

	// A deactivated user's session reads nothing.
	var uid uuid.UUID
	require.NoError(t, e.Pool.QueryRow(t.Context(), `SELECT id FROM users WHERE email='m@x.test'`).Scan(&uid))
	rec := e.Do("DELETE", "/api/users/"+uid.String(), "", e.C)
	require.Less(t, rec.Code, 300, rec.Body.String())
	rec = e.Do("GET", "/api/stakeholders", "", member)
	assert.Equal(t, 401, rec.Code)
	assert.NotContains(t, rec.Body.String(), "sari@kantor.id")
	// Even with a session row that survived the deactivation.
	_, err := e.Pool.Exec(t.Context(), `UPDATE users SET deactivated_at = NULL WHERE id = $1`, uid)
	require.NoError(t, err)
	member = e.Login("m@x.test")
	_, err = e.Pool.Exec(t.Context(), `UPDATE users SET deactivated_at = now() WHERE id = $1`, uid)
	require.NoError(t, err)
	assert.Equal(t, 401, e.Do("GET", "/api/stakeholders", "", member).Code)
}

// A task keeps its own copy of the requester.
func TestTasksKeepTheirCopy(t *testing.T) {
	e, _ := setup(t)
	sari := add(t, e, "Sari", "sari@kantor.id")
	task := e.CreateIn(e.P, `{"title":"x","requester_name":"Sari","requester_email":"sari@kantor.id"}`)

	rec := e.Do("PATCH", "/api/stakeholders/"+sari.ID.String(), `{"name":"Lain","email":"lain@kantor.id"}`, e.C)
	require.Equal(t, 200, rec.Code)
	got := e.Load(task.ID)
	require.NotNil(t, got.Requester)
	assert.Equal(t, "Sari", got.Requester.Name)
	assert.Equal(t, "sari@kantor.id", got.Requester.Email)
	assert.Equal(t, task.Version, got.Version)

	require.Equal(t, 204, e.Do("DELETE", "/api/stakeholders/"+sari.ID.String(), "", e.C).Code)
	got = e.Load(task.ID)
	require.NotNil(t, got.Requester)
	assert.Equal(t, "sari@kantor.id", got.Requester.Email)
}

// The public pages (requester, shared page) carry no stakeholder.
func TestPublicPagesNeverCarryTheList(t *testing.T) {
	e, _ := setup(t)
	add(t, e, "Rahasiawan", "rahasiawan@kantor.id")
	task := e.Awaiting("tunggu")
	var body string
	require.NoError(t, e.Pool.QueryRow(t.Context(),
		`SELECT text FROM email_outbox WHERE item_id = $1 ORDER BY created_at DESC LIMIT 1`, task.ID).Scan(&body))
	_, rest, ok := strings.Cut(body, apienv.BaseURL+"/r/")
	require.True(t, ok, body)
	link := strings.Fields(rest)[0]
	rec := e.Do("GET", "/api/r/"+link, "", nil)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.NotContains(t, rec.Body.String(), "ahasiawan")
}

func TestImport(t *testing.T) {
	e, member := setup(t)
	add(t, e, "Sari", "sari@kantor.id")
	body := `{"rows":[
		{"name":"Budi","email":" BUDI@kantor.id "},
		{"name":"Sari baru","email":"sari@kantor.id"},
		{"name":"Budi lagi","email":"budi@kantor.id"},
		{"name":"","email":"tanpa.nama@kantor.id"},
		{"name":"Rusak","email":"bukan-email"}]}`

	rec := e.Do("POST", "/api/stakeholders/import", body, member)
	assert.Equal(t, 403, rec.Code, "only admins import")

	rec = e.Do("POST", "/api/stakeholders/import", body, e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var out struct {
		Added    int   `json:"added"`
		Existing int   `json:"existing"`
		Invalid  []int `json:"invalid"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	assert.Equal(t, 2, out.Added)
	assert.Equal(t, 2, out.Existing, "one already listed, one twice in the file")
	assert.Equal(t, []int{5}, out.Invalid, "row numbers, from 1")
	got := list(t, e, e.C)
	require.Len(t, got, 3)
	assert.Equal(t, []string{"Budi", "Sari", "tanpa.nama"}, []string{got[0].Name, got[1].Name, got[2].Name}, "an existing entry keeps its name")

	many := `{"rows":[` + strings.Repeat(`{"name":"a","email":"a@b.id"},`, 1000) + `{"name":"a","email":"a@b.id"}]}`
	rec = e.Do("POST", "/api/stakeholders/import", many, e.C)
	assert.Equal(t, 422, rec.Code, "at most 1000 rows")
}
