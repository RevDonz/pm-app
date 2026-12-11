package db_test

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// statements returns every "-- name:" statement of queries/*.sql as
// (file, name, body without SQL comments).
func statements(t *testing.T) [][3]string {
	t.Helper()
	files, err := filepath.Glob("queries/*.sql")
	require.NoError(t, err)
	require.NotEmpty(t, files)
	nameRe := regexp.MustCompile(`(?m)^-- name: (\w+)`)
	commentRe := regexp.MustCompile(`(?m)--.*$`)
	blockRe := regexp.MustCompile(`(?s)/\*.*?\*/`)
	var out [][3]string
	for _, f := range files {
		b, err := os.ReadFile(f)
		require.NoError(t, err)
		src := string(b)
		locs := nameRe.FindAllStringSubmatchIndex(src, -1)
		for i, loc := range locs {
			end := len(src)
			if i+1 < len(locs) {
				end = locs[i+1][0]
			}
			out = append(out, [3]string{filepath.Base(f), src[loc[2]:loc[3]], blockRe.ReplaceAllString(commentRe.ReplaceAllString(src[loc[1]:end], ""), "")})
		}
	}
	return out
}

// work_items grows generated columns (search_vec, 0022) and the description
// doc: a star would read them on every call, so no statement on work_items
// may use SELECT *, RETURNING *, alias.* or sqlc.embed(work_items).
func TestNoSelectStarFromWorkItems(t *testing.T) {
	star := regexp.MustCompile(`(?is)(SELECT\s+(DISTINCT\s+)?\*|RETURNING\s+\*|[,\s(]\w+\.\*|sqlc\.embed\s*\(\s*work_items)`)
	for _, s := range statements(t) {
		if !strings.Contains(strings.ToLower(s[2]), "work_items") {
			continue
		}
		assert.False(t, star.MatchString(s[2]), "%s %s selects * on work_items", s[0], s[1])
	}
}

func TestOnlyMoveItemStatusWritesStatusID(t *testing.T) {
	update := regexp.MustCompile(`(?is)UPDATE\s+work_items\b.*\bstatus_id\b`)
	for _, s := range statements(t) {
		if update.MatchString(s[2]) {
			assert.Equal(t, "MoveItemStatus", s[1], "%s writes work_items.status_id", s[0])
			assert.Equal(t, "workflow.sql", s[0])
		}
	}
}

// CountAutoArchiveBlockedParents is LockAutoArchiveCandidates with its last
// predicate inverted (the "skipped" count of auto-archive): the FROM and
// WHERE of the two must stay the same text, but for NOT EXISTS → EXISTS.
func TestAutoArchiveCountAndLockPredicatesInSync(t *testing.T) {
	ws := regexp.MustCompile(`\s+`)
	where := func(name string) string {
		for _, s := range statements(t) {
			if s[1] == name {
				body := s[2]
				from := strings.Index(body, "FROM work_items w")
				require.GreaterOrEqual(t, from, 0, name)
				body = body[from:]
				if i := strings.Index(body, "ORDER BY"); i >= 0 {
					body = body[:i]
				}
				return strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(ws.ReplaceAllString(body, " ")), ";"))
			}
		}
		t.Fatalf("no statement %s", name)
		return ""
	}
	lock, count := where("LockAutoArchiveCandidates"), where("CountAutoArchiveBlockedParents")
	require.Equal(t, 1, strings.Count(lock, "AND NOT EXISTS ("), lock)
	assert.Equal(t, strings.Replace(lock, "AND NOT EXISTS (", "AND EXISTS (", 1), count)
}
