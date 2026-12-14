package openapi

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

// Handler serves the document.
func Handler() http.Handler {
	return http.HandlerFunc(serve)
}

func serve(w http.ResponseWriter, _ *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "private, max-age=300")
	_, _ = w.Write(JSON) // a client that went away
}

// Mount registers GET /openapi.json on r (the /api router) behind
// requireUser: a session or a read token.
func Mount(r chi.Router, requireUser func(http.Handler) http.Handler) {
	r.With(requireUser).Get("/openapi.json", serve)
}
