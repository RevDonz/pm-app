package search_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/search"
	"pmapp/internal/testutil"
)

type pageHit struct {
	Page struct {
		ID        uuid.UUID `json:"id"`
		Title     string    `json:"title"`
		ProjectID uuid.UUID `json:"project_id"`
	} `json:"page"`
	Project struct {
		ID    uuid.UUID `json:"id"`
		Key   string    `json:"key"`
		Name  string    `json:"name"`
		Emoji string    `json:"emoji"`
	} `json:"project"`
	Match   string    `json:"match"`
	Snippet []segment `json:"snippet"`
}

// page inserts a page with its stored text; set is extra SQL assignments.
func (e *env) page(p uuid.UUID, title, text, set string) uuid.UUID {
	e.t.Helper()
	id := newID()
	e.exec(`INSERT INTO pages (id, project_id, title, sort_key, content_text) VALUES ($1, $2, $3, 'a', $4)`, id, p, title, text)
	if set != "" {
		e.exec(`UPDATE pages SET `+set+` WHERE id = $1`, id)
	}
	return id
}

// pagesRaw calls GET /api/search, requires 200 and returns pages with the body.
func (e *env) pagesRaw(c *http.Cookie, q string, kv ...string) ([]pageHit, string) {
	e.t.Helper()
	v := url.Values{"q": {q}}
	for i := 0; i+1 < len(kv); i += 2 {
		v.Set(kv[i], kv[i+1])
	}
	rec := e.get(c, "/api/search?"+v.Encode())
	require.Equal(e.t, 200, rec.Code, "%q: %s", q, rec.Body.String())
	var out struct{ Pages []pageHit }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out))
	require.NotNil(e.t, out.Pages, "pages is an array, never null: %s", rec.Body.String())
	return out.Pages, rec.Body.String()
}

func (e *env) pages(c *http.Cookie, q string, kv ...string) []pageHit {
	e.t.Helper()
	hits, _ := e.pagesRaw(c, q, kv...)
	return hits
}

func pageTitles(hits []pageHit) []string {
	out := []string{}
	for _, h := range hits {
		out = append(out, h.Page.Title)
	}
	return out
}

func TestSearchPagesTitleAndContent(t *testing.T) {
	e := newEnv(t)
	p := e.project("HAL", false)
	rapat := e.page(p, "Rapat Mingguan", "agenda biasa", "")
	e.page(p, "Catatan", "semua pekerjaan diperbaiki hari ini", "")
	e.page(p, "Lain", "tidak ada apa-apa", "")

	hits := e.pages(e.c, "rapat")
	require.Len(t, hits, 1)
	h := hits[0]
	assert.Equal(t, rapat, h.Page.ID)
	assert.Equal(t, "Rapat Mingguan", h.Page.Title)
	assert.Equal(t, p, h.Page.ProjectID)
	assert.Equal(t, []any{p, "HAL", "Proyek HAL", "📦"}, []any{h.Project.ID, h.Project.Key, h.Project.Name, h.Project.Emoji})
	assert.Equal(t, "title", h.Match)
	assert.Nil(t, h.Snippet)
	assert.Equal(t, []string{"Rapat Mingguan"}, pageTitles(e.pages(e.c, "ingg")), "part of a title word")

	hits = e.pages(e.c, "perbaiki")
	require.Len(t, hits, 1)
	assert.Equal(t, "Catatan", hits[0].Page.Title)
	assert.Equal(t, "content", hits[0].Match)
	assert.Contains(t, hits[0].Snippet, segment{Text: "diperbaiki", Hit: true})
	assert.Empty(t, e.pages(e.c, "tidakadasamasekali"))
}

// Title hits first, then the better content match, then the page touched
// last, where saving the content counts as touching it.
func TestSearchPagesRanking(t *testing.T) {
	e := newEnv(t)
	p := e.project("HAL", false)
	day := func(n int) string { return fmt.Sprintf("now() - interval '%d day'", n) }
	e.page(p, "lama", "anggaran", "updated_at = "+day(9))
	e.page(p, "baru disimpan", "anggaran", "updated_at = "+day(30)+", content_updated_at = "+day(1))
	e.page(p, "sering", strings.Repeat("anggaran ", 40), "updated_at = "+day(20))
	e.page(p, "Anggaran 2027", "", "updated_at = "+day(60))
	assert.Equal(t, []string{"Anggaran 2027", "sering", "baru disimpan", "lama"}, pageTitles(e.pages(e.c, "anggaran")))
	for i := 0; i < 8; i++ {
		e.page(p, "selintas", "anggaran", "")
	}
	assert.Equal(t, []string{"Anggaran 2027", "sering", "selintas", "selintas", "selintas"}, pageTitles(e.pages(e.c, "anggaran")), "ranked before the limit")
}

// The page whose title is the query, however many newer titles contain it.
func TestSearchPagesExactTitleFirst(t *testing.T) {
	e := newEnv(t)
	p := e.project("HAL", false)
	e.page(p, "Rapat", "", "updated_at = now() - interval '90 day'")
	e.page(p, "100%", "", "updated_at = now() - interval '90 day'")
	for i := 1; i <= 6; i++ {
		e.page(p, fmt.Sprintf("Rapat bagian %d", i), strings.Repeat("rapat ", 30), "")
		e.page(p, fmt.Sprintf("100%% bagian %d", i), "", "")
	}
	// Also when more pages than are ranked for their words are newer.
	e.exec(`INSERT INTO pages (id, project_id, title, sort_key, content_text)
	        SELECT gen_random_uuid(), $1, 'Rapat ke-' || g, 'a', '' FROM generate_series(1, 150) g`, p)
	for q, want := range map[string]string{"rapat": "Rapat", "RAPAT": "Rapat", "100%": "100%"} {
		hits := e.pages(e.c, q)
		require.Len(t, hits, 5, q)
		assert.Equal(t, want, hits[0].Page.Title, q)
	}
}

// A title hit beyond the pages ranked for their words has its real rank.
func TestSearchPagesTitleHitKeepsItsRank(t *testing.T) {
	e := newEnv(t)
	p := e.project("HAL", false)
	e.exec(`INSERT INTO pages (id, project_id, title, sort_key, content_text, updated_at)
	        SELECT gen_random_uuid(), $1, 'catatan', 'a', 'rapat', now() FROM generate_series(1, 150)`, p)
	e.page(p, "Rapat kuat", strings.Repeat("rapat ", 50), "updated_at = now() - interval '20 day'")
	e.page(p, "Rapat lemah", "", "updated_at = now() - interval '10 day'")
	assert.Equal(t, []string{"Rapat kuat", "Rapat lemah"}, pageTitles(e.pages(e.c, "rapat"))[:2])
}

// Pages are an extra: when their query takes too long the tasks still come.
func TestSearchPagesTimeoutKeepsItems(t *testing.T) {
	e := newEnv(t)
	logs := captureLog(t)
	p := e.project("TO", false)
	e.item(p, 1, "rahasiadapur", "", "")
	e.page(p, "rahasiadapur", "", "")
	ctx := context.Background()
	tx, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	t.Cleanup(func() { _ = tx.Rollback(ctx) })
	_, err = tx.Exec(ctx, `LOCK TABLE pages IN ACCESS EXCLUSIVE MODE`)
	require.NoError(t, err)
	start := time.Now()
	hits, body := e.pagesRaw(e.c, "rahasiadapur")
	assert.GreaterOrEqual(t, time.Since(start), 900*time.Millisecond)
	assert.Less(t, time.Since(start), 10*time.Second)
	assert.Empty(t, hits)
	assert.Contains(t, body, "TO-1")
	require.NoError(t, tx.Rollback(ctx))
	assert.Contains(t, logs.String(), "search: pages timed out")
	assert.NotContains(t, logs.String(), "rahasiadapur")
	assert.Len(t, e.pages(e.c, "rahasiadapur"), 1)
}

func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	buf, old := &bytes.Buffer{}, slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(buf, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })
	return buf
}

// Nothing of a deleted page or of a page in a hidden project: no title, no
// id, no text, whatever the query or the filter.
func TestSearchPagesDeletedHidden(t *testing.T) {
	e := newEnv(t)
	p := e.project("HAL", false)
	gone := e.page(p, "Rahasia terhapus", "isi rahasia", "deleted_at = now()")
	live := e.page(p, "Rahasia tampil", "isi rahasia", "")
	owner := e.user("pemilik", "member")
	hidden := newID()
	e.exec(`INSERT INTO projects (id, key, name, is_private, created_by) VALUES ($1, 'HIDE', 'Tersembunyi', true, $2)`, hidden, owner)
	e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, hidden, owner)
	secret := e.page(hidden, "Rahasia privat", "isi rahasia", "")
	for _, kv := range [][]string{nil, {"project_id", hidden.String()}, {"scope", "archived"}, {"scope", "intake"}} {
		hits, body := e.pagesRaw(e.c, "rahasia", kv...)
		for _, leak := range []string{gone.String(), secret.String(), "terhapus", "privat", "Tersembunyi"} {
			assert.NotContains(t, body, leak, kv)
		}
		if kv == nil {
			require.Len(t, hits, 1)
			assert.Equal(t, live, hits[0].Page.ID)
		} else {
			assert.Empty(t, hits, kv)
		}
	}
}

func TestSearchPagesScopes(t *testing.T) {
	e := newEnv(t)
	live, old := e.project("LIV", false), e.project("OLD", false)
	e.page(live, "Panduan hidup", "", "")
	e.page(old, "Panduan arsip", "", "")
	e.page(old, "Panduan buang", "", "deleted_at = now()")
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, old)
	assert.Equal(t, []string{"Panduan hidup"}, pageTitles(e.pages(e.c, "panduan")))
	assert.Equal(t, []string{"Panduan hidup"}, pageTitles(e.pages(e.c, "panduan", "scope", "active")))
	assert.Equal(t, []string{"Panduan arsip"}, pageTitles(e.pages(e.c, "panduan", "scope", "archived")))
	assert.Empty(t, e.pages(e.c, "panduan", "scope", "intake"))
}

// G70: only the first 128 KiB of a page is searchable.
func TestSearchPagesAfter128KiBNotIndexed(t *testing.T) {
	e := newEnv(t)
	p := e.project("HAL", false)
	fill := strings.Repeat("kata ", 131072/5)
	e.page(p, "Panjang", fill+" ujungunik", "")
	e.page(p, "Pas", fill[:131072-20]+" batasunik", "")
	assert.Empty(t, e.pages(e.c, "ujungunik"))
	hits := e.pages(e.c, "batasunik")
	require.Equal(t, []string{"Pas"}, pageTitles(hits))
	for _, s := range hits[0].Snippet {
		assert.False(t, s.Hit, "beyond what the snippet reads: the beginning of the text")
	}
}

func TestSearchPagesVisibilityMatrix(t *testing.T) {
	e, f := visEnv(t)
	for _, p := range f.Projects() {
		e.page(p, "matriks judul", "", "")
		e.page(p, "lain", "matriks isi", "")
	}
	for _, u := range f.Users() {
		c := e.cookie(u)
		want := map[uuid.UUID]int{}
		for _, p := range f.Projects() {
			if f.Expect(u, p) {
				want[p] = 2
			}
		}
		got := map[uuid.UUID]int{}
		// One project at a time too: LIMIT 5 is below 3 × 2.
		for _, p := range f.Projects() {
			for _, h := range e.pages(c, "matriks", "project_id", p.String()) {
				assert.Equal(t, p, h.Page.ProjectID)
				assert.Equal(t, p, h.Project.ID)
				got[p]++
			}
		}
		assert.Equal(t, want, got)
		for _, h := range e.pages(c, "matriks") {
			assert.True(t, f.Expect(u, h.Page.ProjectID))
		}
	}
}

// Hidden matches outnumber every limit of the query and are newer: the one
// visible page is found all the same, so visibility comes before any LIMIT.
func TestSearchPagesVisibilityBeforeLimit(t *testing.T) {
	e := newEnv(t)
	owner := e.user("pemilik", "member")
	hidden := newID()
	e.exec(`INSERT INTO projects (id, key, name, is_private, created_by) VALUES ($1, 'HIDE', 'H', true, $2)`, hidden, owner)
	e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, hidden, owner)
	e.exec(`INSERT INTO pages (id, project_id, title, sort_key, content_text, updated_at)
	        SELECT gen_random_uuid(), $1, 'kunci abcxqzrtvdef', 'a', 'kunci kunci bocorkan', now() + interval '1 hour' FROM generate_series(1, 300)`, hidden)
	vis := e.project("VIS", false)
	e.page(vis, "zzxqzrtvzz", "satu kunci di isi, bocorkan", "updated_at = now() - interval '30 day'")
	for q, match := range map[string]string{"kunci": "content", "bocorkan": "content", "xqzrtv": "title"} {
		hits := e.pages(e.c, q)
		require.Equal(t, []string{"zzxqzrtvzz"}, pageTitles(hits), q)
		assert.Equal(t, match, hits[0].Match, q)
	}
}

// A title hit is never pushed out by many newer content hits.
func TestSearchPagesTitleHitAmongManyContentHits(t *testing.T) {
	e := newEnv(t)
	p := e.project("HAL", false)
	e.exec(`INSERT INTO pages (id, project_id, title, sort_key, content_text, updated_at)
	        SELECT gen_random_uuid(), $1, 'catatan', 'a', 'pekan ini rapat tahunan', now() FROM generate_series(1, 400)`, p)
	e.page(p, "Rapat tahunan", "", "updated_at = now() - interval '300 day'")
	for _, q := range []string{"rapat", "rapat tah", "tahunan rapat", "rapat!"} {
		hits := e.pages(e.c, q)
		require.Len(t, hits, 5, q)
		assert.Equal(t, "Rapat tahunan", hits[0].Page.Title, q)
		assert.Equal(t, "title", hits[0].Match, q)
		assert.Equal(t, "content", hits[1].Match, q)
	}
}

func TestSearchPagesPlanInlinesVisibility(t *testing.T) {
	e := newEnv(t)
	pid := newID()
	for _, project := range []*uuid.UUID{nil, &pid} {
		for _, q := range []string{"login", "login gagal", "ab"} {
			testutil.RequireInlinedVisibility(t, testutil.Explain(t, e.pool, search.SearchPagesSQL, search.SearchPagesArgs(e.admin, q, project)...))
			token := auth.User{ID: e.admin, Token: &auth.TokenGrant{ID: newID()}}
			testutil.RequireInlinedVisibility(t, testutil.Explain(t, e.pool, search.SearchPagesSQL, search.SearchPagesArgsFor(token, q, project)...))
		}
	}
}

func TestSearchPagesPlanUsesIndexes(t *testing.T) {
	e := newEnv(t)
	p := e.project("PERF", false)
	e.exec(`INSERT INTO pages (id, project_id, title, sort_key, content_text)
	        SELECT gen_random_uuid(), $1, 'judul nomor ' || g, 'a' || g, 'isi panjang ' || md5(g::text) FROM generate_series(1, 3000) g`, p)
	e.exec(`VACUUM ANALYZE pages`)
	plan := testutil.Explain(t, e.pool, search.SearchPagesSQL, search.SearchPagesArgs(e.admin, "zzqx unik", nil)...)
	for _, idx := range []string{"pages_search_idx", "pages_title_trgm_idx"} {
		assert.Contains(t, plan, idx, plan)
	}

	// A word that is on every page: still the index, because a scan would read
	// every page's search_vec.
	ctx := context.Background()
	tx, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(ctx) //nolint:errcheck
	_, err = tx.Exec(ctx, search.PagesPlanner)
	require.NoError(t, err)
	rows, err := tx.Query(ctx, "EXPLAIN "+search.SearchPagesSQL, search.SearchPagesArgs(e.admin, "panjang", nil)...)
	require.NoError(t, err)
	lines, err := pgx.CollectRows(rows, pgx.RowTo[string])
	require.NoError(t, err)
	plan = strings.Join(lines, "\n")
	assert.Contains(t, plan, "pages_search_idx", plan)
	assert.NotContains(t, plan, "Seq Scan on pages", plan)
	assert.NotContains(t, plan, "JIT", plan)
}

func TestSearchPagesHostileQueriesNever500(t *testing.T) {
	e := newEnv(t)
	p := e.project("HQ", false)
	e.page(p, "100% selesai", "naïve café", "")
	e.page(p, "1000 halaman", "biasa", "")
	e.page(p, "", "tanpa judul", "")
	for _, q := range []string{`'`, `&&&`, `a:*`, `\`, `100%`, `_`, `!!!`, `(foo`, `foo | bar`, `<b>x</b>`, `🙂`, `naïve`,
		`a & | ! ( ) : * < > <-> <2>`, `%_%`, `\\%`, `''''`, `x:A`, `:*`, `-1`, `0`, `HQ-0`, `HQ-2147483648`, `1e5`} {
		e.pages(e.c, q) // requires 200 and an array
	}
	assert.Equal(t, []string{"100% selesai"}, pageTitles(e.pages(e.c, "100%")), "not 1000")
	for _, q := range []string{"_", "%", "___"} {
		assert.Empty(t, e.pages(e.c, q), q)
	}
	assert.Equal(t, []string{"100% selesai"}, pageTitles(e.pages(e.c, "naïve")))
	hits := e.pages(e.c, "tanpa")
	require.Len(t, hits, 1)
	assert.Equal(t, "", hits[0].Page.Title, "an untitled page keeps its empty title; the web words it")
}

func TestSearchPagesProjectFilterAndLimit(t *testing.T) {
	e := newEnv(t)
	a, b := e.project("AAA", false), e.project("BBB", false)
	for i := 0; i < 7; i++ {
		e.page(a, fmt.Sprintf("Notulen %d", i), "", "")
	}
	e.page(b, "Notulen B", "", "")
	assert.Len(t, e.pages(e.c, "notulen"), 5)
	assert.Len(t, e.pages(e.c, "notulen", "limit", "50"), 5, "limit is for the items")
	assert.Len(t, e.pages(e.c, "notulen", "project_id", a.String()), 5)
	assert.Equal(t, []string{"Notulen B"}, pageTitles(e.pages(e.c, "notulen", "project_id", b.String())))
	assert.Empty(t, e.pages(e.c, "notulen", "project_id", newID().String()))
}

func TestSearchPagesSnippetIsText(t *testing.T) {
	e := newEnv(t)
	p := e.project("HAL", false)
	e.page(p, "Catatan", "<b>x</b> kata \u0001palsu\u0002 <script>alert(1)</script>", "")
	hits, body := e.pagesRaw(e.c, "kata")
	require.Len(t, hits, 1)
	assert.NotContains(t, body, "<b>")
	assert.NotContains(t, body, "<script>")
	text := ""
	for _, s := range hits[0].Snippet {
		text += s.Text
		assert.Equal(t, s.Text == "kata", s.Hit, "only the word itself is a hit: %q", s.Text)
	}
	assert.Contains(t, text, "kata palsu")
}

// The worst that members can plant: a few hundred pages at the 128 KiB
// ceiling, all distinct words or all the same one, and a query of a hundred
// terms. The search stays far from its 3 s timeout.
func TestSearchPagesHugeDocumentsAreCapped(t *testing.T) {
	e := newEnv(t)
	p := e.project("HD", false)
	e.exec(`INSERT INTO pages (id, project_id, title, sort_key, content_text)
	        SELECT gen_random_uuid(), $1, 'dokumen', 'a', left(repeat('raksasa a ', 2000) || w.words, 131072)
	        FROM generate_series(1, 150) g, LATERAL (SELECT string_agg(md5(g * 100000 + i || ''), ' ') AS words FROM generate_series(1, 4000) i) w`, p)
	e.exec(`VACUUM ANALYZE pages`)
	for _, q := range []string{"raksasa", strings.TrimSpace(strings.Repeat("a ", 100)), "raksasa tidakada"} {
		start := time.Now()
		hits := e.pages(e.c, q)
		assert.Less(t, time.Since(start), 10*time.Second, q)
		if q != "raksasa tidakada" {
			require.Len(t, hits, 5, q)
		}
		for _, h := range hits {
			n := 0
			for _, s := range h.Snippet {
				n += len(s.Text)
			}
			assert.Less(t, n, 1000, "the snippet stays short")
		}
	}
}
