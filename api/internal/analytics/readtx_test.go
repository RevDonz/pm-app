package analytics_test

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/analytics"
	"pmapp/internal/auth"
	"pmapp/internal/httpx"
)

var timeoutErr = apiErr{"analytics_timeout", "Analitik terlalu lama dihitung. Persempit rentang atau filter."}

// handlers are analytics handlers on their own pool of MaxConcurrent+4
// connections (see TestAnalyticsConcurrencyCap), and their router.
func (e *env) handlers() (*analytics.Handlers, http.Handler, *pgxpool.Pool) {
	e.t.Helper()
	cfg := e.pool.Config()
	cfg.MaxConns = int32(analytics.MaxConcurrent) + 4
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	require.NoError(e.t, err)
	e.t.Cleanup(pool.Close)
	h := analytics.NewHandlers(pool, auth.NewSessions(pool)).WithClock(func() time.Time { return now }).
		WithLimiter(httpx.NewRateLimiter(1000)).WithStatementTimeout(20 * time.Second)
	r := chi.NewRouter()
	r.Route("/api", h.Mount)
	return h, r, pool
}

func captureLogs(t *testing.T) *bytes.Buffer {
	t.Helper()
	var logs bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(old) })
	return &logs
}

// TestReadTxSettings: an analytics transaction is repeatable read, bounded by
// the statement timeout and runs without JIT (compiling the short, wide
// plans costs more than it saves); none of it outlives the transaction.
func TestReadTxSettings(t *testing.T) {
	e := newEnv(t)
	cfg := e.pool.Config()
	cfg.MaxConns = 1 // the same connection before and after
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	require.NoError(t, err)
	t.Cleanup(pool.Close)
	ctx := context.Background()
	_, err = pool.Exec(ctx, `SET jit = on`)
	require.NoError(t, err)
	show := func(q interface {
		QueryRow(context.Context, string, ...any) pgx.Row
	}, name string) string {
		var v string
		require.NoError(t, q.QueryRow(ctx, `SELECT current_setting($1)`, name).Scan(&v))
		return v
	}
	h := analytics.NewHandlers(pool, nil)
	require.NoError(t, analytics.ReadTx(ctx, h, func(ctx context.Context, tx pgx.Tx) error {
		assert.Equal(t, "off", show(tx, "jit"))
		assert.Equal(t, "5s", show(tx, "statement_timeout"))
		assert.Equal(t, "repeatable read", show(tx, "transaction_isolation"))
		return nil
	}))
	assert.Equal(t, "on", show(pool, "jit"), "LOCAL: the pooled connection is unchanged")
	assert.NotEqual(t, "5s", show(pool, "statement_timeout"))
}

// TestAnalyticsWaitsForASlot: with every slot busy, one more viewer waits
// (up to SlotWait, 2 s) and is served when a slot frees up, and holds no
// pool connection while it waits.
func TestAnalyticsWaitsForASlot(t *testing.T) {
	require.Equal(t, 2*time.Second, analytics.SlotWait)
	e := newEnv(t)
	p := e.project("WS", "Tunggu", false)
	h, r, pool := e.handlers()
	release := blockHistory(t, e.pool)
	codes := make(chan int, analytics.MaxConcurrent+1)
	for i := range analytics.MaxConcurrent {
		c := e.cookie(e.user(fmt.Sprintf("ws%d", i), "member"))
		go func() { codes <- get(r, c, projectPath(p, nil)).Code }()
	}
	waitFor(t, "every slot taken", func() bool { return analytics.InFlight(h) == analytics.MaxConcurrent })
	go func() { codes <- get(r, e.c, projectPath(p, nil)).Code }()
	time.Sleep(700 * time.Millisecond) // the fifth is past auth and waiting
	assert.Equal(t, int32(analytics.MaxConcurrent), pool.Stat().AcquiredConns(), "the waiting request holds no connection")
	select {
	case code := <-codes:
		t.Fatalf("answered %d while every slot was busy", code)
	default:
	}
	release()
	for range analytics.MaxConcurrent + 1 {
		assert.Equal(t, http.StatusOK, <-codes)
	}
}

// TestAnalyticsDeadline: the whole read transaction, the computing in Go
// included, is bounded by one deadline (10 s); past it the answer is the same
// 503, also when nothing was running in the database at that moment.
func TestAnalyticsDeadline(t *testing.T) {
	e := newEnv(t)
	p := e.project("DL", "Batas", false)
	require.Equal(t, 10*time.Second, analytics.RequestDeadline)

	h, r, _ := e.handlers() // statement timeout 20 s: the deadline must act
	analytics.WithDeadline(h, 200*time.Millisecond)
	require.Equal(t, http.StatusOK, get(r, e.c, projectPath(p, nil)).Code)
	logs := captureLogs(t)
	release := blockHistory(t, e.pool)
	start := time.Now()
	for _, path := range []string{projectPath(p, nil), "/api/analytics/overview"} {
		rec := get(r, e.c, path)
		require.Equal(t, http.StatusServiceUnavailable, rec.Code, "%s: %s", path, rec.Body.String())
		assert.Equal(t, timeoutErr, errOf(t, rec))
	}
	assert.Less(t, time.Since(start), 5*time.Second)
	assert.Contains(t, logs.String(), "level=WARN")
	assert.NotContains(t, logs.String(), "level=ERROR")
	release()

	// Go code that overruns: the deadline passes while no statement runs.
	err := analytics.ReadTx(context.Background(), h, func(context.Context, pgx.Tx) error {
		time.Sleep(300 * time.Millisecond)
		return nil
	})
	rec := httptest.NewRecorder()
	analytics.Fail(h, rec, httptest.NewRequest(http.MethodGet, "/x", nil), err)
	require.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.Equal(t, timeoutErr, errOf(t, rec))
	assert.Zero(t, analytics.InFlight(h))
	waitFor(t, "the pool to recover", func() bool { return get(r, e.c, projectPath(p, nil)).Code == http.StatusOK })
}

// TestAnalyticsRequireErrors: a database error inside projects.Require is
// not lost: a statement timeout there is 503 analytics_timeout, anything else
// 500, both logged. Its 404 is unchanged (TestAnalyticsVisibilityMatrix).
func TestAnalyticsRequireErrors(t *testing.T) {
	e := newEnv(t)
	p := e.project("RQ", "Akses", false)
	h, r, _ := e.handlers()
	h.WithStatementTimeout(100 * time.Millisecond)
	logs := captureLogs(t)

	ctx := context.Background()
	lock, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = lock.Rollback(ctx) }()
	_, err = lock.Exec(ctx, `LOCK TABLE projects IN ACCESS EXCLUSIVE MODE`)
	require.NoError(t, err)
	for _, id := range []uuid.UUID{p, newID()} {
		rec := get(r, e.c, projectPath(id, nil))
		require.Equal(t, http.StatusServiceUnavailable, rec.Code, rec.Body.String())
		assert.Equal(t, timeoutErr, errOf(t, rec))
	}
	assert.Contains(t, logs.String(), "statement timeout")
	assert.NotContains(t, logs.String(), "level=ERROR", "an expected 503 is a warning, also in the project check")

	// A client that goes away during the project check leaves no log line.
	logs.Reset()
	h.WithStatementTimeout(5 * time.Second)
	gone, cancel := context.WithCancel(ctx)
	req := httptest.NewRequest(http.MethodGet, projectPath(p, nil), nil).WithContext(gone)
	req.AddCookie(e.c)
	done := make(chan struct{})
	go func() { r.ServeHTTP(httptest.NewRecorder(), req); close(done) }()
	waitFor(t, "the check to start", func() bool { return analytics.InFlight(h) == 1 })
	time.Sleep(50 * time.Millisecond) // into the blocked statement
	cancel()
	select {
	case <-done:
	case <-time.After(4 * time.Second):
		t.Fatal("handler did not return after the client went away")
	}
	assert.Empty(t, logs.String())
	h.WithStatementTimeout(100 * time.Millisecond)

	require.NoError(t, lock.Rollback(ctx))
	assert.Equal(t, http.StatusOK, get(r, e.c, projectPath(p, nil)).Code)

	logs.Reset()
	e.exec(`ALTER FUNCTION pm_can_view_project(uuid, uuid) RENAME TO pm_can_view_project_gone`)
	rec := get(r, e.c, projectPath(p, nil))
	require.Equal(t, http.StatusInternalServerError, rec.Code)
	assert.Equal(t, apiErr{"internal", "Terjadi kesalahan pada server"}, errOf(t, rec))
	assert.Contains(t, logs.String(), "level=ERROR")
	assert.Contains(t, logs.String(), "42883", "the cause is logged")
}
