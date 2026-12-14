package mcpserver_test

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/testutil"
)

func TestLongCommentReadOneAtATime(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})
	e.Create("Log")
	long := strings.Repeat("x", 5000)
	e.ok(tok, "add_comment", map[string]any{"task": "MCP-1", "text": long})
	e.ok(tok, "add_comment", map[string]any{"task": "MCP-1", "text": "pendek"})

	got := e.ok(tok, "get_task", map[string]any{"task": "MCP-1"})
	first := got["comments"].([]any)[0].(map[string]any)
	assert.Len(t, first["text"], 2000)
	assert.Equal(t, true, first["truncated"])
	got = e.ok(tok, "get_task", map[string]any{"task": "MCP-1", "comments_limit": 1, "comments_offset": 1})
	first = got["comments"].([]any)[0].(map[string]any)
	assert.Equal(t, long, first["text"])
}

func TestStatusNameWinsOverCategory(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})
	e.exec(`INSERT INTO statuses (id, project_id, name, category, position, color)
		SELECT gen_random_uuid(), project_id, 'Ditinjau', category, 99, color FROM statuses WHERE project_id=$1 AND category='started' LIMIT 1`, e.P.ID)
	var named string
	require.NoError(t, e.Pool.QueryRow(t.Context(), `SELECT name FROM statuses WHERE id=$1`, e.Status("started")).Scan(&named))
	e.ok(tok, "create_task", map[string]any{"project": "MCP", "title": "A", "status": named})
	e.ok(tok, "create_task", map[string]any{"project": "MCP", "title": "B", "status": "Ditinjau"})

	list := func(status string) []string {
		return keys(e.ok(tok, "list_tasks", map[string]any{"project": "MCP", "status": status})["tasks"])
	}
	assert.Equal(t, []string{"MCP-2"}, list("Ditinjau"))
	assert.Equal(t, []string{"MCP-1"}, list(named))
	if !strings.EqualFold(named, "started") {
		assert.ElementsMatch(t, []string{"MCP-1", "MCP-2"}, list("started"))
	}
}

// What can be checked beforehand refuses the whole update, status included.
func TestUpdateTaskRefusesBeforeMoving(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})
	e.ok(tok, "create_task", map[string]any{"project": "MCP", "title": "A", "due_date": "2027-01-10"})
	moves := func() int {
		return e.count(`SELECT count(*) FROM work_items WHERE status_id=$1`, e.Status("started"))
	}
	e.refused(tok, "update_task", map[string]any{"task": "MCP-1", "status": "started", "start_date": "2027-02-01"}, "invalid_date")
	e.refused(tok, "update_task", map[string]any{"task": "MCP-1", "status": "started", "assignees": []string{"0190a000-0000-7000-8000-000000000000"}}, "unknown user")
	assert.Equal(t, 0, moves())
	// A new pair of dates is judged together, not against the old one.
	e.ok(tok, "update_task", map[string]any{"task": "MCP-1", "status": "started", "start_date": "2027-02-01", "due_date": "2027-02-02"})
	assert.Equal(t, 1, moves())
}

// Text too large for a document is refused, never cut.
func TestWriteNeverCutsText(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})
	e.Create("A")
	lines := strings.Repeat("a\n", 10000)
	e.refused(tok, "add_comment", map[string]any{"task": "MCP-1", "text": lines}, "too_long")
	e.refused(tok, "create_task", map[string]any{"project": "MCP", "title": "B", "description": lines}, "too_long")
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items`))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM comments`))
}

func TestOlderRevisionAndListen(t *testing.T) {
	e := newEnv(t)
	tok := e.token(e.UID, testutil.TokenOpts{})
	res := e.rpc(tok, "tools/call", map[string]any{"name": "list_projects", "arguments": map[string]any{}}, "MCP-Protocol-Version", "2025-06-18")
	assert.Nil(t, res.Error)
	assert.Contains(t, string(res.Result), "MCP")
}
