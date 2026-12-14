package server_test

import (
	"context"
	"net/http"
	"os"
	"sort"
	"testing"

	"github.com/getkin/kin-openapi/openapi3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/openapi"
	"pmapp/internal/openapi/gen/convert"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

func specYAML(t *testing.T) []byte {
	t.Helper()
	b, err := os.ReadFile("../openapi/openapi.yaml")
	require.NoError(t, err)
	return b
}

func loadSpec(t *testing.T) *openapi3.T {
	t.Helper()
	doc, err := openapi3.NewLoader().LoadFromData(specYAML(t))
	require.NoError(t, err)
	return doc
}

func TestSpecValid(t *testing.T) {
	require.NoError(t, loadSpec(t).Validate(context.Background()))
}

func TestJSONInSyncWithYAML(t *testing.T) {
	want, err := convert.ToJSON(specYAML(t))
	require.NoError(t, err)
	assert.Equal(t, string(want), string(openapi.JSON), "run: go generate ./internal/openapi")
}

// The document and the token route table list the same operations with the
// same scopes; the table's entries are registered routes
// (TestTableEntriesAreRegisteredRoutes).
func TestPathsEqualTokenTable(t *testing.T) {
	var documented, table []string
	for path, item := range loadSpec(t).Paths.Map() {
		for method, op := range item.Operations() {
			scope, _ := op.Extensions["x-pm-scope"].(string)
			documented = append(documented, method+" "+path+" "+scope)
		}
	}
	for _, r := range server.TokenRoutes {
		table = append(table, r.Method+" "+r.Pattern+" "+r.Scope)
	}
	sort.Strings(documented)
	sort.Strings(table)
	assert.Equal(t, table, documented)
}

func TestServeOpenAPIRequiresAuth(t *testing.T) {
	e := newTokenEnv(t)
	rec := e.Do("GET", "/api/openapi.json", "", nil)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	for name, rec := range map[string]func() (int, http.Header, string){
		"read token": func() (int, http.Header, string) {
			r := e.DoToken("GET", "/api/openapi.json", "", e.token(e.UID, testutil.TokenOpts{Scope: "read"}))
			return r.Code, r.Header(), r.Body.String()
		},
		"session": func() (int, http.Header, string) {
			r := e.Do("GET", "/api/openapi.json", "", e.C)
			return r.Code, r.Header(), r.Body.String()
		},
	} {
		status, header, body := rec()
		require.Equal(t, http.StatusOK, status, name)
		assert.Equal(t, "application/json", header.Get("Content-Type"), name)
		assert.Equal(t, "private, max-age=300", header.Get("Cache-Control"), name)
		assert.Equal(t, string(openapi.JSON), body, name)
	}
}
