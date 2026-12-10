// Package server wires the HTTP router.
package server

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/httpx"
)

// Deps carries the dependencies handlers need. It grows as later tasks add packages.
type Deps struct {
	Pool *pgxpool.Pool
}

func New(deps Deps) http.Handler {
	r := chi.NewRouter()
	r.NotFound(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusNotFound, Code: "not_found", Message: "Tidak ditemukan"})
	})
	r.MethodNotAllowed(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusMethodNotAllowed, Code: "method_not_allowed", Message: "Metode tidak diizinkan"})
	})
	r.Get("/api/healthz", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	return r
}
