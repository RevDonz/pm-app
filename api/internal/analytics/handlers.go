// Package analytics serves the read-only analytics endpoints (spec §5.5):
// GET /api/analytics/overview (every project the user can see) and, from 3a
// T7, GET /api/projects/{id}/analytics. Numbers are not realtime (G13); every
// query is visibility-filtered in SQL, runs in one REPEATABLE READ
// transaction under a 5 s statement_timeout, and a user gets 30 requests a
// minute over both endpoints together (G55, G84).
package analytics

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

// PerMinute is how many analytics requests (both endpoints together) one
// user may make per minute (per process, sliding window; G55, G84).
const PerMinute = 30

// defaultStatementTimeout bounds every statement of an analytics transaction (G55).
const defaultStatementTimeout = 5 * time.Second

// Handlers serves the analytics endpoints.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	now      func() time.Time
	limiter  *httpx.RateLimiter // keyed by user id, shared by every endpoint
	timeout  time.Duration
}

// NewHandlers returns the analytics handlers. sessions must be the instance
// server.New builds (3c's token policy is set on it, pre-flight F-8).
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions) *Handlers {
	return &Handlers{pool: pool, sessions: sessions, now: time.Now,
		limiter: httpx.NewRateLimiter(PerMinute), timeout: defaultStatementTimeout}
}

// WithClock replaces the clock ("today", the default range, generated_at). It returns h.
func (h *Handlers) WithClock(now func() time.Time) *Handlers {
	h.now = now
	return h
}

// WithLimiter replaces the per-user limiter (tests, the benchmark). It returns h.
func (h *Handlers) WithLimiter(l *httpx.RateLimiter) *Handlers {
	h.limiter = l
	return h
}

// WithStatementTimeout replaces the 5 s statement_timeout (tests). It returns h.
func (h *Handlers) WithStatementTimeout(d time.Duration) *Handlers {
	h.timeout = d
	return h
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/analytics/overview", h.overview)
	})
}

// ErrRateLimited is 429 rate_limited: over PerMinute requests in a minute.
func ErrRateLimited() *httpx.Error {
	return &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "Terlalu banyak permintaan. Coba lagi sebentar lagi."}
}

// ErrTimeout is 503 analytics_timeout: a statement hit statement_timeout.
func ErrTimeout() *httpx.Error {
	return &httpx.Error{Status: http.StatusServiceUnavailable, Code: "analytics_timeout",
		Message: "Analitik terlalu lama dihitung. Persempit rentang atau filter."}
}

// setTimeoutSQL is the SET LOCAL that bounds the transaction's statements:
// whole seconds when d is whole seconds ('5s'), else milliseconds.
func setTimeoutSQL(d time.Duration) string {
	v := fmt.Sprintf("%dms", d.Milliseconds())
	if d%time.Second == 0 {
		v = fmt.Sprintf("%ds", int64(d/time.Second))
	}
	return "SET LOCAL statement_timeout = '" + v + "'"
}

// readTx runs fn in a REPEATABLE READ transaction (one snapshot for every
// number of a response) whose statements are cancelled after h.timeout.
func (h *Handlers) readTx(ctx context.Context, fn func(ctx context.Context, tx pgx.Tx) error) error {
	return db.WithTxIso(ctx, h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, setTimeoutSQL(h.timeout)); err != nil {
			return err
		}
		return fn(ctx, tx)
	})
}

// allow takes one request of user from the shared limiter.
func (h *Handlers) allow(w http.ResponseWriter, user auth.User) bool {
	if !h.limiter.Allow(user.ID.String()) {
		httpx.WriteError(w, ErrRateLimited())
		return false
	}
	return true
}

// fail answers an *httpx.Error as itself, a statement timeout (SQLSTATE
// 57014) as 503 analytics_timeout, and anything else as 500, logging the
// path only (no SQL or parameters in the log or the response).
func (h *Handlers) fail(w http.ResponseWriter, r *http.Request, err error) {
	var he *httpx.Error
	if errors.As(err, &he) {
		httpx.WriteError(w, he)
		return
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "57014" { // query_canceled: statement_timeout
		slog.Warn("analytics: statement timeout", "method", r.Method, "path", r.URL.Path)
		httpx.WriteError(w, ErrTimeout())
		return
	}
	slog.Error("analytics: request failed", "method", r.Method, "path", r.URL.Path, "err", err)
	httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
}

// overview serves GET /api/analytics/overview?from=&to=: the per-project
// numbers of every project the user can see that is not archived.
func (h *Handlers) overview(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	if !h.allow(w, user) {
		return
	}
	now := h.now()
	rg, e := ParseRange(r.URL.Query(), now)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out OverviewAnalytics
	err := h.readTx(r.Context(), func(ctx context.Context, tx pgx.Tx) error {
		var err error
		out, err = LoadOverview(ctx, dbq.New(tx), user.ID, rg, now)
		return err
	})
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}
