package items_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/items"
)

// The keys Fase 2 added to the snapshot (spec §8, ruling F3): stripping them
// from a snapshot gives the Fase 1.1 shape of the same board.
var (
	fase2ItemKeys = []string{"start_date", "estimate_points", "parent_id", "cycle_id", "module_ids",
		"attachment_count", "intake_state", "intake_snoozed_until", "archived_at"}
	fase2SnapshotKeys = []string{"intake", "relations", "cycles", "modules", "views"}
	fase2ProjectKeys  = []string{"archived_at", "auto_archive_days"}
)

// snapshotSizes answers the size of the snapshot body and of the same body
// with every Fase 2 key removed. Both are re-encoded the same way (compact,
// sorted keys), so the difference is exactly the removed keys.
func snapshotSizes(t *testing.T, body []byte) (fase11, fase2 int) {
	t.Helper()
	var snap map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(body, &snap))
	var proj map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(snap["project"], &proj))
	var its []map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(snap["items"], &its))

	size := func(v any) int {
		b, err := json.Marshal(v)
		require.NoError(t, err)
		return len(b)
	}
	fase2 = size(snap)

	for _, k := range fase2SnapshotKeys {
		require.Contains(t, snap, k, "snapshot key %s", k)
		delete(snap, k)
	}
	for _, k := range fase2ProjectKeys {
		require.Contains(t, proj, k, "project key %s", k)
		delete(proj, k)
	}
	for _, it := range its {
		for _, k := range fase2ItemKeys {
			delete(it, k)
		}
	}
	snap["project"] = json.RawMessage(mustJSON(t, proj))
	snap["items"] = json.RawMessage(mustJSON(t, its))
	return size(snap), fase2
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	require.NoError(t, err)
	return b
}

// TestSnapshotGrowthUnder15Percent: on a 1,200-card board with no Fase 2 data
// the Fase 2 snapshot is at most 15% larger than the Fase 1.1 shape of the
// same board (spec §8). The same board with every item in a cycle and a
// module, with a start date and an estimate, is measured and logged only
// (the T9 review asked for the number; populated fields are real data, not
// overhead).
func TestSnapshotGrowthUnder15Percent(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	admin := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIG", false)
	const n = 1200
	e.seedBoard(p, admin, n)

	rec := e.do("GET", "/api/projects/"+p.ID.String()+"/snapshot", "", c)
	require.Equal(t, 200, rec.Code)
	before, after := snapshotSizes(t, rec.Body.Bytes())
	t.Logf("snapshot %d items, no Fase 2 data: before (Fase 1.1 shape)=%d bytes after=%d bytes (+%d bytes, %.2f%%)",
		n, before, after, after-before, 100*float64(after-before)/float64(before))
	assert.LessOrEqual(t, after*100, before*115)

	// Populated: every item gets start_date, estimate_points, a cycle and a
	// module (ids are the longest values a Fase 2 key carries).
	ctx := context.Background()
	rec = e.do("POST", "/api/projects/"+p.ID.String()+"/cycles", `{"name":"Sprint 1","start_date":"2026-12-14","end_date":"2026-12-27"}`, c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var cyc struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &cyc))
	rec = e.do("POST", "/api/projects/"+p.ID.String()+"/modules", `{"name":"Laporan"}`, c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var mod struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &mod))
	modID := mod.ID
	_, err := e.pool.Exec(ctx, `UPDATE work_items SET start_date = '2026-12-14', estimate_points = 3, cycle_id = $2 WHERE project_id = $1`, p.ID, cyc.ID)
	require.NoError(t, err)
	_, err = e.pool.Exec(ctx, `INSERT INTO work_item_modules (item_id, module_id) SELECT id, $2 FROM work_items WHERE project_id = $1`, p.ID, modID)
	require.NoError(t, err)

	rec = e.do("GET", "/api/projects/"+p.ID.String()+"/snapshot", "", c)
	require.Equal(t, 200, rec.Code)
	pBefore, pAfter := snapshotSizes(t, rec.Body.Bytes())
	t.Logf("snapshot %d items, every item with start_date+estimate_points+cycle_id+module_ids: before=%d bytes after=%d bytes (+%d bytes, %.2f%%; %.1f bytes/item)",
		n, pBefore, pAfter, pAfter-pBefore, 100*float64(pAfter-pBefore)/float64(pBefore), float64(pAfter-pBefore)/n)
}
