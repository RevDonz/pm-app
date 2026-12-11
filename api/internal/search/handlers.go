// Package search serves cross-project full-text search (GET /api/search)
// and key lookup (GET /api/items/lookup), spec §5.10. Visibility is decided
// inside the SQL of both, through pm_visible_project_ids, never after it.
package search

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/httpx"
)

// Handlers serves the search endpoints.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
}

// NewHandlers returns the search handlers.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions) *Handlers {
	return &Handlers{pool: pool, sessions: sessions}
}

// Mount registers the routes on r (the /api router). /items/lookup is a
// static segment, so chi prefers it over items' /items/{id}.
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/search", h.search)
		r.Get("/items/lookup", h.lookup)
	})
}

func unprocessable(code, msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

// fail answers an *httpx.Error as itself and anything else as 500, logging
// the path only (the query text stays out of the log).
func (h *Handlers) fail(w http.ResponseWriter, r *http.Request, err error) {
	var he *httpx.Error
	if errors.As(err, &he) {
		httpx.WriteError(w, he)
		return
	}
	slog.Error("search: request failed", "method", r.Method, "path", r.URL.Path, "err", err)
	httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
}

// searchResponse is the body of GET /api/search.
type searchResponse struct {
	Results []Result `json:"results"`
}

// parseRequest validates the query string of GET /api/search.
func parseRequest(r *http.Request) (q string, projectID *uuid.UUID, scope Scope, limit int, e *httpx.Error) {
	v := r.URL.Query()
	q = strings.TrimSpace(v.Get("q"))
	// Postgres text holds neither invalid UTF-8 nor NUL: reject, never 500.
	if q == "" || !utf8.ValidString(q) || strings.ContainsRune(q, 0) {
		return "", nil, "", 0, unprocessable("invalid_query", "Kata kunci wajib diisi.")
	}
	if utf8.RuneCountInString(q) > MaxQueryRunes {
		return "", nil, "", 0, unprocessable("invalid_query", "Kata kunci terlalu panjang.")
	}
	if s := v.Get("project_id"); s != "" {
		id, err := uuid.Parse(s)
		if err != nil {
			return "", nil, "", 0, unprocessable("invalid_project_id", "Proyek tidak valid.")
		}
		projectID = &id
	}
	scope = ScopeActive
	switch s := Scope(v.Get("scope")); s {
	case "":
	case ScopeActive, ScopeArchived, ScopeIntake:
		scope = s
	default:
		return "", nil, "", 0, unprocessable("invalid_scope", "scope harus active, archived, atau intake")
	}
	limit = DefaultLimit
	if s := v.Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 {
			return "", nil, "", 0, unprocessable("invalid_limit", "limit harus berupa angka positif")
		}
		limit = min(n, MaxLimit)
	}
	return q, projectID, scope, limit, nil
}

// search serves GET /api/search?q=&project_id=&scope=&limit=: items of the
// projects the user can see matching q by key, words, title substring or a
// comment, ranked. project_id narrows; an invisible one yields no results.
func (h *Handlers) search(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	q, projectID, scope, limit, e := parseRequest(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	p := newParams(q, projectID, scope, limit)
	var out searchResponse
	err := db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		out.Results, err = run(ctx, tx, user.ID, p)
		return err
	})
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}
