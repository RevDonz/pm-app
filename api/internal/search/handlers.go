// Package search serves cross-project full-text search of items and pages (GET /api/search)
// and key lookup (GET /api/items/lookup), spec §5.10. Visibility is decided
// inside the SQL of both, through the principal's projects
// (pm_principal_project_ids: a per-project token sees only its projects),
// never after it.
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
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/httpx"
)

// PerMinute is how many searches, and separately how many lookups, one user
// may make per minute (per process, sliding window). The palette debounces
// typing; this bounds a script or a stuck client.
const PerMinute = 60

// statementTimeout bounds every statement of a search or lookup transaction
// (SET LOCAL, so it ends with the transaction). A var only so tests can
// shorten it.
var statementTimeout = "3s"

// Handlers serves the search endpoints.
type Handlers struct {
	pool          *pgxpool.Pool
	sessions      *auth.Sessions
	searchLimiter *httpx.RateLimiter
	lookupLimiter *httpx.RateLimiter
	inFlight      *inFlight
}

// NewHandlers returns the search handlers.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions) *Handlers {
	return &Handlers{pool: pool, sessions: sessions,
		searchLimiter: httpx.NewRateLimiter(PerMinute), lookupLimiter: httpx.NewRateLimiter(PerMinute),
		inFlight: &inFlight{users: map[uuid.UUID]*places{}}}
}

func errRateLimited() *httpx.Error { return httpx.ErrRateLimited() }

func errTimeout() *httpx.Error {
	return &httpx.Error{Status: http.StatusServiceUnavailable, Code: "search_timeout",
		Message: "Pencarian terlalu lama. Coba kata kunci yang lebih spesifik."}
}

// readTx runs fn in a REPEATABLE READ transaction whose statements are
// cancelled after statementTimeout.
func (h *Handlers) readTx(ctx context.Context, fn func(ctx context.Context, tx pgx.Tx) error) error {
	return db.WithTxIso(ctx, h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SET LOCAL statement_timeout = '"+statementTimeout+"'"); err != nil {
			return err
		}
		return fn(ctx, tx)
	})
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

// fail answers an *httpx.Error as itself, a statement timeout as 503
// search_timeout, and anything else as 500, logging the path only (the query
// text stays out of the log and out of the response).
func (h *Handlers) fail(w http.ResponseWriter, r *http.Request, err error) {
	var he *httpx.Error
	if errors.As(err, &he) {
		httpx.WriteError(w, he)
		return
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "57014" { // query_canceled: statement_timeout
		slog.Warn("search: statement timeout", "method", r.Method, "path", r.URL.Path)
		httpx.WriteError(w, errTimeout())
		return
	}
	slog.Error("search: request failed", "method", r.Method, "path", r.URL.Path, "err", err)
	httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
}

// searchResponse is the body of GET /api/search.
type searchResponse struct {
	Results []Result  `json:"results"`
	Pages   []PageHit `json:"pages"` // never null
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
// comment, ranked, and at most PageLimit of their pages matching by title or
// content. project_id narrows; an invisible one yields no results.
func (h *Handlers) search(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	if !h.searchLimiter.Allow(user.ID.String()) {
		httpx.WriteError(w, errRateLimited())
		return
	}
	q, projectID, scope, limit, e := parseRequest(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	leave, ok := h.inFlight.enter(r.Context(), user.ID)
	if !ok {
		httpx.WriteError(w, errRateLimited())
		return
	}
	defer leave()
	p := newParams(q, projectID, scope, limit)
	var out searchResponse
	err := h.readTx(r.Context(), func(ctx context.Context, tx pgx.Tx) error {
		var err error
		if out.Results, err = run(ctx, tx, user, p); err != nil {
			return err
		}
		out.Pages, err = pagesOrNone(ctx, tx, user.ID, p)
		return err
	})
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}
