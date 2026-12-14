package search

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/access"
	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
)

// Scope is which items a search looks at (spec §5.10).
type Scope string

const (
	// ScopeActive (the default): not deleted, not archived, on the board (not
	// in intake), and the project is not archived.
	ScopeActive Scope = "active"
	// ScopeArchived: archived items plus the items of archived projects
	// (never deleted, never intake requests).
	ScopeArchived Scope = "archived"
	// ScopeIntake: pending, snoozed and declined intake requests.
	ScopeIntake Scope = "intake"
)

const (
	DefaultLimit  = 20
	MaxLimit      = 50
	MaxQueryRunes = 200
	// trigramMinWordRunes: ILIKE '%q%' on titles only when q has at least 3
	// letters or digits. pg_trgm builds trigrams from those only, so a shorter
	// pattern ("ab", "---", "%%%") cannot use the index and would scan every
	// visible title.
	trigramMinWordRunes = 3
)

// The tsquery of $3: the 'simple' parse matches titles (and untouched words
// of the description), the 'indonesian' parse matches the stemmed
// description and comments ("perbaiki" → 'baik'). NULLIF: no query at all
// (and no NOTICE) when $3 has no token.
const tsq = `(to_tsquery('simple', NULLIF($3::text, '')) || to_tsquery('indonesian', NULLIF($3::text, '')))`

// scopeWhere filters w (work_items) and p (its project) by $7 (project_id,
// only narrows) and $8 (scope). Every branch of searchSQL applies it.
// The active case is the ON_BOARD expression of queries/items.sql plus the
// project not being archived.
const scopeWhere = `
      AND w.deleted_at IS NULL
      AND ($7::uuid IS NULL OR w.project_id = $7::uuid)
      AND CASE $8::text
            WHEN 'active' THEN w.archived_at IS NULL AND (w.intake_state IS NULL OR w.intake_state = 'accepted')
                               AND p.archived_at IS NULL
            WHEN 'archived' THEN (w.archived_at IS NOT NULL OR p.archived_at IS NOT NULL)
                                 AND (w.intake_state IS NULL OR w.intake_state = 'accepted')
            WHEN 'intake' THEN w.intake_state IN ('pending', 'snoozed', 'declined')
            ELSE false
          END`

// visibleFrom is the FROM of every branch: the item, its project, and the
// principal's projects (pm_principal_project_ids($1 user, $12 token id: NULL
// for a session, folded away by the planner; inlined, never called per row).
// An item reaches the results only through it, so a per-project token never
// sees another project's items.
const visibleFrom = `
      JOIN projects p ON p.id = w.project_id AND NOT p.is_system
      JOIN pm_principal_project_ids($1::uuid, $12::uuid) v ON v.project_id = w.project_id`

// headlineMaxChars caps the text ts_headline reads (it re-parses its whole
// input for every returned row): a planted huge description or comment then
// costs no more than a short one. A hit beyond the cap still returns the item;
// its snippet is the leading text.
const headlineMaxChars = "8192"

// headlineSQL is the snippet of the text expression text for the query text
// in parameter $param, which must be anyWord of $3: distinct words joined
// with OR. With the AND of $3 ts_headline looks for every shortest stretch
// that holds all words, 10 s for one text of "a a a …" and a query of a
// hundred times "a"; with at most maxHeadlineWords in an OR it is 40 ms at
// worst. An OR alone would show only the first of two words that are far
// apart, so a query of several words gets up to two short passages
// ("… ... …") instead of one of 30 words.
func headlineSQL(text string, param int) string {
	q := fmt.Sprintf("NULLIF($%d::text, '')", param)
	return `ts_headline('indonesian', translate(left(` + text + `, ` + headlineMaxChars + `), chr(1) || chr(2), ''),
            (to_tsquery('simple', ` + q + `) || to_tsquery('indonesian', ` + q + `)),
            ` + headlineOpts + ` || CASE WHEN strpos(` + q + `, '|') > 0
                THEN 'MaxFragments=2, MaxWords=16, MinWords=8' ELSE 'MaxWords=30, MinWords=12' END)`
}

// headlineOpts marks hits with \u0001…\u0002 (SplitSnippet); the source text
// is stripped of both first, so a marker always comes from ts_headline.
const headlineOpts = `'StartSel=' || chr(1) || ', StopSel=' || chr(2) || ', '`

// searchSQL is the whole search in one statement. Parameters:
//
//	$1 user id            $6 trigram branch on (q has ≥ 3 characters)
//	$2 q, LIKE-escaped    $7 project_id or NULL (only narrows)
//	$3 tsquery text ("")  $8 scope: active | archived | intake
//	$4 project key / NULL $9 limit (≤ 50)
//	$5 number / NULL      $10 per-branch limit (limit × 2)
//	$11 anyWord of $3, for ts_headline only
//	$12 token id (access.TokenID: NULL for a session)
//
// Each matcher is its own UNION ALL branch with its own LIMIT, so each can
// use its index (key: projects.key + work_items (project_id, number);
// work_items_search_idx; work_items_title_trgm_idx; comments_search_idx);
// OR-ing them in one WHERE would force a sequential scan. Every branch joins
// the principal's projects, so nothing is filtered after a LIMIT. The comment
// branch keeps its best comments (several may be on one item: a top-N sort is
// far cheaper than DISTINCT ON over every match). Hits are then deduplicated
// per item, keeping the best comment, and ranked: exact key, title prefix,
// ts_rank (titles weigh A, descriptions C, comments D), updated_at DESC.
// ts_headline runs only for the returned rows; a comment snippet comes only
// from a comment the comment branch found on a visible item.
var searchSQL = `
WITH hits AS (
    (SELECT w.id AS item_id, true AS is_key, false AS title_hit, false AS item_hit,
            0::real AS rank, NULL::uuid AS comment_id
     FROM work_items w` + visibleFrom + `
     WHERE $5::int IS NOT NULL AND w.number = $5::int AND ($4::text IS NULL OR p.key = $4::text)` + scopeWhere + `
     ORDER BY p.key
     LIMIT $10::int)
    UNION ALL
    (SELECT w.id, false, false, true, ts_rank(w.search_vec, ` + tsq + `), NULL::uuid
     FROM work_items w` + visibleFrom + `
     WHERE $3::text <> '' AND w.search_vec @@ ` + tsq + scopeWhere + `
     ORDER BY 5 DESC, w.updated_at DESC
     LIMIT $10::int)
    UNION ALL
    (SELECT w.id, false, true, false, 0::real, NULL::uuid
     FROM work_items w` + visibleFrom + `
     WHERE $6::boolean AND w.title ILIKE '%' || $2::text || '%' ESCAPE '\'` + scopeWhere + `
     ORDER BY (w.title ILIKE $2::text || '%' ESCAPE '\') DESC, w.updated_at DESC
     LIMIT $10::int)
    UNION ALL
    (SELECT c.item_id, false, false, false, ts_rank(c.search_vec, ` + tsq + `), c.id
     FROM comments c
     JOIN work_items w ON w.id = c.item_id` + visibleFrom + `
     WHERE $3::text <> '' AND c.deleted_at IS NULL AND c.search_vec @@ ` + tsq + scopeWhere + `
     ORDER BY 5 DESC, c.created_at DESC
     LIMIT $10::int)
),
best AS (
    SELECT h.item_id, bool_or(h.is_key) AS is_key, bool_or(h.title_hit) AS title_hit,
           bool_or(h.item_hit) AS item_hit, max(h.rank) AS rank,
           (array_agg(h.comment_id ORDER BY h.rank DESC) FILTER (WHERE h.comment_id IS NOT NULL))[1] AS comment_id
    FROM hits h
    GROUP BY h.item_id
),
top AS (
    SELECT b.item_id, b.is_key, b.title_hit, b.item_hit, b.rank, b.comment_id, w.updated_at,
           (w.title ILIKE $2::text || '%' ESCAPE '\') AS title_prefix
    FROM best b JOIN work_items w ON w.id = b.item_id
    ORDER BY b.is_key DESC, title_prefix DESC, b.rank DESC, w.updated_at DESC, b.item_id
    LIMIT $9::int
),
matched AS (
    SELECT t.*, w.project_id, w.description_text,
           CASE WHEN t.is_key THEN 'key'
                WHEN t.title_hit OR t.title_prefix
                     OR ($3::text <> '' AND to_tsvector('simple', w.title) @@ ` + tsq + `) THEN 'title'
                WHEN t.item_hit THEN 'description'
                ELSE 'comment'
           END AS match
    FROM top t JOIN work_items w ON w.id = t.item_id
)
SELECT m.item_id, p.id, p.key, p.name, p.emoji, m.match,
       CASE m.match
           WHEN 'description' THEN ` + headlineSQL("m.description_text", 11) + `
           WHEN 'comment' THEN ` + headlineSQL("c.body_text", 11) + `
       END AS snippet
FROM matched m
JOIN projects p ON p.id = m.project_id
LEFT JOIN comments c ON c.id = m.comment_id
ORDER BY m.is_key DESC, m.title_prefix DESC, m.rank DESC, m.updated_at DESC, m.item_id`

// params are the validated inputs of one search.
type params struct {
	q         string
	esc       string
	tsq       string
	key       *string
	number    *int32
	trigram   bool
	projectID *uuid.UUID
	scope     Scope
	limit     int
}

// newParams derives the query parameters from q (already trimmed and
// validated), the optional project, the scope and the limit (1..MaxLimit).
func newParams(q string, projectID *uuid.UUID, scope Scope, limit int) params {
	p := params{
		q:         q,
		esc:       escapeLike(q),
		tsq:       searchTSQuery(q),
		trigram:   wordRunes(q) >= trigramMinWordRunes,
		projectID: projectID,
		scope:     scope,
		limit:     limit,
	}
	if k, ok := parseKeyOrNumber(q); ok {
		n := k.number
		p.number = &n
		if k.project != "" {
			key := k.project
			p.key = &key
		}
	}
	return p
}

// wordRunes counts the letters and digits of q.
func wordRunes(q string) int {
	n := 0
	for _, r := range q {
		if isWordRune(r) {
			n++
		}
	}
	return n
}

// args are searchSQL's parameters for principal user ($12 is its token id).
func (p params) args(user auth.User) []any {
	return []any{user.ID, p.esc, p.tsq, p.key, p.number, p.trigram, p.projectID, string(p.scope), p.limit, p.limit * 2,
		anyWord(p.tsq), access.TokenID(user)}
}

// ProjectRef is the project of a result or a lookup.
type ProjectRef struct {
	ID    uuid.UUID `json:"id"`
	Key   string    `json:"key"`
	Name  string    `json:"name"`
	Emoji string    `json:"emoji"`
}

// Result is one search result. Snippet is null for key and title matches.
type Result struct {
	Item    items.DTO  `json:"item"`
	Project ProjectRef `json:"project"`
	Match   string     `json:"match"`
	Snippet []Segment  `json:"snippet"`
}

// run executes searchSQL for principal user and assembles the results, in
// rank order.
// tx is a REPEATABLE READ transaction, so the DTOs are read from the same
// snapshot the visibility was decided on.
func run(ctx context.Context, tx pgx.Tx, user auth.User, p params) ([]Result, error) {
	// DescribeExec: an unnamed statement, planned with the actual values, so
	// the guards of the unused branches fold away (never a generic plan).
	rows, err := tx.Query(ctx, searchSQL, append([]any{pgx.QueryExecModeDescribeExec}, p.args(user)...)...)
	if err != nil {
		return nil, fmt.Errorf("search: query: %w", err)
	}
	type hit struct {
		itemID  uuid.UUID
		project ProjectRef
		match   string
		snippet *string
	}
	var hits []hit
	for rows.Next() {
		var h hit
		if err := rows.Scan(&h.itemID, &h.project.ID, &h.project.Key, &h.project.Name, &h.project.Emoji, &h.match, &h.snippet); err != nil {
			rows.Close()
			return nil, fmt.Errorf("search: scan: %w", err)
		}
		hits = append(hits, h)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("search: rows: %w", err)
	}
	out := []Result{}
	if len(hits) == 0 {
		return out, nil
	}

	ids := make([]uuid.UUID, len(hits))
	for i, h := range hits {
		ids[i] = h.itemID
	}
	q := dbq.New(tx)
	lean, err := q.ListSearchItems(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("search: load items: %w", err)
	}
	// items.LoadRows assembles one project at a time (batched child queries
	// per project; at most `limit` rows in all).
	byProject := map[uuid.UUID][]items.Row{}
	var order []uuid.UUID
	for _, l := range lean {
		r := items.Row(l)
		if _, ok := byProject[r.ProjectID]; !ok {
			order = append(order, r.ProjectID)
		}
		byProject[r.ProjectID] = append(byProject[r.ProjectID], r)
	}
	dtos := make(map[uuid.UUID]items.DTO, len(lean))
	for _, pid := range order {
		ds, err := items.LoadRows(ctx, q, pid, byProject[pid])
		if err != nil {
			return nil, fmt.Errorf("search: assemble: %w", err)
		}
		for _, d := range ds {
			dtos[d.ID] = d
		}
	}
	for _, h := range hits {
		d, ok := dtos[h.itemID]
		if !ok {
			continue // cannot happen in one snapshot; never invent a row
		}
		res := Result{Item: d, Project: h.project, Match: h.match}
		if h.snippet != nil {
			res.Snippet = SplitSnippet(*h.snippet)
		}
		out = append(out, res)
	}
	return out, nil
}
