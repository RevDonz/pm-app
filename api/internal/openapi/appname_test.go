package openapi_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/openapi"
)

// The document is titled after APP_NAME; the embedded one says Flow.
func TestDocumentCarriesAppName(t *testing.T) {
	for name, want := range map[string]string{"": "Flow", "Flow": "Flow", `Alur "Kantor"`: `Alur "Kantor"`} {
		r := chi.NewRouter()
		openapi.Mount(r, func(h http.Handler) http.Handler { return h }, name)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest("GET", "/openapi.json", nil))
		var doc struct {
			Info struct{ Title, Description string }
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &doc), rec.Body.String())
		assert.Equal(t, want+" API", doc.Info.Title)
		assert.Contains(t, doc.Info.Description, "API "+want+" untuk")
		assert.NotContains(t, rec.Body.String(), "pm-app")
	}
}
