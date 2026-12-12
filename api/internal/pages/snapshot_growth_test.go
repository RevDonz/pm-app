package pages_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/pages"
	"pmapp/internal/search"
)

// maxSnapshotPageBytes is the most one page may add to the snapshot: the
// whole page Meta with every field set and a title of ordinary length.
const maxSnapshotPageBytes = 560

// TestSnapshotGrowthWithPages measures what 200 pages add to the snapshot of
// a project with 1,200 cards. The spec's budget (§8) is 5 %, and it is MISSED:
// the snapshot carries the whole Meta (§5.6.2), of which the web reads nearly
// every field, and 5 % would leave 224 bytes a page. Controller ruling (3b
// T13): the DTO stays and the target stays 5 %, logged as met or missed; what
// fails the test is a page that grows beyond maxSnapshotPageBytes.
func TestSnapshotGrowthWithPages(t *testing.T) {
	e := newEnv(t)
	seeded, err := search.SeedFase3(context.Background(), e.pool, search.SeedFase3Options{Prefix: "SNP", CreatorEmail: "a@x.test", Parts: search.SeedParts{Board: true}})
	require.NoError(t, err)
	snapshot := func(wantPages int) (raw, gzipped int) {
		t.Helper()
		rec := e.do("GET", "/api/projects/"+seeded.Board.String()+"/snapshot", "", e.c)
		require.Equal(t, 200, rec.Code)
		var s struct{ Items, Pages []json.RawMessage }
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &s))
		require.Len(t, s.Items, 1200)
		require.Len(t, s.Pages, wantPages)
		var z bytes.Buffer
		w := gzip.NewWriter(&z)
		_, err := w.Write(rec.Body.Bytes())
		require.NoError(t, err)
		require.NoError(t, w.Close())
		return rec.Body.Len(), z.Len()
	}
	const n = 200
	raw, zipped := snapshot(0)
	_, err = pages.Seed(context.Background(), e.pool, pages.SeedOptions{ProjectID: seeded.Board, Pages: n, TextBytes: n << 10, BusyPages: -1})
	require.NoError(t, err)
	rawPages, zippedPages := snapshot(n)

	growth := func(from, to int) float64 { return 100 * float64(to-from) / float64(from) }
	verdict := "MISSED"
	if growth(raw, rawPages) <= 5 {
		verdict = "met"
	}
	perPage := (rawPages - raw) / n
	t.Logf("snapshot of 1,200 cards: %d bytes, with %d pages %d: +%.2f %% raw (target 5 %%: %s), +%.2f %% gzipped (%d to %d bytes); %d bytes a page",
		raw, n, rawPages, growth(raw, rawPages), verdict, growth(zipped, zippedPages), zipped, zippedPages, perPage)
	assert.LessOrEqual(t, perPage, maxSnapshotPageBytes)
}
