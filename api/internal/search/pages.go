package search

import (
	"context"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// PageLimit is how many pages a search returns (§5.6.5); limit= is for items.
const PageLimit = 5

// pageCandidates is how many of the pages whose words match are looked at
// closely, the ones touched last: is it a title hit, and its ts_rank, which
// reads the page's whole search_vec. A common word is on thousands of pages,
// and one at the 128 KiB ceiling costs far more than most.
const pageCandidates = "100"

// visiblePages is the FROM of both branches of searchPagesSQL, and the only
// way a page reaches them: its project and the visibility join (inlined by
// the planner, like visibleFrom's).
const visiblePages = `
     FROM pages pg
     JOIN projects p ON p.id = pg.project_id
     JOIN pm_visible_project_ids($1::uuid) v ON v.project_id = pg.project_id`

// pagesWhere filters pg and p by $5 (project_id, only narrows) and $6
// (scope). A page has no archive of its own: it follows its project.
const pagesWhere = `
       AND pg.deleted_at IS NULL
       AND ($5::uuid IS NULL OR pg.project_id = $5::uuid)
       AND CASE $6::text WHEN 'active' THEN p.archived_at IS NULL
                         WHEN 'archived' THEN p.archived_at IS NOT NULL
                         ELSE false END`

// headlineTSQ is tsq for $8.
const headlineTSQ = `(to_tsquery('simple', NULLIF($8::text, '')) || to_tsquery('indonesian', NULLIF($8::text, '')))`

// titleWords: all words of $3 are in the title.
const titleWords = `($3::text <> '' AND to_tsvector('simple', pg.title) @@ ` + tsq + `)`

// pageTouched is when a page last changed: saving the content does not move
// updated_at (title and position do).
const pageTouched = `GREATEST(pg.updated_at, pg.content_updated_at)`

// searchPagesSQL finds pages, in a statement of its own. Parameters:
//
//	$1 user id            $5 project_id or NULL (only narrows)
//	$2 q, LIKE-escaped    $6 scope: active | archived
//	$3 tsquery text ("")  $7 limit
//	$4 trigram branch on (q has ≥ 3 letters or digits)
//	$8 the distinct words of $3 joined with OR, for ts_headline
//	$9 the longest word of q, or "" when q is one word or all are short
//
// One branch per matcher, so each uses its index (pages_search_idx,
// pages_title_trgm_idx), and each has its LIMIT after visibility and scope.
// Title hits have a branch of their own, so newer content hits never push
// them out: q as it stands anywhere in the title, or all its words in any
// order ($9 finds those by trigram; parsing the title of every page whose
// words match would cost 30 ms more for a word that is on 10,000 pages). For a
// q of only one- and two-letter words that branch is off: then a title hit is
// found among the pageCandidates.
// Ranked: title hit, ts_rank, last touched. The content is read for the
// returned content hits only, and of those the first headlineMaxChars.
// ts_headline gets the words as an OR: with AND it looks for every shortest
// stretch holding all words, which takes it 10 s for a page of "a a a …" and
// a query of a hundred times "a"; with OR the same takes 50 ms, and it still
// picks a passage with many of the words.
const searchPagesSQL = `
WITH hits AS (
    (SELECT pg.id, false AS in_title, true AS word_hit` + visiblePages + `
     WHERE $3::text <> '' AND pg.search_vec @@ ` + tsq + pagesWhere + `
     ORDER BY ` + pageTouched + ` DESC
     LIMIT ` + pageCandidates + `)
    UNION ALL
    (SELECT pg.id, true, false` + visiblePages + `
     WHERE $4::boolean
       AND (pg.title ILIKE '%' || $2::text || '%' ESCAPE '\'
            OR ($9::text <> '' AND pg.title ILIKE '%' || $9::text || '%' AND ` + titleWords + `))` + pagesWhere + `
     ORDER BY ` + pageTouched + ` DESC
     LIMIT $7::int)
),
best AS (
    SELECT h.id, bool_or(h.in_title) AS in_title, bool_or(h.word_hit) AS word_hit FROM hits h GROUP BY h.id
),
top AS (
    SELECT pg.id, pg.project_id, pg.title, (b.in_title OR ` + titleWords + `) AS title_hit, ` + pageTouched + ` AS touched,
           CASE WHEN b.word_hit THEN ts_rank(pg.search_vec, ` + tsq + `) ELSE 0 END AS rank
    FROM best b JOIN pages pg ON pg.id = b.id
    ORDER BY title_hit DESC, rank DESC, touched DESC, pg.id
    LIMIT $7::int
)
SELECT t.id, t.title, p.id, p.key, p.name, p.emoji,
       CASE WHEN t.title_hit THEN 'title' ELSE 'content' END,
       CASE WHEN NOT t.title_hit THEN
           (SELECT ts_headline('indonesian', translate(left(pg.content_text, ` + headlineMaxChars + `), chr(1) || chr(2), ''), ` + headlineTSQ + `, ` + headlineOpts + `)
            FROM pages pg WHERE pg.id = t.id)
       END
FROM top t
JOIN projects p ON p.id = t.project_id
ORDER BY t.title_hit DESC, t.rank DESC, t.touched DESC, t.id`

// pagesPlanner makes searchPagesSQL use pages_search_idx also for a word that
// is on most pages. The planner would rather scan the table then, not knowing
// that the test reads every page's search_vec from TOAST: 0.35 s instead of
// 10 ms on 10,000 pages. It must come after every other query of the
// transaction. No jit: it would compile for a cost that the setting inflates.
const pagesPlanner = `SET LOCAL enable_seqscan = off; SET LOCAL jit = off`

// PageRef is the page of a hit. Title may be "" (untitled).
type PageRef struct {
	ID        uuid.UUID `json:"id"`
	Title     string    `json:"title"`
	ProjectID uuid.UUID `json:"project_id"`
}

// PageHit is one page of a search. Match is "title" or "content"; Snippet is
// null for a title match.
type PageHit struct {
	Page    PageRef    `json:"page"`
	Project ProjectRef `json:"project"`
	Match   string     `json:"match"`
	Snippet []Segment  `json:"snippet"`
}

// pageArgs are the arguments of searchPagesSQL.
func pageArgs(user uuid.UUID, p params) []any {
	longest := ""
	for _, w := range tokens(p.q) {
		if w != p.q && wordRunes(w) >= trigramMinWordRunes && wordRunes(w) > wordRunes(longest) {
			longest = w
		}
	}
	return []any{user, p.esc, p.tsq, p.trigram, p.projectID, string(p.scope), PageLimit, anyWord(p.tsq), longest}
}

// anyWord turns the AND query tsq of searchTSQuery into an OR of its distinct
// words.
func anyWord(tsq string) string {
	seen := map[string]bool{}
	var out []string
	for _, w := range strings.Split(tsq, " & ") {
		if !seen[w] {
			seen[w] = true
			out = append(out, w)
		}
	}
	return strings.Join(out, " | ")
}

// runPages executes searchPagesSQL for user, in rank order. There are no
// pages in the intake scope, and none without a word to match.
func runPages(ctx context.Context, tx pgx.Tx, user uuid.UUID, p params) ([]PageHit, error) {
	out := []PageHit{}
	if p.scope == ScopeIntake || (p.tsq == "" && !p.trigram) {
		return out, nil
	}
	if _, err := tx.Exec(ctx, pagesPlanner); err != nil {
		return nil, fmt.Errorf("search: pages planner: %w", err)
	}
	// DescribeExec: planned with the actual values, see run.
	rows, err := tx.Query(ctx, searchPagesSQL, append([]any{pgx.QueryExecModeDescribeExec}, pageArgs(user, p)...)...)
	if err != nil {
		return nil, fmt.Errorf("search: pages: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var h PageHit
		var snippet *string
		if err := rows.Scan(&h.Page.ID, &h.Page.Title, &h.Project.ID, &h.Project.Key, &h.Project.Name, &h.Project.Emoji, &h.Match, &snippet); err != nil {
			return nil, fmt.Errorf("search: scan page: %w", err)
		}
		h.Page.ProjectID = h.Project.ID
		if snippet != nil {
			h.Snippet = SplitSnippet(*snippet)
		}
		out = append(out, h)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("search: pages: %w", err)
	}
	return out, nil
}
