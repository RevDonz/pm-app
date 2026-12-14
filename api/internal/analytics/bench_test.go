package analytics_test

import (
	"context"
	"encoding/json"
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
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/analytics"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/search"
	"pmapp/internal/testutil"
	"pmapp/internal/wib"
)

const (
	benchCalls    = 50
	benchBudget   = 800 * time.Millisecond // spec §5.5: overview p95 on 10 projects / 10 000 items
	projectBudget = 300 * time.Millisecond // spec §5.5: per-project warm p95 on 10 000 items / 60 000 history rows
	// The gate of the one case over 12 months without a filter (controller
	// ruling, 3a T7): projectBudget stays its logged target.
	projectYearGate = 400 * time.Millisecond
	// The 0026 candidate (spec §5.0.2, 3a R3).
	candidateIndex = "work_items_project_created_idx"
	candidateDDL   = `CREATE INDEX work_items_project_created_idx ON work_items (project_id, created_at) WHERE deleted_at IS NULL`
)

func percentile(sorted []time.Duration, p float64) time.Duration {
	i := int(float64(len(sorted))*p+0.9999999) - 1
	return sorted[max(0, min(i, len(sorted)-1))]
}

type benchStats struct{ p50, p95, max time.Duration }

func (s benchStats) String() string {
	r := func(d time.Duration) time.Duration { return d.Round(10 * time.Microsecond) }
	return fmt.Sprintf("p50=%-10s p95=%-10s max=%s", r(s.p50), r(s.p95), r(s.max))
}

func stats(ds []time.Duration) benchStats {
	sort.Slice(ds, func(i, j int) bool { return ds[i] < ds[j] })
	return benchStats{percentile(ds, 0.50), percentile(ds, 0.95), ds[len(ds)-1]}
}

// benchRouter is the overview behind the real handler (router, auth,
// transaction, JSON) with a limiter that never trips.
func benchRouter(pool *pgxpool.Pool) http.Handler {
	h := analytics.NewHandlers(pool, auth.NewSessions(pool)).WithLimiter(httpx.NewRateLimiter(1 << 30))
	r := chi.NewRouter()
	r.Route("/api", h.Mount)
	return r
}

func benchCall(t *testing.T, h http.Handler, c *http.Cookie, path string) time.Duration {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.AddCookie(c)
	rec := httptest.NewRecorder()
	t0 := time.Now()
	h.ServeHTTP(rec, req)
	d := time.Since(t0)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	return d
}

// measure runs the overview benchCalls times warm (one pool, after a
// warm-up) and benchCalls times cold (R24: each call on a fresh pgx pool,
// so a new connection with an empty statement cache; db.Open connects
// before the timer starts, so connection setup is not timed, and Postgres'
// shared buffers are not flushed).
func measure(t *testing.T, url string, pool *pgxpool.Pool, c *http.Cookie, path string) (warm, cold benchStats) {
	t.Helper()
	h := benchRouter(pool)
	for range 5 {
		benchCall(t, h, c, path)
	}
	ds := make([]time.Duration, 0, benchCalls)
	for range benchCalls {
		ds = append(ds, benchCall(t, h, c, path))
	}
	warm = stats(ds)
	ds = ds[:0]
	for range benchCalls {
		fresh, err := db.Open(context.Background(), url)
		require.NoError(t, err)
		ds = append(ds, benchCall(t, benchRouter(fresh), c, path))
		fresh.Close()
	}
	return warm, stats(ds)
}

func explainAnalyze(t *testing.T, pool *pgxpool.Pool, args ...any) string {
	t.Helper()
	return explainSQL(t, pool, dbq.AnalyticsOverviewSQL, args...)
}

func explainSQL(t *testing.T, pool *pgxpool.Pool, sql string, args ...any) string {
	t.Helper()
	rows, err := pool.Query(context.Background(), "EXPLAIN (ANALYZE, BUFFERS) "+sql,
		append([]any{pgx.QueryExecModeDescribeExec}, args...)...)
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

// TestAnalyticsLatencyP95 seeds the Fase 3 Overview (10 projects, 3 private,
// 10 000 items, 60 000 history rows over 12 months) and Heavy (one more
// project of 10 000 items / 60 000 rows) into a fresh test database, and
// times GET /api/analytics/overview over the last 12 months for a user who
// sees all 11 projects (the bulk seed sets no due dates, so overdue is 0 and
// its predicate is not exercised here): p95 of 50 calls, warm and cold (R24), must stay
// within 800 ms. GET /api/projects/{id}/analytics of the Heavy project (with
// labels and assignees) over the same 12 months and over the default 90
// days, with and without a filter, must stay within 300 ms warm, except 12
// months without a filter: 400 ms, with the 300 ms target logged as met or
// missed (cold is reported). Logs EXPLAIN (ANALYZE, BUFFERS) of the overview
// and of the per-project history statement.
// Skipped unless PM_ANALYTICS_BENCH=1 (make bench-analytics).
//
// PM_ANALYTICS_BENCH_CANDIDATE=1 also toggles the 0026 candidate index
// (creates it when absent, drops it when present) and measures again: the
// evidence 3a R3 asks for. PM_ANALYTICS_BENCH_OUT=<file> writes the report.
func TestAnalyticsLatencyP95(t *testing.T) {
	if os.Getenv("PM_ANALYTICS_BENCH") != "1" {
		t.Skip("set PM_ANALYTICS_BENCH=1 to run the analytics latency benchmark")
	}
	ctx := context.Background()
	dbURL := testutil.NewEmptyDBURL(t)
	require.NoError(t, search.CheckSeedTargetFase3(dbURL), "a throwaway test_* database on the dev host")
	require.NoError(t, db.Migrate(dbURL))
	pool, err := db.Open(ctx, dbURL)
	require.NoError(t, err)
	t.Cleanup(pool.Close)

	user := newID()
	_, err = pool.Exec(ctx, `INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
	    VALUES ($1, 'bench@fase3.test', 'Bench', 'bench', 'x', 'admin', '#000')`, user)
	require.NoError(t, err)
	now := time.Now()
	start := time.Now()
	res, err := search.SeedFase3(ctx, pool, search.SeedFase3Options{Prefix: "F3", CreatorEmail: "bench@fase3.test", Now: now,
		Parts: search.SeedParts{Overview: true, Heavy: true}})
	require.NoError(t, err)
	var out strings.Builder
	logf := func(format string, args ...any) { fmt.Fprintf(&out, format+"\n", args...) }
	logf("seed: %s, %d items, %d history rows", time.Since(start).Round(time.Millisecond), res.Items, res.History)
	// What autovacuum does on a live database once the bulk load settles.
	for _, tbl := range []string{"work_items", "item_status_history", "projects", "project_members", "statuses",
		"work_item_labels", "work_item_assignees", "labels", "users", "item_scope_history", "cycles"} {
		_, err = pool.Exec(ctx, "VACUUM (ANALYZE) "+tbl)
		require.NoError(t, err)
	}

	raw, err := auth.NewSessions(pool).Create(ctx, user)
	require.NoError(t, err)
	cookie := &http.Cookie{Name: "pm_session", Value: raw}
	today := wib.Today(now)
	from := today.AddDate(0, 0, -364) // "12 bulan" = 365 days (R9)
	path := "/api/analytics/overview?from=" + wib.Format(from) + "&to=" + wib.Format(today)

	// Sanity: every seeded project is there, with real numbers.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.AddCookie(cookie)
	benchRouter(pool).ServeHTTP(rec, req)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var body analytics.OverviewAnalytics
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	require.Len(t, body.Projects, 11)
	assert.Positive(t, body.Totals.Open)
	assert.Positive(t, body.Totals.Created)
	assert.Positive(t, body.Totals.Done)
	logf("range %s..%s (%s), totals %+v", body.Range.From, body.Range.To, body.Range.Bucket, body.Totals)

	args := []any{user, nil, pgtype.Timestamptz{Time: from, Valid: true}, pgtype.Timestamptz{Time: today.AddDate(0, 0, 1), Valid: true},
		pgtype.Date{Time: time.Date(today.Year(), today.Month(), today.Day(), 0, 0, 0, 0, time.UTC), Valid: true}}
	hasIndex := func() bool {
		var n int
		require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM pg_indexes WHERE indexname = $1`, candidateIndex).Scan(&n))
		return n == 1
	}
	report := func(label string) benchStats {
		warm, cold := measure(t, dbURL, pool, cookie, path)
		plan := explainAnalyze(t, pool, args...)
		logf("\n== %s (%s present: %v)\nwarm n=%d %s\ncold n=%d %s\nSeq Scan on work_items: %v\n-- EXPLAIN (ANALYZE, BUFFERS)\n%s",
			label, candidateIndex, hasIndex(), benchCalls, warm, benchCalls, cold, strings.Contains(plan, "Seq Scan on work_items"), plan)
		assert.LessOrEqual(t, warm.p95, benchBudget, "%s: warm p95", label)
		assert.LessOrEqual(t, cold.p95, benchBudget, "%s: cold p95", label)
		return warm
	}
	base := report("schema as migrated")

	// Per project (3a T7): the Heavy project over 12 months and over the
	// default 90 days (R9: no from/to), without and with a filter, warm and
	// cold (R24: a fresh pool and an empty velocity cache).
	const typePriority = `{"v":1,"filters":{"type":["bug","feature"],"priority":["medium","high","urgent"]}}`
	year := url.Values{"from": {wib.Format(from)}, "to": {wib.Format(today)}}
	yearFiltered := url.Values{"from": {wib.Format(from)}, "to": {wib.Format(today)}, "filter": {typePriority}}
	for _, c := range []struct {
		label string
		q     url.Values
		gate  time.Duration
	}{
		{"project, 12 months, no filter", year, projectYearGate},
		{"project, 12 months, filter type+priority", yearFiltered, projectBudget},
		{"project, 90 days (default), no filter", url.Values{}, projectBudget},
		{"project, 90 days (default), filter type+priority", url.Values{"filter": {typePriority}}, projectBudget},
	} {
		p := "/api/projects/" + res.Heavy.String() + "/analytics?" + c.q.Encode()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, p, nil)
		req.AddCookie(cookie)
		benchRouter(pool).ServeHTTP(rec, req)
		require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		var rep analytics.Report
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &rep))
		assert.Positive(t, rep.Totals.Done, c.label)
		assert.Positive(t, rep.Totals.Created, c.label)
		assert.Len(t, rep.Velocity.Cycles, 6, c.label)
		assert.Len(t, rep.ByAssignee, 9, "%s: 8 members and Tanpa penerima", c.label)
		assert.NotEmpty(t, rep.ByLabel, c.label)
		warm, cold := measure(t, dbURL, pool, cookie, p)
		target := "met"
		if warm.p95 > projectBudget {
			target = "MISSED"
		}
		logf("\n== %s (%s)\ntotals %+v, velocity %s %d cycles\nwarm n=%d %s\ncold n=%d %s\nwarm p95: target %s %s, gate %s", c.label, res.HeavyKey,
			rep.Totals, rep.Velocity.Metric, len(rep.Velocity.Cycles), benchCalls, warm, benchCalls, cold, projectBudget, target, c.gate)
		// The budget (spec §5.5) is the warm p95; the spec asks for the cold
		// one to be reported too. Cold here is a brand-new connection
		// (every statement planned for the first time, empty catalog caches)
		// with an empty velocity cache: the first request after a deploy.
		assert.LessOrEqual(t, warm.p95, c.gate, "%s: warm p95", c.label)
	}
	toTs := pgtype.Timestamptz{Time: today.AddDate(0, 0, 1), Valid: true}
	for _, r := range []struct {
		label string
		from  time.Time
	}{{"12 months", from}, {"90 days", today.AddDate(0, 0, -89)}} {
		fromTs := pgtype.Timestamptz{Time: r.from, Valid: true}
		logf("\n-- EXPLAIN (ANALYZE, BUFFERS) ListAnalyticsHistory, %s\n%s", r.label,
			explainSQL(t, pool, dbq.ListAnalyticsHistorySQL, res.Heavy, fromTs, toTs))
	}
	if os.Getenv("PM_ANALYTICS_BENCH_CANDIDATE") == "1" {
		ddl, label := candidateDDL, "with the candidate index"
		if hasIndex() {
			ddl, label = "DROP INDEX "+candidateIndex, "without the candidate index"
		}
		_, err = pool.Exec(ctx, ddl)
		require.NoError(t, err)
		_, err = pool.Exec(ctx, "ANALYZE work_items")
		require.NoError(t, err)
		other := report(label)
		logf("\nwarm p95 change %s -> %s: %+.1f%%", base.p95.Round(10*time.Microsecond), other.p95.Round(10*time.Microsecond),
			100*(float64(other.p95)-float64(base.p95))/float64(base.p95))
	}
	t.Log("\n" + out.String())
	if f := os.Getenv("PM_ANALYTICS_BENCH_OUT"); f != "" {
		require.NoError(t, os.WriteFile(f, []byte(out.String()), 0o600))
	}
}
