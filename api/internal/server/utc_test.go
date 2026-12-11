package server_test

import (
	"context"
	"regexp"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// offsetStamp matches an RFC3339 timestamp with a numeric zone offset; the
// api writes every timestamp in UTC ("Z"), whatever the process zone is (the
// hosts run in Asia/Jakarta). The web compares instants, so this is about one
// stable form on the wire and in stored event payloads.
var offsetStamp = regexp.MustCompile(`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?[+-]\d\d:\d\d`)
var utcStamp = regexp.MustCompile(`\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z`)

// TestAPITimestampsAreUTC only discriminates on a host whose zone is not
// UTC (a time.Local of UTC also marshals as "Z"); the guard that holds
// everywhere is db.TestTimestamptzScansAsUTC (assert.Same time.UTC).
func TestAPITimestampsAreUTC(t *testing.T) {
	e := newEnv(t)
	it := e.create(map[string]any{"title": "Waktu", "requester_email": "sari@kantor.id"})
	e.post("/api/items/"+it.ID.String()+"/comments", map[string]any{"body": map[string]any{"type": "doc",
		"content": []any{map[string]any{"type": "paragraph", "content": []any{map[string]any{"type": "text", "text": "hai"}}}}}})
	e.post("/api/items/"+it.ID.String()+"/move", map[string]any{"status_id": e.status("done"), "completion_note": "Selesai"})
	arch := e.create(map[string]any{"title": "Arsip"})
	e.post("/api/items/"+arch.ID.String()+"/move", map[string]any{"status_id": e.status("done")})
	e.post("/api/items/"+arch.ID.String()+"/archive", nil)
	e.cycle("Sprint 1", 0, 6)
	e.post("/api/projects/"+e.pid.String()+"/modules", map[string]any{"name": "Modul"})
	e.post("/api/projects/"+e.pid.String()+"/archive", nil)

	for _, path := range []string{
		"/api/projects",
		"/api/projects/" + e.pid.String() + "/snapshot",
		"/api/items/" + it.ID.String(),
		"/api/items/" + arch.ID.String(),
		"/api/projects/" + e.pid.String() + "/archived",
		"/api/notifications",
	} {
		rec := e.do("GET", path, "")
		require.Equal(t, 200, rec.Code, "%s: %s", path, rec.Body.String())
		body := rec.Body.String()
		assert.NotRegexp(t, offsetStamp, body, path)
	}
	body := e.do("GET", "/api/items/"+it.ID.String(), "").Body.String()
	assert.Regexp(t, utcStamp, body, "the item carries timestamps at all")

	// Stored event payloads are the DTOs as marshalled in the mutation.
	rows, err := e.pool.Query(context.Background(), `SELECT payload::text FROM project_events WHERE project_id = $1`, e.pid)
	require.NoError(t, err)
	defer rows.Close()
	n := 0
	for rows.Next() {
		var p string
		require.NoError(t, rows.Scan(&p))
		assert.NotRegexp(t, offsetStamp, p)
		n++
	}
	require.NoError(t, rows.Err())
	assert.Greater(t, n, 5)
}
