package items_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
)

// TestLoadProjectForAnalyticsMatchesLoadRows: the analytics item set (not
// deleted, not in intake; archived and accepted included) of one project
// only, with every child (assignees, labels, modules, confirmation, last
// requester email, live parent, attachment count) exactly as the per-id
// assembly gives it.
func TestLoadProjectForAnalyticsMatchesLoadRows(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	adm := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "ANL", false)
	other := e.project(c, "OTH", false)
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		_, err := e.pool.Exec(ctx, sql, args...)
		require.NoError(t, err, sql)
	}
	mk := func(pr project, title string) uuid.UUID {
		t.Helper()
		rec, d := e.create(c, pr, `{"title":"`+title+`"}`)
		require.Equal(t, 201, rec.Code, rec.Body.String())
		return d.ID
	}
	rich, arch, acc, pend, del, child := mk(p, "kaya"), mk(p, "arsip"), mk(p, "diterima"), mk(p, "menunggu"), mk(p, "hapus"), mk(p, "anak")
	foreign := mk(other, "lain")
	label, mod := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	exec(`INSERT INTO labels (id, project_id, name, color) VALUES ($1, $2, 'backend', '#111111')`, label, p.ID)
	exec(`INSERT INTO modules (id, project_id, name, created_by) VALUES ($1, $2, 'API', $3)`, mod, p.ID, adm)
	for _, it := range []uuid.UUID{rich, arch, foreign} {
		exec(`INSERT INTO work_item_assignees (item_id, user_id) VALUES ($1, $2)`, it, adm)
	}
	exec(`INSERT INTO work_item_labels (item_id, label_id) VALUES ($1, $2), ($3, $2)`, rich, label, del)
	exec(`INSERT INTO work_item_modules (item_id, module_id) VALUES ($1, $2)`, rich, mod)
	exec(`UPDATE work_items SET requester_name = 'Rina', requester_email = 'rina@x.test' WHERE id = $1`, rich)
	exec(`INSERT INTO confirmations (id, item_id, round, status, expires_at) VALUES ($1, $2, 1, 'expired', now()), ($3, $2, 2, 'pending', now() + interval '1 day')`,
		uuid.Must(uuid.NewV7()), rich, uuid.Must(uuid.NewV7()))
	exec(`INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, item_id) VALUES ($1, 'developer_reply', 'rina@x.test', 'k1', 's', 'h', 't', $2)`,
		uuid.Must(uuid.NewV7()), rich)
	exec(`INSERT INTO attachments (id, project_id, item_id, uploader_user_id, file_name, content_type, size_bytes, sha256, storage_key)
		VALUES ($1, $2, $3, $4, 'a.txt', 'text/plain', 1, decode(repeat('00', 32), 'hex'), 'key-1')`, uuid.Must(uuid.NewV7()), p.ID, rich, adm)
	exec(`UPDATE work_items SET parent_id = $2 WHERE id = $1`, child, rich)
	exec(`UPDATE work_items SET archived_at = now() WHERE id = $1`, arch)
	exec(`UPDATE work_items SET intake_state = 'accepted' WHERE id = $1`, acc)
	exec(`UPDATE work_items SET intake_state = 'pending' WHERE id = $1`, pend)
	exec(`UPDATE work_items SET deleted_at = now() WHERE id = $1`, del)

	q := dbq.New(e.pool)
	got, err := items.LoadProjectForAnalytics(ctx, q, p.ID)
	require.NoError(t, err)
	want, err := items.LoadAnalyticsByIDForTest(ctx, q, p.ID)
	require.NoError(t, err)
	assert.Equal(t, want, got)
	ids := map[uuid.UUID]items.DTO{}
	for _, d := range got {
		ids[d.ID] = d
	}
	assert.Len(t, ids, 4, "rich, archived, accepted, child; not pending, deleted or another project's")
	for _, id := range []uuid.UUID{rich, arch, acc, child} {
		assert.Contains(t, ids, id)
	}
	r := ids[rich]
	assert.Equal(t, []uuid.UUID{adm}, r.AssigneeIDs)
	assert.Equal(t, []uuid.UUID{label}, r.LabelIDs)
	assert.Equal(t, []uuid.UUID{mod}, r.ModuleIDs)
	require.NotNil(t, r.Requester)
	require.NotNil(t, r.Requester.Confirmation)
	assert.Equal(t, int32(2), r.Requester.Confirmation.Round)
	require.NotNil(t, r.Requester.LastEmail)
	assert.Equal(t, 1, r.AttachmentCount)
	assert.Equal(t, &rich, ids[child].ParentID)
	assert.NotNil(t, ids[arch].ArchivedAt)

	empty, err := items.LoadProjectForAnalytics(ctx, q, e.project(c, "EMP", false).ID)
	require.NoError(t, err)
	assert.NotNil(t, empty)
	assert.Empty(t, empty)
}
