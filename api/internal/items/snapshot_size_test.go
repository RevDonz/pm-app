package items_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
	"pmapp/internal/rank"
	"pmapp/internal/richtext"
)

// realisticDescription is a TipTap doc of three ~300-character paragraphs and
// a four-item bullet list, the size of a typical written-up task.
func realisticDescription(t *testing.T) json.RawMessage {
	t.Helper()
	para := func(s string) map[string]any {
		return map[string]any{"type": "paragraph", "content": []any{map[string]any{"type": "text", "text": s}}}
	}
	sentence := "Pengguna melaporkan bahwa halaman laporan bulanan memuat terlalu lama ketika filter tanggal diubah. "
	long := strings.Repeat(sentence, 3) // ~300 characters
	bullets := []any{}
	for _, b := range []string{
		"Buka menu Laporan lalu pilih periode bulan lalu",
		"Ubah filter tanggal ke rentang tiga bulan terakhir",
		"Perhatikan indikator muat yang berputar lebih dari sepuluh detik",
		"Bandingkan dengan hasil ekspor CSV untuk periode yang sama",
	} {
		bullets = append(bullets, map[string]any{"type": "listItem", "content": []any{para(b)}})
	}
	doc := map[string]any{"type": "doc", "content": []any{
		para(long), para(long), para(long),
		map[string]any{"type": "bulletList", "content": bullets},
	}}
	b, err := json.Marshal(doc)
	require.NoError(t, err)
	require.NoError(t, richtext.ValidateDoc(b))
	return b
}

// seedBoard inserts n board items of p in the unstarted status, each with a
// realisticDescription, in rank order, created by admin: the 1,200-card board
// of the snapshot size tests. No Fase 2 column is set.
func (e *env) seedBoard(p project, admin uuid.UUID, n int) {
	e.t.Helper()
	ctx := context.Background()
	keys := make([]string, n)
	k := ""
	for i := range keys {
		var err error
		k, err = rank.After(k)
		require.NoError(e.t, err)
		keys[i] = k
	}
	desc := realisticDescription(e.t)
	_, err := e.pool.Exec(ctx, `
		INSERT INTO work_items (id, project_id, number, type, title, description, description_text, status_id, sort_key, created_by)
		SELECT gen_random_uuid(), $1, g, 'task', 'Perbaiki tampilan laporan bulanan #' || g,
		       $2::jsonb, $3, $4, ($5::text[])[g], $6
		FROM generate_series(1, $7::int) AS g`,
		p.ID, string(desc), richtext.PlainText(desc), e.statusID(p, "unstarted"), keys, admin, n)
	require.NoError(e.t, err)
	_, err = e.pool.Exec(ctx, `UPDATE projects SET item_seq = $2 WHERE id = $1`, p.ID, n)
	require.NoError(e.t, err)
}

// TestSnapshotLeanUnder40PercentOfFull measures the snapshot of a 1,200-card
// board: the lean DTO must be under 40% of the size the snapshot had when it
// carried every description (spec §5.2 "Target terukur").
func TestSnapshotLeanUnder40PercentOfFull(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	admin := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIG", false)
	ctx := context.Background()

	const n = 1200
	e.seedBoard(p, admin, n)

	rec := e.do("GET", "/api/projects/"+p.ID.String()+"/snapshot", "", c)
	require.Equal(t, 200, rec.Code)
	after := rec.Body.Len()
	var snap struct {
		Items json.RawMessage `json:"items"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &snap))
	var lean []map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(snap.Items, &lean))
	require.Len(t, lean, n)
	assert.NotContains(t, lean[0], "description")

	full, err := items.LoadProjectFullForTest(ctx, dbq.New(e.pool), p.ID)
	require.NoError(t, err)
	require.Len(t, full, n)
	fullJSON, err := json.Marshal(full)
	require.NoError(t, err)
	before := after - len(snap.Items) + len(fullJSON)

	// The strict Fase-1 baseline: the full items without the two fields this
	// task added (has_description, description_rev).
	fase1 := before
	for _, f := range full {
		b, err := json.Marshal(f)
		require.NoError(t, err)
		var m map[string]json.RawMessage
		require.NoError(t, json.Unmarshal(b, &m))
		delete(m, "has_description")
		delete(m, "description_rev")
		s, err := json.Marshal(m)
		require.NoError(t, err)
		fase1 -= len(b) - len(s)
	}

	t.Logf("snapshot 1200 items: before=%d bytes after=%d bytes (%.1f%%)", before, after, 100*float64(after)/float64(before))
	t.Logf("snapshot 1200 items vs strict Fase-1 shape: fase1=%d bytes after=%d bytes (%.1f%%)", fase1, after, 100*float64(after)/float64(fase1))
	assert.Less(t, after*100, before*40)
	assert.Less(t, after*100, fase1*40)
}
