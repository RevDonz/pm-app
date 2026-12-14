package server_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/projects"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

// The hidden system project holds the general pages and is no project: no
// token reads or writes it as one, and it takes no task, webhook or import.
func TestSystemProjectIsNoProject(t *testing.T) {
	e := newTokenEnv(t)
	sys := projects.SystemID.String()
	refused := func(method, path string, rec interface{ Result() *http.Response }, status int, body, got string) {
		t.Helper()
		assert.Equal(t, http.StatusForbidden, status, "%s %s: %s", method, path, body)
		assert.Equal(t, "system_project", got, "%s %s", method, path)
	}

	// Every token route under a project, present and future: only the page
	// list takes the system project.
	raw := e.token(e.UID, testutil.TokenOpts{})
	checked := 0
	for _, tr := range server.TokenRoutes {
		if !strings.HasPrefix(tr.Pattern, "/api/projects/{id}/") || tr.Pattern == "/api/projects/{id}/pages" {
			continue
		}
		checked++
		path := strings.Replace(tr.Pattern, "{id}", sys, 1)
		rec := e.DoToken(tr.Method, path, `{"title":"x"}`, raw)
		refused(tr.Method, path, rec, rec.Code, rec.Body.String(), code(t, rec))
	}
	assert.GreaterOrEqual(t, checked, 6)

	rec := e.DoToken("GET", "/api/projects", "", raw)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.NotContains(t, rec.Body.String(), sys)

	// A session admin: no webhook and no import on it.
	for _, r := range [][3]string{
		{"GET", "/api/projects/" + sys + "/webhooks", ""},
		{"POST", "/api/projects/" + sys + "/webhooks", `{"url":"https://example.com/x"}`},
	} {
		rec := e.Do(r[0], r[1], r[2], e.C)
		refused(r[0], r[1], rec, rec.Code, rec.Body.String(), code(t, rec))
	}
	for _, src := range []string{"jira", "linear"} {
		path := "/api/projects/" + sys + "/import/" + src + "/preview"
		rec := e.Do("POST", path, "Summary\nx\n", e.C, "Content-Type", "text/csv")
		refused("POST", path, rec, rec.Code, rec.Body.String(), code(t, rec))
	}
	assert.Zero(t, e.Count(`SELECT count(*) FROM webhooks`))
	assert.Zero(t, e.Count(`SELECT count(*) FROM work_items WHERE project_id = $1`, projects.SystemID))

	// A token cannot be limited to it.
	rec = e.Do("POST", "/api/me/tokens", `{"name":"umum","scope":"read","project_ids":["`+sys+`"],"expires_in_days":30,"current_password":"rahasia123"}`, e.C)
	assert.Equal(t, http.StatusUnprocessableEntity, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_projects", code(t, rec))
}

// The public page links are anonymous: a token does not open them.
func TestPublicShareRejectsToken(t *testing.T) {
	e := newTokenEnv(t)
	page := e.page(e.P.ID, "Publik")
	rec := e.Do("POST", "/api/pages/"+page.String()+"/share", "", e.C)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	link := rec.Body.String()
	i := strings.Index(link, "/s/")
	require.Positive(t, i, link)
	share, _, _ := strings.Cut(link[i+len("/s/"):], `"`)

	raw := e.token(e.UID, testutil.TokenOpts{})
	for _, path := range []string{"/api/share/" + share, "/api/share/" + share + "/pages/" + uuid.NewString()} {
		rec := e.DoToken("GET", path, "", raw)
		assert.Equal(t, http.StatusForbidden, rec.Code, "%s: %s", path, rec.Body.String())
		assert.Equal(t, "token_not_allowed", code(t, rec), path)
	}
	rec = e.DoToken("GET", "/api/pages/"+page.String(), "", raw)
	require.Equal(t, http.StatusOK, rec.Code)
	assert.NotContains(t, rec.Body.String(), share, "a token never learns the public link")
}
