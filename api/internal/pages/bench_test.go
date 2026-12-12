package pages_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db/dbq"
	"pmapp/internal/pages"
	"pmapp/internal/search"
)

// The performance report of the pages (spec §8, `make bench-pages`). Each
// test has a database of its own.
func needBench(t *testing.T) {
	t.Helper()
	if os.Getenv("PM_PAGES_BENCH") != "1" {
		t.Skip("set PM_PAGES_BENCH=1 to run the pages benchmarks")
	}
}

// TestPagesSeedShape: the seed leaves pages as real use would, and nothing of
// its own session.
func TestPagesSeedShape(t *testing.T) {
	e := newEnv(t)
	before := e.countRows(`SELECT count(*) FROM sessions`)
	rep, err := pages.Seed(context.Background(), e.pool, pages.SeedOptions{ProjectID: e.pid, Pages: 10, TextBytes: 100 << 10, BusyPages: 2, Days: 2,
		SessionMinutesPerDay: 3, SaveEvery: 10 * time.Second})
	require.NoError(t, err)
	assert.Equal(t, 10+2*2*18, rep.Saves)
	// The first save of a page and, in a session of 3 minutes, one a minute.
	assert.Equal(t, rep.Events, e.countRows(`SELECT count(*) FROM project_events WHERE type = 'page.updated'`))
	assert.GreaterOrEqual(t, rep.Events, 10+2*2*2)
	assert.LessOrEqual(t, rep.Events, 10+2*2*3)
	assert.Positive(t, rep.WALBytes)
	assert.Positive(t, rep.RevisionsBytes)
	assert.Equal(t, 10, e.countRows(`SELECT count(*) FROM pages WHERE content_rev > 0 AND octet_length(ydoc_state) > octet_length(content_text) AND content_updated_at < now()`))
	assert.Equal(t, 2, e.countRows(`SELECT count(*) FROM pages WHERE content_rev = 37`))
	assert.Equal(t, 2, e.countRows(`SELECT count(*) FROM pages WHERE parent_id IS NOT NULL`))
	assert.InDelta(t, 100<<10, e.countRows(`SELECT sum(octet_length(content_text)) FROM pages`), 5<<10)
	assert.Equal(t, 2, e.countRows(`SELECT count(*) FROM page_revisions`), "one for each busy page, at the start of the second day")
	assert.Zero(t, e.countRows(`SELECT count(*) FROM collab_grants`))
	assert.Equal(t, before, e.countRows(`SELECT count(*) FROM sessions`))

	_, err = pages.Seed(context.Background(), e.pool, pages.SeedOptions{ProjectID: uuid.New()})
	assert.ErrorContains(t, err, "no project")
}

func (e *env) countRows(q string, args ...any) (n int) {
	e.t.Helper()
	require.NoError(e.t, e.pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

// explainTx runs QueryRow's statement under EXPLAIN and keeps the plan: what
// is measured is the generated query itself.
type explainTx struct {
	pgx.Tx
	t    *testing.T
	plan string
}

// updatedRow: the statement changed exactly one row, so the plan measured a
// save and not a miss.
var updatedRow = regexp.MustCompile(`(?m)^Update on pages .*\(actual time=\S+ rows=1(\.00)? loops=1\)`)

type noRow struct{}

func (noRow) Scan(...any) error { return pgx.ErrNoRows }

func (x *explainTx) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	rows, err := x.Tx.Query(ctx, "EXPLAIN (ANALYZE, BUFFERS, WAL) "+sql, args...)
	require.NoError(x.t, err)
	lines, err := pgx.CollectRows(rows, pgx.RowTo[string])
	require.NoError(x.t, err)
	x.plan = strings.Join(lines, "\n")
	return noRow{}
}

// benchWords is n bytes of text with about as many distinct words as notes of
// that length have.
func benchWords(n int) string {
	var b strings.Builder
	for i := 0; b.Len() < n; i++ {
		fmt.Fprintf(&b, "%s%d ", []string{"rapat", "laporan", "pembayaran", "perbaikan", "jadwal", "kontrak"}[i%6], i*i%5000)
	}
	return b.String()[:n]
}

// hostileWords is n bytes of words that all differ: the largest search_vec.
func hostileWords(n int) string {
	var b strings.Builder
	for i := 0; b.Len() < n; i++ {
		b.WriteString(strconv.FormatInt(int64(i)*7919+1e6, 36) + " ")
	}
	return b.String()[:n]
}

func (e *storeEnv) benchReq(base int64, text string, stateBytes int) pages.StoreRequest {
	state := strings.Repeat(fmt.Sprintf("%08d", base), stateBytes/8+1)[:stateBytes]
	return e.docReq(base, state, pdoc(para(text)))
}

// TestStoreExplainUnder100ms: the UPDATE of a save with 128 KiB of text takes
// less than 100 ms (spec §8). The median of eleven decides and the worst one
// is logged with its plan: now and then one save also moves the search
// index's list of pending entries into the index (GIN fastupdate).
func TestStoreExplainUnder100ms(t *testing.T) {
	needBench(t)
	e := newStoreEnv(t)
	ctx := context.Background()
	const textBytes = 128 << 10
	// Among other pages, with statistics, so the plan is the everyday one.
	_, err := pages.Seed(ctx, e.pool, pages.SeedOptions{ProjectID: e.pid, TextBytes: 1 << 20, BusyPages: -1})
	require.NoError(t, err)
	e.exec(`VACUUM (ANALYZE) pages`)
	for rev, c := range []struct {
		label string
		words func(int) string
		state int
	}{
		{"notes", benchWords, 256 << 10},
		{"notes, largest state", benchWords, pages.MaxStateBytes},
		{"only distinct words", hostileWords, 256 << 10},
	} {
		words, state := c.words, c.state
		e.storeAt(time.Now(), e.benchReq(int64(rev), words(textBytes-1)+fmt.Sprint(rev), state))
		require.Equal(t, textBytes, len(e.row().text))
		var ms []float64
		plans := map[float64]string{}
		for i := range 11 {
			tx, err := e.pool.Begin(ctx)
			require.NoError(t, err)
			x := &explainTx{Tx: tx, t: t}
			text := fmt.Sprintf("%03d", i) + words(textBytes-3)
			_, _ = dbq.New(x).UpdatePageContent(ctx, dbq.UpdatePageContentParams{ID: e.page.ID, BaseRev: int64(rev + 1),
				YdocState: []byte(strings.Repeat(fmt.Sprintf("%08d", i), state/8)), ContentSha256: []byte{byte(i)},
				Content: json.RawMessage(pdoc(para(text))), ContentText: text, Editors: []uuid.UUID{e.admin}, LastEditorID: &e.admin,
				Now: pgtype.Timestamptz{Time: time.Now(), Valid: true}, Emits: true})
			require.NoError(t, tx.Commit(ctx)) // committed, so dead rows gather as they do in use
			e.exec(`UPDATE pages SET content_rev = $2 WHERE id = $1`, e.page.ID, rev+1)
			require.Regexp(t, updatedRow, x.plan)
			_, after, ok := strings.Cut(x.plan, "Execution Time: ")
			require.True(t, ok, x.plan)
			var v float64
			_, err = fmt.Sscanf(after, "%f", &v)
			require.NoError(t, err)
			ms = append(ms, v)
			plans[v] = x.plan
		}
		runs := fmt.Sprintf("%.1f", ms)
		slices.Sort(ms)
		median, worst := ms[len(ms)/2], ms[len(ms)-1]
		t.Logf("store UPDATE, 128 KiB of text (%s), state %d KiB, 11 runs in ms: %s; median %.1f, worst %.1f\nmedian run:\n%s\nworst run:\n%s",
			c.label, state>>10, runs, median, worst, plans[median], plans[worst])
		assert.Less(t, median, 100.0, c.label)
	}

	// The whole save: decode, normalise, the transaction.
	var all []time.Duration
	for rev := int64(3); rev < 33; rev++ {
		req := e.benchReq(rev, fmt.Sprintf("%03d", rev)+benchWords(textBytes-3), 256<<10)
		t0 := time.Now()
		e.storeAt(t0, req)
		all = append(all, time.Since(t0))
	}
	slices.Sort(all)
	t.Logf("whole Store, 128 KiB of text, state 256 KiB, n=30: p50 %s p95 %s max %s", quantile(all, .5), quantile(all, .95), all[len(all)-1])
}

func quantile(sorted []time.Duration, p float64) time.Duration {
	return sorted[max(0, int(float64(len(sorted))*p+0.9999999)-1)].Round(10 * time.Microsecond)
}

// TestHundredSavesAtMostTwoEvents: 100 saves in 60 s make at most two
// page.updated events, wherever in the page's own minute they start.
func TestHundredSavesAtMostTwoEvents(t *testing.T) {
	needBench(t)
	e := newStoreEnv(t)
	t0 := time.Now().Add(-24 * time.Hour)
	rev := int64(0)
	// sinceLast: the content event before the first save (0: never one).
	for run, sinceLast := range []time.Duration{0, time.Hour, 30 * time.Second, 59*time.Second + 500*time.Millisecond} {
		at := t0.Add(time.Duration(run) * 2 * time.Hour)
		if sinceLast > 0 {
			e.storeAt(at.Add(-sinceLast), e.req(rev, fmt.Sprintf("sebelum %d", rev)))
			rev++
		}
		before := len(e.pageEvents())
		for i := range 100 {
			e.storeAt(at.Add(time.Duration(i)*60*time.Second/99), e.req(rev, fmt.Sprintf("simpan %d", rev)))
			rev++
		}
		n := len(e.pageEvents()) - before
		t.Logf("100 saves in 60 s, last event %s before: %d page.updated", sinceLast, n)
		assert.LessOrEqual(t, n, 2, "last event %s before", sinceLast)
	}
}

// TestThirtyDaySimulationReport seeds the spec's project (10,000 items,
// 30,000 comments, 200 pages with 5 MiB of text, five of them edited an hour
// a day for 30 days) and reports what that costs; then the search over it.
func TestThirtyDaySimulationReport(t *testing.T) {
	needBench(t)
	e := newEnv(t)
	ctx := context.Background()
	pid, err := search.Seed(ctx, e.pool, search.SeedOptions{ProjectKey: "SRCH", Items: 10000, Comments: 30000, CreatorEmail: "a@x.test"})
	require.NoError(t, err)
	start := time.Now()
	rep, err := pages.Seed(ctx, e.pool, pages.SeedOptions{ProjectID: pid})
	require.NoError(t, err)
	const editorHours = 5 * 30
	size := func(rel string) string {
		var s string
		require.NoError(t, e.pool.QueryRow(ctx, `SELECT pg_size_pretty(pg_total_relation_size($1::regclass))`, rel).Scan(&s))
		return s
	}
	var busyState, busyText int
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT avg(octet_length(ydoc_state))::int, avg(octet_length(content_text))::int FROM pages WHERE content_rev > 1`).Scan(&busyState, &busyText))
	var storage string
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT attstorage::text FROM pg_attribute WHERE attrelid = 'pages'::regclass AND attname = 'ydoc_state'`).Scan(&storage))
	revisions := e.countRows(`SELECT count(*) FROM page_revisions`)
	t.Logf(`30 days of 5 pages, one editor-hour a day each, a save every 10 s (%s of work)
saves %d, page.updated %d (%.2f a minute and page while somebody types)
busy pages at the end: state %d KiB, text %d KiB; ydoc_state storage %q (e = EXTERNAL)
page_revisions %d bytes = %s in %d revisions (%d KiB each); likely a lower bound: the seed's small vocabulary compresses better than prose
WAL %d bytes = %.0f MiB per editor-hour, %.0f KiB a save (whole server: an upper bound)
pages with TOAST and indexes: %s`,
		time.Since(start).Round(time.Second), rep.Saves, rep.Events, float64(rep.Events-200)/(editorHours*60),
		busyState>>10, busyText>>10, storage, rep.RevisionsBytes, size("page_revisions"), revisions, int(rep.RevisionsBytes)/max(1, revisions)>>10,
		rep.WALBytes, float64(rep.WALBytes)/editorHours/(1<<20), float64(rep.WALBytes)/float64(rep.Saves-200)/(1<<10), size("pages"))
	assert.Equal(t, 200+5*30*360, rep.Saves)
	assert.Equal(t, 5*29, revisions, "one at the start of every further day")

	t.Run("WAL of one save", func(t *testing.T) { reportSaveWAL(t, e) })
	t.Run("search p95 under 100 ms", func(t *testing.T) { searchP95(t, e) })
}

// reportSaveWAL measures the log around single saves of a busy page. Other
// databases write to the same log, but not during most of the saves: the
// median is clean of them.
func reportSaveWAL(t *testing.T, e *env) {
	ctx := context.Background()
	var id, pid uuid.UUID
	var rev int64
	var state, content []byte
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT id, project_id, content_rev, ydoc_state, content FROM pages WHERE content_rev > 1
		ORDER BY abs(octet_length(content_text) - 26214) LIMIT 1`).Scan(&id, &pid, &rev, &state, &content))
	e.grantFor(id, e.admin, e.sessionOf(e.c), "write", time.Now().Add(time.Hour))
	lsn := func() (n int64) {
		require.NoError(t, e.pool.QueryRow(ctx, `SELECT (pg_current_wal_insert_lsn() - '0/0'::pg_lsn)::bigint`).Scan(&n))
		return n
	}
	se := &storeEnv{env: e, page: meta{ID: id, ProjectID: pid}}
	var diffs []int64
	at := time.Now()
	for i := range 100 {
		state[i]++
		doc := strings.Replace(string(content), `"text": "`, fmt.Sprintf(`"text": "%03d `, i), 1)
		before := lsn()
		se.storeAt(at.Add(time.Duration(i)*time.Second/2), se.docReq(rev+int64(i), string(state), doc)) // one event in all
		diffs = append(diffs, lsn()-before)
	}
	slices.Sort(diffs)
	t.Logf("WAL of one save (state %d KiB, document %d KiB as JSON): median %.1f KiB, lowest %.1f, highest %.1f; %.0f MiB per editor-hour at a save every 10 s",
		len(state)>>10, len(content)>>10, float64(diffs[50])/1024, float64(diffs[0])/1024, float64(diffs[99])/1024, float64(diffs[50])*360/(1<<20))
}

// searchP95 runs the Fase 2 benchmark queries through the whole api, five
// times each, by enough users to stay under 60 searches a minute.
func searchP95(t *testing.T, e *env) {
	ctx := context.Background()
	for _, tbl := range []string{"work_items", "comments", "projects", "project_members", "statuses", "pages"} {
		e.exec("VACUUM (ANALYZE) " + tbl) // as autovacuum does once a bulk load settles
	}
	raw, err := os.ReadFile("../search/testdata/queries.txt")
	require.NoError(t, err)
	var queries []string
	for line := range strings.Lines(string(raw)) {
		if line = strings.TrimSpace(line); line != "" && !strings.HasPrefix(line, "#") {
			_, q, ok := strings.Cut(line, "\t")
			require.True(t, ok, line)
			queries = append(queries, q)
		}
	}
	require.Len(t, queries, 50)
	cookies := make([]string, 0, 6)
	for i := range cap(cookies) {
		cookies = append(cookies, e.cookieOf(e.user(fmt.Sprintf("cari%d@x.test", i), fmt.Sprintf("Cari %d", i), "member")).Value)
	}
	measure := func(label string) time.Duration {
		var all []time.Duration
		withPages := 0
		for i := range 5 * len(queries) {
			c := *e.c
			c.Value = cookies[i%len(cookies)]
			t0 := time.Now()
			rec := e.do("GET", "/api/search?q="+url.QueryEscape(queries[i%len(queries)]), "", &c)
			all = append(all, time.Since(t0))
			require.Equal(t, 200, rec.Code, rec.Body.String())
			var out struct{ Pages []json.RawMessage }
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
			if len(out.Pages) > 0 {
				withPages++
			}
		}
		slices.Sort(all)
		t.Logf("GET /api/search %s: n=%d (%d with pages) p50 %s p95 %s max %s", label, len(all), withPages, quantile(all, .5), quantile(all, .95), all[len(all)-1])
		return quantile(all, .95)
	}
	assert.Less(t, measure("with 200 pages"), 100*time.Millisecond)
	// The same without them, for the price of the pages.
	_, err = e.pool.Exec(ctx, `UPDATE pages SET deleted_at = now()`)
	require.NoError(t, err)
	e.exec("VACUUM (ANALYZE) pages")
	for i := range cookies { // new users: the first ones have used up their minute
		cookies[i] = e.cookieOf(e.user(fmt.Sprintf("lagi%d@x.test", i), fmt.Sprintf("Lagi %d", i), "member")).Value
	}
	measure("without pages")
}
