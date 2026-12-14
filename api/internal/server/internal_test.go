package server_test

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/server"
)

var internalSecret = []byte("collab-to-api-secret-for-tests-0123456789")

// The internal endpoints live only on the internal listener: the public
// router (served on HTTP_ADDR, routed by Caddy) knows neither path. A Bearer
// header there is read as an API token (the collab secret is none: 401).
func TestInternalNotOnPublicRouter(t *testing.T) {
	h := server.New(server.Deps{BaseURL: "http://localhost:8780"})
	for _, path := range []string{"/internal/collab/load", "/api/internal/collab/load", "/internal/collab/check", "/api/internal/collab/check",
		"/internal/collab/store", "/api/internal/collab/store"} {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"page_id":"x"}`))
		req.Header.Set("Origin", "http://localhost:8780")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+string(internalSecret))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if strings.HasPrefix(path, "/api/") {
			assert.Equal(t, http.StatusUnauthorized, rec.Code, path)
			assert.Contains(t, rec.Body.String(), `"invalid_token"`, path)
			req = httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"page_id":"x"}`))
			req.Header.Set("Origin", "http://localhost:8780")
			rec = httptest.NewRecorder()
			h.ServeHTTP(rec, req)
		}
		assert.Equal(t, http.StatusNotFound, rec.Code, path)
	}
}

func TestInternalBodyLimit(t *testing.T) {
	h := server.NewInternal(server.InternalDeps{Secret: internalSecret})
	body := bytes.Repeat([]byte(" "), 6<<20+1)
	for _, withLength := range []bool{true, false} {
		req := httptest.NewRequest(http.MethodPost, "/internal/collab/check", bytes.NewReader(body))
		if !withLength {
			req.ContentLength = -1 // chunked: the limit is enforced while reading
		}
		req.Header.Set("Authorization", "Bearer "+string(internalSecret))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		require.Equal(t, http.StatusRequestEntityTooLarge, rec.Code, "content-length known: %v", withLength)
		assert.Contains(t, rec.Body.String(), `"body_too_large"`)
	}

	// Unknown paths answer JSON 404, unauthenticated requests 401.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/internal/collab/nope", nil)
	req.Header.Set("Authorization", "Bearer "+string(internalSecret))
	h.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Contains(t, rec.Header().Get("Content-Type"), "application/json")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/internal/collab/check", strings.NewReader(`{"checks":[]}`)))
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
}
