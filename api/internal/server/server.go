// Package server wires the HTTP router.
package server

import (
	"net/http"
	"net/netip"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/httpx"
)

// Deps carries the dependencies handlers need. It grows as later tasks add packages.
type Deps struct {
	Pool           *pgxpool.Pool
	BaseURL        string
	CookieSecure   bool
	TrustedProxies []netip.Prefix
}

func New(deps Deps) http.Handler {
	r := chi.NewRouter()
	r.NotFound(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusNotFound, Code: "not_found", Message: "Tidak ditemukan"})
	})
	r.MethodNotAllowed(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusMethodNotAllowed, Code: "method_not_allowed", Message: "Metode tidak diizinkan"})
	})
	sessions := auth.NewSessions(deps.Pool).SetCookieSecure(deps.CookieSecure)
	authH := auth.NewHandlers(deps.Pool, sessions, deps.TrustedProxies)
	r.Route("/api", func(r chi.Router) {
		// Every mutating /api request must come from BASE_URL. Later routes mount here and inherit it.
		r.Use(httpx.RequireOrigin(deps.BaseURL))
		r.Get("/healthz", func(w http.ResponseWriter, _ *http.Request) {
			httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
		})
		authH.Mount(r)
	})
	return r
}
