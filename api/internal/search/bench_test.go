package search

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/httpx"
	"pmapp/internal/testutil"
)

const benchEmail = "admin@e2e.test"

func benchUser(t *testing.T, pool *pgxpool.Pool) uuid.UUID {
	t.Helper()
	id := uuid.Must(uuid.NewV7())
	_, err := pool.Exec(context.Background(), `INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
	    VALUES ($1, $2, 'admin', 'admin', 'x', 'admin', '#000')`, id, benchEmail)
	require.NoError(t, err)
	return id
}

// TestSeedShape: the search seed writes the items, comments and history a
// live board has (the latency benchmark's data must look real).
func TestSeedShape(t *testing.T) {
	pool := testutil.NewTestDB(t)
	benchUser(t, pool)
	pid, err := Seed(context.Background(), pool, SeedOptions{ProjectKey: "SRCH", Items: 40, Comments: 60, CreatorEmail: benchEmail})
	require.NoError(t, err)

	count := func(sql string) (n int) {
		require.NoError(t, pool.QueryRow(context.Background(), sql, pid).Scan(&n))
		return n
	}
	assert.Equal(t, 40, count(`SELECT count(*) FROM work_items WHERE project_id = $1`))
	assert.Equal(t, 60, count(`SELECT count(*) FROM comments c JOIN work_items w ON w.id = c.item_id WHERE w.project_id = $1`))
	// One create row per item plus one move row per item outside Backlog.
	assert.Equal(t, 40, count(`SELECT count(*) FROM item_status_history WHERE project_id = $1 AND source = 'create'`))
	assert.Equal(t, count(`SELECT count(*) FROM work_items w JOIN statuses s ON s.id = w.status_id WHERE w.project_id = $1 AND s.category <> 'backlog'`),
		count(`SELECT count(*) FROM item_status_history WHERE project_id = $1 AND source = 'move'`))
	// The last history row of each item names the item's current status.
	assert.Equal(t, 0, count(`SELECT count(*) FROM work_items w WHERE w.project_id = $1 AND w.status_id <>
	    (SELECT h.to_status_id FROM item_status_history h WHERE h.item_id = w.id ORDER BY h.at DESC, h.id LIMIT 1)`))
	assert.Equal(t, 7, count(`SELECT count(DISTINCT category) FROM statuses WHERE project_id = $1`))
	// Sort keys are unique and strictly increasing with the number.
	assert.Equal(t, 0, count(`SELECT count(*) FROM (SELECT sort_key, lag(sort_key) OVER (ORDER BY number) AS prev
	    FROM work_items WHERE project_id = $1) x WHERE prev IS NOT NULL AND sort_key <= prev`))
}

// TestSeedRefusesExistingKey: a second run with the same key (a retried
// Playwright beforeAll) and an unknown creator are refused.
func TestSeedRefusesExistingKey(t *testing.T) {
	pool := testutil.NewTestDB(t)
	benchUser(t, pool)
	o := SeedOptions{ProjectKey: "SRCH", Items: 3, Comments: 2, CreatorEmail: benchEmail}
	_, err := Seed(context.Background(), pool, o)
	require.NoError(t, err)

	_, err = Seed(context.Background(), pool, o)
	require.ErrorIs(t, err, ErrSeedKeyExists)

	_, err = Seed(context.Background(), pool, SeedOptions{ProjectKey: "OTH", Items: 1, CreatorEmail: "nobody@x.test"})
	require.Error(t, err)
}

func TestSeedSearchRefusesNonLocalDatabase(t *testing.T) {
	for _, bad := range []string{
		"postgres://pm:pm@db.example.com:55432/pm",
		"postgres://pm:pm@localhost:5432/pm",
		"postgres://pm:pm@localhost:55432/pm_prod",
		"postgres://pm:pm@localhost:55432/postgres",
		"postgres://pm:pm@localhost:55432/pm?host=db.prod",
		"postgres://pm:pm@localhost:55432/pm?port=5432",
		"postgres://pm:pm@localhost:55432/prod?dbname=prod",
		"postgres://pm:pm@localhost:55432,db.prod:5432/pm",
		"host=db.prod port=55432 dbname=pm",
		"postgres://pm:pm@localhost:55432/pm?dbname=prod",
		"not a url",
		"",
	} {
		assert.Error(t, CheckSeedTarget(bad), bad)
	}
	for _, ok := range []string{
		"postgres://pm:pm@localhost:55432/pm?sslmode=disable",
		"postgres://pm:pm@127.0.0.1:55432/pm_e2e",
		"postgres://pm:pm@localhost:55432/test_abc123",
		"postgres://pm:pm@localhost:55432/prod?dbname=pm",
	} {
		assert.NoError(t, CheckSeedTarget(ok), ok)
	}
}

type benchQuery struct{ class, q string }

func loadBenchQueries(t *testing.T) []benchQuery {
	t.Helper()
	b, err := os.ReadFile("testdata/queries.txt")
	require.NoError(t, err)
	var out []benchQuery
	for _, line := range strings.Split(string(b), "\n") {
		if line = strings.TrimSpace(line); line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		class, q, ok := strings.Cut(line, "\t")
		require.True(t, ok, line)
		out = append(out, benchQuery{class, q})
	}
	return out
}

func percentile(sorted []time.Duration, p float64) time.Duration {
	i := int(float64(len(sorted))*p+0.9999999) - 1
	return sorted[max(0, min(i, len(sorted)-1))]
}

// explain returns EXPLAIN (ANALYZE, BUFFERS) of searchSQL for q, planned like
// run does (an unnamed statement with the actual values).
func explain(t *testing.T, pool *pgxpool.Pool, user uuid.UUID, q string) string {
	t.Helper()
	rows, err := pool.Query(context.Background(), "EXPLAIN (ANALYZE, BUFFERS) "+searchSQL,
		append([]any{pgx.QueryExecModeDescribeExec}, newParams(q, nil, ScopeActive, DefaultLimit).args(auth.User{ID: user})...)...)
	require.NoError(t, err)
	defer rows.Close()
	var b strings.Builder
	for rows.Next() {
		var line string
		require.NoError(t, rows.Scan(&line))
		b.WriteString(line + "\n")
	}
	require.NoError(t, rows.Err())
	return b.String()
}

// TestSearchLatencyP95 seeds 10,000 items and 30,000 comments into a fresh
// database and runs the 50 queries of testdata/queries.txt five times each
// through the real handler (router, auth, transaction, JSON); only its
// 60-per-minute limiter is replaced by a limiter that never trips. Skipped
// unless PM_SEARCH_BENCH=1. PM_SEARCH_BENCH_OUT=<file> also writes the table
// and the plans there.
func TestSearchLatencyP95(t *testing.T) {
	if os.Getenv("PM_SEARCH_BENCH") != "1" {
		t.Skip("set PM_SEARCH_BENCH=1 to run the search latency benchmark")
	}
	ctx := context.Background()
	pool := testutil.NewTestDB(t)
	user := benchUser(t, pool)
	start := time.Now()
	_, err := Seed(ctx, pool, SeedOptions{ProjectKey: "SRCH", Items: 10000, Comments: 30000, CreatorEmail: benchEmail})
	require.NoError(t, err)
	t.Logf("seed: %s", time.Since(start).Round(time.Millisecond))
	// What autovacuum does on a live database once the bulk load settles.
	for _, tbl := range []string{"work_items", "comments", "projects", "project_members", "statuses"} {
		_, err = pool.Exec(ctx, "VACUUM (ANALYZE) "+tbl)
		require.NoError(t, err)
	}

	sessions := auth.NewSessions(pool)
	h := NewHandlers(pool, sessions)
	h.searchLimiter = httpx.NewRateLimiter(1 << 30) // F26: the bench must not meet the 429
	r := chi.NewRouter()
	r.Route("/api", h.Mount)
	raw, err := sessions.Create(ctx, user)
	require.NoError(t, err)
	cookie := &http.Cookie{Name: "pm_session", Value: raw}

	queries := loadBenchQueries(t)
	require.Len(t, queries, 50)
	const rounds = 5
	byClass := map[string][]time.Duration{}
	var all []time.Duration
	slowest, slowestMax := "", time.Duration(0)
	for _, bq := range queries {
		var worst time.Duration
		for i := 0; i < rounds; i++ {
			req := httptest.NewRequest(http.MethodGet, "/api/search?q="+url.QueryEscape(bq.q), nil)
			req.AddCookie(cookie)
			rec := httptest.NewRecorder()
			t0 := time.Now()
			r.ServeHTTP(rec, req)
			d := time.Since(t0)
			require.Equal(t, http.StatusOK, rec.Code, "%s %q: %s", bq.class, bq.q, rec.Body.String())
			if i == 0 {
				require.NotContains(t, rec.Body.String(), `"results":[]`, "%s %q found nothing", bq.class, bq.q)
			}
			byClass[bq.class] = append(byClass[bq.class], d)
			all = append(all, d)
			if d > worst {
				worst = d
			}
		}
		if worst > slowestMax {
			slowest, slowestMax = bq.q, worst
		}
	}

	var out strings.Builder
	line := func(name string, ds []time.Duration) {
		sort.Slice(ds, func(i, j int) bool { return ds[i] < ds[j] })
		fmt.Fprintf(&out, "%-8s n=%-3d p50=%-10s p95=%-10s max=%s\n", name, len(ds),
			percentile(ds, 0.50).Round(10*time.Microsecond), percentile(ds, 0.95).Round(10*time.Microsecond), ds[len(ds)-1].Round(10*time.Microsecond))
	}
	for _, c := range []string{"key", "number", "word", "comment"} {
		line(c, byClass[c])
	}
	line("all", all)
	fmt.Fprintf(&out, "slowest single request: %q %s\n", slowest, slowestMax.Round(10*time.Microsecond))
	for _, c := range []struct{ label, q string }{{"slowest", slowest}, {"key", "SRCH-1234"}, {"word", "perbaiki"}, {"comment", "kuitansi"}} {
		fmt.Fprintf(&out, "\n== EXPLAIN (ANALYZE, BUFFERS) %s: %q\n%s", c.label, c.q, explain(t, pool, user, c.q))
	}
	t.Log("\n" + out.String())
	if f := os.Getenv("PM_SEARCH_BENCH_OUT"); f != "" {
		require.NoError(t, os.WriteFile(f, []byte(out.String()), 0o600))
	}

	p95 := percentile(all, 0.95)
	t.Logf("p95=%s", p95)
	assert.Less(t, p95, 100*time.Millisecond, "overall p95")
	for c, ds := range byClass {
		assert.Less(t, percentile(ds, 0.95), 100*time.Millisecond, "class %s p95", c)
	}
}
