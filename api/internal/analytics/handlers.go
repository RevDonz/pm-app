// Package analytics serves the read-only analytics endpoints (spec §5.5):
// GET /api/analytics/overview (every project the user can see, aggregated in
// SQL over the projects visible to them) and GET /api/projects/{id}/analytics
// (one project, after projects.Require, aggregated in Go by Compute so the
// board's filter applies). Numbers are not realtime (G13). Both run in one
// REPEATABLE READ transaction under a 5 s statement_timeout and a 10 s
// deadline, and a user gets 30 requests a minute over both endpoints together
// (G55, G84).
package analytics

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/cycles"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/projects"
)

// PerMinute is how many analytics requests (both endpoints together) one
// user may make per minute (per process, sliding window; G55, G84).
const PerMinute = 30

// defaultStatementTimeout bounds every statement of an analytics transaction (G55).
const defaultStatementTimeout = 5 * time.Second

// defaultDeadline bounds a whole read: the wait for a slot, every statement
// and the computing in Go. statement_timeout alone bounds each statement, not
// their sum.
const defaultDeadline = 10 * time.Second

// MaxConcurrent is how many analytics queries one process runs at once, over
// every user: with 30 requests a minute per user and up to 5 s each, many
// users could otherwise hold most of the shared pool's connections.
const MaxConcurrent = 4

// slotWait is how long a request waits for a free slot before it is answered
// 503 analytics_timeout (no longer queue: the client retries). Several
// requests long, so a fifth viewer at the same moment is served, not refused;
// a waiting request holds no pool connection.
const slotWait = 2 * time.Second

// Handlers serves the analytics endpoints.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	now      func() time.Time
	limiter  *httpx.RateLimiter   // keyed by user id, shared by every endpoint
	timeout  time.Duration        // of each statement
	deadline time.Duration        // of a whole read
	slots    chan struct{}        // MaxConcurrent running queries, shared by every endpoint
	velocity cycles.ProgressCache // ended cycles' velocity parts (project endpoint)
}

// NewHandlers returns the analytics handlers. sessions must be the instance
// server.New builds (3c's token policy is set on it, pre-flight F-8).
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions) *Handlers {
	return &Handlers{pool: pool, sessions: sessions, now: time.Now,
		limiter: httpx.NewRateLimiter(PerMinute), timeout: defaultStatementTimeout, deadline: defaultDeadline,
		slots: make(chan struct{}, MaxConcurrent)}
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

// WithStatementTimeout replaces the 5 s statement_timeout (tests). Durations
// under 1 ms are raised to 1 ms: Postgres reads 0 as "no timeout". It returns h.
func (h *Handlers) WithStatementTimeout(d time.Duration) *Handlers {
	h.timeout = max(d, time.Millisecond)
	return h
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/analytics/overview", h.overview)
		r.Get("/projects/{id}/analytics", h.project)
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

// errNoSlot is acquire's answer when every slot stayed busy for slotWait.
var errNoSlot = errors.New("analytics: no free query slot")

// acquire takes one of the MaxConcurrent query slots, waiting at most
// slotWait; release with <-h.slots.
func (h *Handlers) acquire(ctx context.Context) error {
	select {
	case h.slots <- struct{}{}:
		return nil
	default:
	}
	t := time.NewTimer(slotWait)
	defer t.Stop()
	select {
	case h.slots <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return errNoSlot
	}
}

// errDeadline is readTx's answer when h.deadline passed.
var errDeadline = errors.New("analytics: deadline exceeded")

// readTx runs fn in a REPEATABLE READ transaction (one snapshot for every
// number of a response) whose statements are cancelled after h.timeout, all
// within h.deadline. It holds one of the MaxConcurrent slots meanwhile and
// takes it before a pool connection.
func (h *Handlers) readTx(parent context.Context, fn func(ctx context.Context, tx pgx.Tx) error) error {
	ctx, cancel := context.WithTimeout(parent, h.deadline)
	defer cancel()
	err := h.readTxSlot(ctx, fn)
	if err != nil && ctx.Err() != nil && parent.Err() == nil {
		return fmt.Errorf("%w: %w", errDeadline, err)
	}
	return err
}

func (h *Handlers) readTxSlot(ctx context.Context, fn func(ctx context.Context, tx pgx.Tx) error) error {
	if err := h.acquire(ctx); err != nil {
		return err
	}
	defer func() { <-h.slots }()
	return db.WithTxIso(ctx, h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, setTimeoutSQL(h.timeout)); err != nil {
			return err
		}
		// The planner's cost estimates cross jit_above_cost for statements
		// that run in tens of ms; compiling them costs more than it saves
		// (3a T7 benchmark: cold p50 591 -> 367 ms without).
		if _, err := tx.Exec(ctx, "SET LOCAL jit = off"); err != nil {
			return err
		}
		return fn(ctx, tx)
	})
}

// errKeeper is a dbq.DBTX that remembers the error of a failed QueryRow:
// projects.Require answers any database error with a bare 500, and the cause
// (a statement timeout is a 503 here, the rest is logged) would be lost.
type errKeeper struct {
	dbq.DBTX
	err error
}

func (k *errKeeper) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return keeperRow{k, k.DBTX.QueryRow(ctx, sql, args...)}
}

type keeperRow struct {
	k   *errKeeper
	row pgx.Row
}

func (r keeperRow) Scan(dest ...any) error {
	err := r.row.Scan(dest...)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		r.k.err = err
	}
	return err
}

// requireProject is projects.Require (nil, or its 404 as is) that returns
// the database error itself instead of a bare 500, for fail.
func requireProject(ctx context.Context, tx dbq.DBTX, user auth.User, projectID uuid.UUID) error {
	k := &errKeeper{DBTX: tx}
	e := projects.Require(ctx, dbq.New(k), user, projectID)
	if k.err != nil {
		return fmt.Errorf("analytics: require project: %w", k.err)
	}
	if e != nil {
		return e
	}
	return nil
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
// 57014), the read's deadline or no free query slot as 503 analytics_timeout,
// and anything else as 500, logging the path only (no SQL or parameters in the log or the
// response). A request whose client has gone away is only logged at debug.
func (h *Handlers) fail(w http.ResponseWriter, r *http.Request, err error) {
	if r.Context().Err() != nil {
		slog.Debug("analytics: client went away", "method", r.Method, "path", r.URL.Path)
		return
	}
	if errors.Is(err, errNoSlot) {
		slog.Warn("analytics: every query slot busy", "method", r.Method, "path", r.URL.Path)
		w.Header().Set("Retry-After", "1")
		httpx.WriteError(w, ErrTimeout())
		return
	}
	if errors.Is(err, errDeadline) {
		slog.Warn("analytics: deadline exceeded", "method", r.Method, "path", r.URL.Path)
		httpx.WriteError(w, ErrTimeout())
		return
	}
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
