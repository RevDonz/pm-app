package pages

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"

	"pmapp/internal/auth"
)

// A principal without a session (3c API tokens, P8) gets no collab token:
// the grant is bound to a session. Refused before any database access.
func TestCollabTokenNeedsSession(t *testing.T) {
	h := NewHandlers(nil, nil, nil).WithCollab(CollabConfig{TokenSecret: []byte("0123456789012345678901234567890123"), Enabled: true})
	r := chi.NewRouter()
	r.Post("/pages/{id}/collab-token", func(w http.ResponseWriter, req *http.Request) {
		h.collabToken(w, req.WithContext(auth.WithUser(req.Context(), auth.User{ID: uuid.New(), Role: "admin"})))
	})
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest("POST", "/pages/"+uuid.NewString()+"/collab-token", nil))
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Contains(t, rec.Body.String(), `"unauthenticated"`)
}
