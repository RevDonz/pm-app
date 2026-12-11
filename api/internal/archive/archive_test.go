package archive_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/archive"
	"pmapp/internal/events"
	"pmapp/internal/items"
	"pmapp/internal/jobs"
	"pmapp/internal/rank"
)

const msgNotClosed = "Hanya task berkategori Selesai atau Dibatalkan yang bisa diarsipkan."
const msgArchived = "Task ini diarsipkan. Pulihkan dulu untuk mengubahnya."

const commentBody = `{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"hai"}]}]}}`

func TestArchiveOnlyClosed(t *testing.T) {
	e := newEnv(t, "BIL")
	todo := e.Create("Belum selesai")
	rec := e.Action(todo.ID, "archive", "", e.C)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"archive_not_closed", msgNotClosed}, errOf(t, rec))
	assert.Equal(t, todo.Version, e.Load(todo.ID).Version, "a refused archive changes nothing")

	// Awaiting confirmation and started are not closed either.
	aw := e.Awaiting("Menunggu")
	assert.Equal(t, 409, e.Action(aw.ID, "archive", "", e.C).Code)
	started := e.Create("Dikerjakan")
	require.Equal(t, 200, e.Move(started.ID, e.Status("started"), nil).Code)
	assert.Equal(t, 409, e.Action(started.ID, "archive", "", e.C).Code)

	for _, cat := range []string{"done", "cancelled"} {
		d := e.Create("Tutup " + cat)
		require.Equal(t, 200, e.Move(d.ID, e.Status(cat), nil).Code)
		rec = e.Action(d.ID, "archive", "", e.C)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var m map[string]json.RawMessage
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &m))
		assert.ElementsMatch(t, []string{"id", "version"}, keys(m), "never a DTO")
		var v versionResp
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &v))
		assert.Equal(t, d.ID, v.ID)
		assert.Equal(t, e.Load(d.ID).Version, v.Version)
	}
}

func keys(m map[string]json.RawMessage) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

func TestArchiveEmitsDeletedReasonArchived(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.Done("Selesai")
	old := e.Load(d.ID).Version

	v := e.MustAction(d.ID, "archive")
	assert.Equal(t, old+1, v.Version)

	evs := itemEvents(e.Events(), d.ID)
	last := evs[len(evs)-1]
	assert.Equal(t, events.ItemDeleted, last.Type)
	assert.JSONEq(t, fmt.Sprintf(`{"id":%q,"reason":"archived"}`, d.ID), string(last.Payload))
	assert.Equal(t, v.Version, last.Version, "envelope version == response version")
	assert.Equal(t, "cm-archive", last.ClientMutationID)
	require.NotNil(t, last.ActorUserID)
	assert.Equal(t, e.UID, *last.ActorUserID)

	a := lastActivity(e.Activities(d.ID))
	assert.Equal(t, "archived", a.Kind)
	require.NotNil(t, a.ActorLabel)
	assert.Equal(t, "Admin", *a.ActorLabel)
	require.NotNil(t, a.ActorUserID)
	assert.Equal(t, e.UID, *a.ActorUserID)

	// Archiving again answers the current version and writes nothing.
	n := len(e.Events())
	again := e.MustAction(d.ID, "archive")
	assert.Equal(t, v, again)
	assert.Len(t, e.Events(), n)
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='archived'`, d.ID))
}

func TestArchivedItemLeavesSnapshotNotGet(t *testing.T) {
	e := newEnv(t, "BIL")
	keep := e.Done("Tetap")
	d := e.Done("Arsip")
	e.MustAction(d.ID, "archive")

	ids := e.SnapshotIDs()
	assert.Contains(t, ids, keep.ID)
	assert.NotContains(t, ids, d.ID)

	rec := e.Do("GET", "/api/items/"+d.ID.String(), "", e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var body struct {
		Item struct {
			ArchivedAt *time.Time `json:"archived_at"`
		} `json:"item"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	require.NotNil(t, body.Item.ArchivedAt)
	assert.WithinDuration(t, time.Now(), *body.Item.ArchivedAt, time.Minute)
}

func TestUnarchiveEmitsCreated(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.Done("Arsip")
	arch := e.MustAction(d.ID, "archive")

	v := e.MustAction(d.ID, "unarchive")
	assert.Equal(t, arch.Version+1, v.Version)
	evs := itemEvents(e.Events(), d.ID)
	last := evs[len(evs)-1]
	assert.Equal(t, events.ItemCreated, last.Type)
	assert.Equal(t, v.Version, last.Version)
	assert.Equal(t, "cm-unarchive", last.ClientMutationID)
	var payload map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(last.Payload, &payload))
	assert.JSONEq(t, fmt.Sprint(v.Version), string(payload["version"]), "payload.version == response version")
	_, has := payload["archived_at"]
	assert.False(t, has, "a board item carries no archived_at")

	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM work_items WHERE id=$1 AND archived_at IS NULL AND unarchived_at IS NOT NULL`, d.ID))
	assert.Equal(t, "unarchived", lastActivity(e.Activities(d.ID)).Kind)
	assert.Contains(t, e.SnapshotIDs(), d.ID)
	assert.Nil(t, e.Load(d.ID).ArchivedAt)

	// Unarchiving an item that is not archived answers its version, no event.
	n := len(e.Events())
	again := e.MustAction(d.ID, "unarchive")
	assert.Equal(t, v, again)
	assert.Len(t, e.Events(), n)

	// Archive → restore → archive again: every step bumps the version.
	re := e.MustAction(d.ID, "archive")
	assert.Equal(t, v.Version+1, re.Version)
}

func TestArchivedItemIsReadOnlyForMembers(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.Done("Arsip")
	rec := e.Do("POST", "/api/items/"+d.ID.String()+"/comments", commentBody, e.C)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var cm struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &cm))
	arch := e.MustAction(d.ID, "archive")
	n := len(e.Events())

	checks := []struct {
		name string
		run  func() (int, apiErr)
	}{
		{"PATCH title", func() (int, apiErr) {
			r := e.Do("PATCH", "/api/items/"+d.ID.String(), `{"title":"Baru"}`, e.C)
			return r.Code, errOf(t, r)
		}},
		{"POST move", func() (int, apiErr) {
			r := e.Move(d.ID, e.Status("started"), nil)
			return r.Code, errOf(t, r)
		}},
		{"POST move same column", func() (int, apiErr) {
			key, err := rank.After(d.SortKey)
			require.NoError(t, err)
			r := e.Move(d.ID, e.Status("done"), map[string]any{"sort_key": key})
			return r.Code, errOf(t, r)
		}},
		{"POST comment", func() (int, apiErr) {
			r := e.Do("POST", "/api/items/"+d.ID.String()+"/comments", commentBody, e.C)
			return r.Code, errOf(t, r)
		}},
		{"PATCH comment", func() (int, apiErr) {
			r := e.Do("PATCH", "/api/comments/"+cm.ID.String(), commentBody, e.C)
			return r.Code, errOf(t, r)
		}},
	}
	for _, c := range checks {
		code, er := c.run()
		assert.Equal(t, 409, code, c.name)
		assert.Equal(t, apiErr{"item_archived", msgArchived}, er, c.name)
	}
	assert.Len(t, e.Events(), n, "refused writes emit nothing")
	assert.Equal(t, arch.Version, e.Load(d.ID).Version, "refused writes change nothing")
	assert.Equal(t, "Arsip", e.Load(d.ID).Title)

	// Delete stays allowed, and reads as a real delete.
	rec = e.Do("DELETE", "/api/items/"+d.ID.String(), "", e.C)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	evs := itemEvents(e.Events(), d.ID)
	last := evs[len(evs)-1]
	assert.Equal(t, events.ItemDeleted, last.Type)
	assert.JSONEq(t, fmt.Sprintf(`{"id":%q,"reason":"deleted"}`, d.ID), string(last.Payload))
	assert.Equal(t, arch.Version+1, last.Version)
}

func TestArchiveGateIsMemberOnly(t *testing.T) {
	e := newEnv(t, "BIL")
	// An archived item awaiting confirmation cannot be produced by this api
	// (archive needs Done/Dibatalkan); it is what the Fase 1.1 image can leave
	// behind after a rollback, so it is set by SQL.
	conf := e.Awaiting("Dikonfirmasi pemohon")
	exp := e.Awaiting("Kedaluwarsa")
	raw := e.RequesterToken(conf.ID)
	e.Exec(`UPDATE work_items SET archived_at = now() WHERE id = ANY($1)`, []uuid.UUID{conf.ID, exp.ID})
	n := len(e.Events())

	// A member is gated...
	rec := e.Move(conf.ID, e.Status("done"), map[string]any{"close_without_confirmation_reason": "selesai"})
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "item_archived", errOf(t, rec).Code)

	// ...the requester is not: the confirmation lands (never stale).
	b, _ := json.Marshal(map[string]any{"confirmation_id": conf.Requester.Confirmation.ID})
	rec = e.Do("POST", "/api/r/"+raw+"/confirm", string(b), nil)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "done", e.Category(conf.ID))
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM confirmations WHERE item_id=$1 AND status='confirmed'`, conf.ID))

	// ...and neither is the system expiry.
	closed, err := jobs.ExpireDue(context.Background(), e.Pool, e.WF, time.Now().Add(8*24*time.Hour))
	require.NoError(t, err)
	assert.Equal(t, 1, closed)
	assert.Equal(t, "done", e.Category(exp.ID))
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM confirmations WHERE item_id=$1 AND status='expired'`, exp.ID))

	// Both stay archived; archived → archived emits no item event.
	assert.NotNil(t, e.Load(conf.ID).ArchivedAt)
	assert.NotNil(t, e.Load(exp.ID).ArchivedAt)
	evs := e.Events()[n:]
	assert.Empty(t, itemEvents(evs, conf.ID))
	assert.Empty(t, itemEvents(evs, exp.ID))
}

// archivedPage is the body of GET /api/projects/{id}/archived.
type archivedPage struct {
	Items      []items.DTO `json:"items"`
	NextCursor *string     `json:"next_cursor"`
}

func (e *env) archived(q, cursor string) (int, archivedPage, []byte) {
	e.T.Helper()
	v := url.Values{}
	if q != "" {
		v.Set("q", q)
	}
	if cursor != "" {
		v.Set("cursor", cursor)
	}
	rec := e.Do("GET", "/api/projects/"+e.P.ID.String()+"/archived?"+v.Encode(), "", e.C)
	var p archivedPage
	if rec.Code == 200 {
		require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &p))
	}
	return rec.Code, p, rec.Body.Bytes()
}

func TestArchivedListPagesAndFilters(t *testing.T) {
	e := newEnv(t, "ART")
	done := e.Status("done")
	var all []items.DTO
	for i := 1; i <= 51; i++ {
		title := fmt.Sprintf("Pekerjaan %d", i)
		if i == 7 {
			title = "Laporan pajak tahunan"
		}
		all = append(all, e.Create(title))
	}
	live := e.Create("Masih di papan")
	gone := e.Create("Terhapus")
	// Status and archive time by SQL (the list reads, it does not care how).
	// Pairs share an archived_at, so the id breaks ties across pages.
	e.Exec(`UPDATE work_items SET status_id=$2,
	            archived_at = timestamptz '2026-12-01 00:00:00+00' + (number / 2) * interval '1 minute' + interval '0.000123 second'
	        WHERE project_id=$1 AND id <> $3`, e.P.ID, done, live.ID)
	require.Equal(t, 204, e.Do("DELETE", "/api/items/"+gone.ID.String(), "", e.C).Code)

	type key struct {
		at time.Time
		id uuid.UUID
	}
	var want []key
	rows, err := e.Pool.Query(context.Background(),
		`SELECT archived_at, id FROM work_items WHERE project_id=$1 AND archived_at IS NOT NULL AND deleted_at IS NULL`, e.P.ID)
	require.NoError(t, err)
	for rows.Next() {
		var k key
		require.NoError(t, rows.Scan(&k.at, &k.id))
		want = append(want, k)
	}
	rows.Close()
	require.Len(t, want, 51)
	slices.SortFunc(want, func(a, b key) int {
		if c := b.at.Compare(a.at); c != 0 {
			return c
		}
		return strings.Compare(b.id.String(), a.id.String())
	})

	code, p1, body := e.archived("", "")
	require.Equal(t, 200, code, string(body))
	require.Len(t, p1.Items, 50)
	require.NotNil(t, p1.NextCursor)
	last := want[49]
	assert.Equal(t, last.at.UTC().Format(time.RFC3339Nano)+","+last.id.String(), *p1.NextCursor)
	code, p2, body := e.archived("", *p1.NextCursor)
	require.Equal(t, 200, code, string(body))
	require.Len(t, p2.Items, 1)
	assert.Nil(t, p2.NextCursor)
	got := append(p1.Items, p2.Items...)
	for i, k := range want {
		assert.Equal(t, k.id, got[i].ID, "position %d", i)
		require.NotNil(t, got[i].ArchivedAt, "the archive page carries archived_at")
		assert.True(t, k.at.Equal(*got[i].ArchivedAt))
	}
	assert.NotContains(t, idsOf(got), live.ID)
	assert.NotContains(t, idsOf(got), gone.ID)

	// q matches the key or the title, case-insensitively.
	code, pk, _ := e.archived("T-3", "")
	require.Equal(t, 200, code)
	var wantKeys []string
	for _, d := range all {
		if strings.Contains(fmt.Sprintf("ART-%d", d.Number), "T-3") {
			wantKeys = append(wantKeys, fmt.Sprintf("ART-%d", d.Number))
		}
	}
	require.Len(t, wantKeys, 11) // ART-3, ART-30..39
	var gotKeys []string
	for _, d := range pk.Items {
		gotKeys = append(gotKeys, d.Key)
	}
	assert.ElementsMatch(t, wantKeys, gotKeys)
	assert.Nil(t, pk.NextCursor)

	code, pt, _ := e.archived("PAJAK", "")
	require.Equal(t, 200, code)
	require.Len(t, pt.Items, 1)
	assert.Equal(t, all[6].ID, pt.Items[0].ID)

	// LIKE wildcards in q are literal.
	for _, q := range []string{"%", "_", `\`} {
		code, pw, _ := e.archived(q, "")
		require.Equal(t, 200, code)
		assert.Empty(t, pw.Items, "q %q", q)
	}

	code, empty, _ := e.archived("tidak ada", "")
	require.Equal(t, 200, code)
	assert.NotNil(t, empty.Items)
	assert.Empty(t, empty.Items)

	for _, c := range []string{"x", "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z,bukan-uuid", "kemarin," + uuid.NewString()} {
		code, _, body := e.archived("", c)
		require.Equal(t, 422, code, c)
		var b struct{ Error apiErr }
		require.NoError(t, json.Unmarshal(body, &b))
		assert.Equal(t, apiErr{"invalid_cursor", "cursor tidak valid"}, b.Error, c)
	}
}

func idsOf(ds []items.DTO) []uuid.UUID {
	out := make([]uuid.UUID, len(ds))
	for i, d := range ds {
		out[i] = d.ID
	}
	return out
}

func TestArchiveHiddenProject404(t *testing.T) {
	e := newEnv(t, "BIL")
	priv := e.Project(e.C, "RHS", true)
	d := e.CreateIn(priv, `{"title":"Rahasia"}`)
	require.Equal(t, 200, e.Move(d.ID, e.StatusIn(priv.ID, "done"), nil).Code)
	arch := e.CreateIn(priv, `{"title":"Rahasia arsip"}`)
	require.Equal(t, 200, e.Move(arch.ID, e.StatusIn(priv.ID, "done"), nil).Code)
	e.MustAction(arch.ID, "archive")

	e.User("m@x.test", "Mira", "member")
	mc := e.Login("m@x.test")
	for _, c := range []struct {
		id   uuid.UUID
		verb string
	}{{d.ID, "archive"}, {arch.ID, "unarchive"}, {uuid.New(), "archive"}} {
		rec := e.Action(c.id, c.verb, "", mc)
		require.Equal(t, 404, rec.Code, rec.Body.String())
		assert.Equal(t, "item_not_found", errOf(t, rec).Code)
	}
	rec := e.Do("GET", "/api/projects/"+priv.ID.String()+"/archived", "", mc)
	require.Equal(t, 404, rec.Code, rec.Body.String())
	assert.Equal(t, "project_not_found", errOf(t, rec).Code)
	b, _ := json.Marshal(map[string]any{"status_id": e.StatusIn(priv.ID, "done")})
	rec = e.Do("POST", "/api/projects/"+priv.ID.String()+"/archive-closed", string(b), mc)
	require.Equal(t, 404, rec.Code, rec.Body.String())
	assert.Equal(t, "project_not_found", errOf(t, rec).Code)

	assert.Nil(t, e.Load(d.ID).ArchivedAt, "nothing changed")
	assert.NotNil(t, e.Load(arch.ID).ArchivedAt)

	// Logged out is 401, not a leak either.
	assert.Equal(t, 401, e.Action(d.ID, "archive", "", nil).Code)
	assert.Equal(t, 401, e.Do("GET", "/api/projects/"+priv.ID.String()+"/archived", "", nil).Code)
}

func (e *env) archiveClosed(statusID uuid.UUID) (int, []byte) {
	e.T.Helper()
	b, _ := json.Marshal(map[string]any{"status_id": statusID})
	rec := e.Do("POST", "/api/projects/"+e.P.ID.String()+"/archive-closed", string(b), e.C, "X-Client-Mutation-Id", "cm-col")
	return rec.Code, rec.Body.Bytes()
}

func TestArchiveClosedColumn(t *testing.T) {
	e := newEnv(t, "BIL")
	var col []items.DTO
	for i := range 3 {
		col = append(col, e.Done(fmt.Sprintf("Selesai %d", i)))
	}
	already := e.Done("Sudah arsip")
	e.MustAction(already.ID, "archive")
	todo := e.Create("Belum")
	cancelled := e.Create("Batal")
	require.Equal(t, 200, e.Move(cancelled.ID, e.Status("cancelled"), nil).Code)
	n := len(e.Events())

	code, body := e.archiveClosed(e.Status("done"))
	require.Equal(t, 200, code, string(body))
	assert.JSONEq(t, `{"archived":3,"skipped":0}`, string(body))
	evs := e.Events()[n:]
	for _, d := range col {
		de := itemEvents(evs, d.ID)
		require.Len(t, de, 1)
		assert.Equal(t, events.ItemDeleted, de[0].Type)
		assert.JSONEq(t, fmt.Sprintf(`{"id":%q,"reason":"archived"}`, d.ID), string(de[0].Payload))
		assert.Equal(t, d.Version+1, de[0].Version)
		assert.Equal(t, "cm-col", de[0].ClientMutationID)
		assert.Equal(t, "archived", lastActivity(e.Activities(d.ID)).Kind)
	}
	assert.Empty(t, itemEvents(evs, already.ID))
	assert.Empty(t, ofType(evs, events.ProjectResync))
	assert.Nil(t, e.Load(todo.ID).ArchivedAt)
	assert.Nil(t, e.Load(cancelled.ID).ArchivedAt, "only the given column")

	// Nothing left: 0 archived.
	code, body = e.archiveClosed(e.Status("done"))
	require.Equal(t, 200, code)
	assert.JSONEq(t, `{"archived":0,"skipped":0}`, string(body))

	// Only a Selesai/Dibatalkan column of this project.
	other := e.Project(e.C, "OTH", false)
	for _, st := range []uuid.UUID{e.Status("unstarted"), e.Status("awaiting_confirmation"), e.StatusIn(other.ID, "done"), uuid.New()} {
		code, body = e.archiveClosed(st)
		require.Equal(t, 422, code, string(body))
		var b struct{ Error apiErr }
		require.NoError(t, json.Unmarshal(body, &b))
		assert.Equal(t, "invalid_status", b.Error.Code)
	}
	code, body = e.archiveClosed(e.Status("cancelled"))
	require.Equal(t, 200, code, string(body))
	assert.JSONEq(t, `{"archived":1,"skipped":0}`, string(body))
	rec := e.Do("POST", "/api/projects/"+e.P.ID.String()+"/archive-closed", `{}`, e.C)
	assert.Equal(t, 422, rec.Code)
}

func TestArchiveClosedBulkThreshold(t *testing.T) {
	e := newEnv(t, "BIL")
	const n = items.BulkThreshold + 1
	var ids []uuid.UUID
	for i := range n {
		ids = append(ids, e.Create(fmt.Sprintf("Task %d", i)).ID)
	}
	e.Exec(`UPDATE work_items SET status_id=$2 WHERE project_id=$1`, e.P.ID, e.Status("done"))
	versions := map[uuid.UUID]int64{}
	for _, id := range ids {
		versions[id] = e.Load(id).Version
	}
	start := len(e.Events())

	code, body := e.archiveClosed(e.Status("done"))
	require.Equal(t, 200, code, string(body))
	assert.JSONEq(t, fmt.Sprintf(`{"archived":%d,"skipped":0}`, n), string(body))

	evs := e.Events()[start:]
	require.Len(t, evs, 1, "one project.resync, no item or activity events")
	assert.Equal(t, events.ProjectResync, evs[0].Type)
	assert.JSONEq(t, fmt.Sprintf(`{"reason":"archive_closed","items":%d}`, n), string(evs[0].Payload))
	assert.Equal(t, "cm-col", evs[0].ClientMutationID)
	assert.Equal(t, n, e.Count(`SELECT count(*) FROM activities WHERE project_id=$1 AND kind='archived'`, e.P.ID))
	for _, id := range ids {
		d := e.Load(id)
		assert.Equal(t, versions[id]+1, d.Version, "every item's version is bumped")
		assert.NotNil(t, d.ArchivedAt)
	}
	assert.Empty(t, e.SnapshotIDs())
}

// Ruling F21a: a comment of an archived item cannot be deleted either
// (archived items are read-only for members).
func TestArchivedCommentDeleteIsGated(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.Done("Arsip")
	rec := e.Do("POST", "/api/items/"+d.ID.String()+"/comments", commentBody, e.C)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var cm struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &cm))
	e.MustAction(d.ID, "archive")
	n := len(e.Events())

	rec = e.Do("DELETE", "/api/comments/"+cm.ID.String(), "", e.C)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"item_archived", msgArchived}, errOf(t, rec))
	assert.Len(t, e.Events(), n)
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM comments WHERE id=$1 AND deleted_at IS NULL`, cm.ID))

	// Restored, the comment can be deleted again.
	e.MustAction(d.ID, "unarchive")
	rec = e.Do("DELETE", "/api/comments/"+cm.ID.String(), "", e.C)
	require.Equal(t, 204, rec.Code, rec.Body.String())
}

// Ruling F21b: resending a failed requester email stays allowed on an
// archived item (it re-queues an existing email; no member-editable field
// changes). The version bump of an archived item emits nothing.
func TestArchivedRequesterResendStaysAllowed(t *testing.T) {
	e := newEnv(t, "BIL")
	b, _ := json.Marshal(map[string]string{"title": "Batal", "requester_email": "sari@kantor.id"})
	d := e.CreateIn(e.P, string(b))
	require.Equal(t, 200, e.Move(d.ID, e.Status("cancelled"), nil).Code)
	var outbox uuid.UUID
	require.NoError(t, e.Pool.QueryRow(context.Background(),
		`SELECT id FROM email_outbox WHERE item_id=$1 AND kind='cancelled'`, d.ID).Scan(&outbox))
	e.Exec(`UPDATE email_outbox SET status='failed', attempts=8, last_error='x' WHERE id=$1`, outbox)
	arch := e.MustAction(d.ID, "archive")
	n := len(e.Events())

	rec := e.Do("POST", "/api/items/"+d.ID.String()+"/requester/resend", "", e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM email_outbox WHERE id=$1 AND status='queued'`, outbox))
	got := e.Load(d.ID)
	assert.Equal(t, arch.Version+1, got.Version)
	assert.NotNil(t, got.ArchivedAt, "still archived")
	assert.Empty(t, itemEvents(e.Events()[n:], d.ID), "archived → archived emits nothing")
}

// Ruling F21d: the archive gate precedes the description write gate, so an
// old bundle editing an archived item's description learns why.
func TestPatchDescriptionOnArchivedIsItemArchived(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.Done("Arsip")
	arch := e.MustAction(d.ID, "archive")
	for name, body := range map[string]string{
		"without rev": `{"description":{"type":"doc","content":[]}}`,
		"with rev":    `{"description":{"type":"doc","content":[]},"expected_description_rev":0}`,
	} {
		rec := e.Do("PATCH", "/api/items/"+d.ID.String(), body, e.C)
		require.Equal(t, 409, rec.Code, name+": "+rec.Body.String())
		assert.Equal(t, apiErr{"item_archived", msgArchived}, errOf(t, rec), name)
	}
	assert.Equal(t, arch.Version, e.Load(d.ID).Version)
}

// Ruling F21d: a public project's archive is readable by any user, member of
// the project or not (the positive pair of TestArchiveHiddenProject404).
func TestPublicArchiveListForNonMember(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.Done("Arsip publik")
	e.MustAction(d.ID, "archive")
	e.User("m@x.test", "Mira", "member")
	mc := e.Login("m@x.test")
	require.Equal(t, 0, e.Count(`SELECT count(*) FROM project_members pm JOIN users u ON u.id = pm.user_id
		WHERE pm.project_id=$1 AND u.email='m@x.test'`, e.P.ID), "Mira is not a member of the project")

	rec := e.Do("GET", "/api/projects/"+e.P.ID.String()+"/archived", "", mc)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var pg struct{ Items []struct{ ID uuid.UUID } }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &pg))
	require.Len(t, pg.Items, 1)
	assert.Equal(t, d.ID, pg.Items[0].ID)
}

const msgOpenSubtasks = "Selesaikan atau lepaskan sub-task dulu sebelum mengarsipkan."

// sub creates a sub-task of parent.
func (e *env) sub(parent uuid.UUID, title string) items.DTO {
	e.T.Helper()
	b, _ := json.Marshal(map[string]any{"title": title, "parent_id": parent})
	return e.CreateIn(e.P, string(b))
}

// Ruling B3/F20: a parent with a live, unarchived sub-task in an open
// category (backlog, unstarted, started, review) cannot be archived.
func TestArchiveParentWithOpenSubtasks(t *testing.T) {
	e := newEnv(t, "BIL")
	parent := e.Done("Induk")
	open := e.sub(parent.ID, "Masih jalan")
	closed := e.sub(parent.ID, "Sudah")
	require.Equal(t, 200, e.Move(closed.ID, e.Status("done"), nil).Code)
	gone := e.sub(parent.ID, "Dihapus")
	require.Equal(t, 204, e.Do("DELETE", "/api/items/"+gone.ID.String(), "", e.C).Code)
	v := e.Load(parent.ID).Version

	for _, cat := range []string{"backlog", "unstarted", "started", "review"} {
		require.Equal(t, 200, e.Move(open.ID, e.Status(cat), nil).Code)
		rec := e.Action(parent.ID, "archive", "", e.C)
		require.Equal(t, 409, rec.Code, cat+": "+rec.Body.String())
		assert.Equal(t, apiErr{"has_open_subtasks", msgOpenSubtasks}, errOf(t, rec))
	}
	assert.Equal(t, v, e.Load(parent.ID).Version, "a refused archive changes nothing")
	assert.Nil(t, e.Load(parent.ID).ArchivedAt)

	// All children Done (or Dibatalkan) → 200.
	require.Equal(t, 200, e.Move(open.ID, e.Status("cancelled"), nil).Code)
	rec := e.Action(parent.ID, "archive", "", e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.NotNil(t, e.Load(parent.ID).ArchivedAt)

	// An archived sub-task does not hold its parent back.
	p2 := e.Done("Induk 2")
	kid := e.sub(p2.ID, "Anak arsip")
	require.Equal(t, 200, e.Move(kid.ID, e.Status("done"), nil).Code)
	e.MustAction(kid.ID, "archive")
	e.MustAction(p2.ID, "archive")
}

func TestArchiveClosedSkipsParentsWithOpenSubtasks(t *testing.T) {
	e := newEnv(t, "BIL")
	blocked := e.Done("Induk terbuka")
	e.sub(blocked.ID, "Anak terbuka")
	free := e.Done("Induk selesai")
	kid := e.sub(free.ID, "Anak selesai")
	require.Equal(t, 200, e.Move(kid.ID, e.Status("done"), nil).Code)
	plain := e.Done("Biasa")
	n := len(e.Events())

	code, body := e.archiveClosed(e.Status("done"))
	require.Equal(t, 200, code, string(body))
	// free, its done sub-task and plain are archived; blocked is skipped.
	assert.JSONEq(t, `{"archived":3,"skipped":1}`, string(body))
	assert.Nil(t, e.Load(blocked.ID).ArchivedAt)
	assert.Equal(t, blocked.Version, e.Load(blocked.ID).Version)
	assert.Empty(t, itemEvents(e.Events()[n:], blocked.ID))
	for _, id := range []uuid.UUID{free.ID, kid.ID, plain.ID} {
		assert.NotNil(t, e.Load(id).ArchivedAt)
	}
}

// Controller ruling on T9: a sub-task waiting for the requester's
// confirmation is unfinished work ("not closed", ruling F7), so it holds its
// parent back too.
func TestArchiveParentWithAwaitingSubtask(t *testing.T) {
	e := newEnv(t, "BIL")
	parent := e.Done("Induk")
	b, _ := json.Marshal(map[string]any{"title": "Anak", "parent_id": parent.ID, "requester_email": "sari@kantor.id"})
	kid := e.CreateIn(e.P, string(b))
	rec := e.Move(kid.ID, e.Status("done"), map[string]any{"completion_note": "Sudah"})
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.Equal(t, "awaiting_confirmation", e.Category(kid.ID))

	rec = e.Action(parent.ID, "archive", "", e.C)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"has_open_subtasks", msgOpenSubtasks}, errOf(t, rec))

	code, body := e.archiveClosed(e.Status("done"))
	require.Equal(t, 200, code, string(body))
	assert.JSONEq(t, `{"archived":0,"skipped":1}`, string(body))
	assert.Nil(t, e.Load(parent.ID).ArchivedAt)
}

// AppSec L1: a q that is not valid UTF-8 or holds NUL is refused like search
// does (422 invalid_query), never sent to Postgres (a logged 500).
func TestArchivedListRejectsInvalidQuery(t *testing.T) {
	e := newEnv(t, "ARQ")
	for _, q := range []string{"%FF", "a%00b", "%C3"} {
		rec := e.Do("GET", "/api/projects/"+e.P.ID.String()+"/archived?q="+q, "", e.C)
		assert.Equal(t, 422, rec.Code, "q=%s: %s", q, rec.Body.String())
		assert.Contains(t, rec.Body.String(), `"invalid_query"`, q)
	}
	code, _, body := e.archived("ok", "")
	assert.Equal(t, 200, code, string(body))
}

// AppSec L5: "Arsipkan semua di kolom ini" archives at most 1000 items in one
// request; a bigger column is refused whole (422 too_many) before any row is
// locked, and at the cap it goes through.
func TestArchiveClosedColumnCap(t *testing.T) {
	e := newEnv(t, "BIL")
	done := e.Status("done")
	e.Exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, priority, sort_key, created_by)
		SELECT gen_random_uuid(), $1, g, 'task', 'Selesai ' || g, $2, 'none', 'a' || lpad(g::text, 5, '0'),
		       (SELECT created_by FROM projects WHERE id = $1)
		FROM generate_series(1, $3::int + 1) g`, e.P.ID, done, archive.MaxColumnArchive)
	code, body := e.archiveClosed(done)
	require.Equal(t, 422, code, string(body))
	assert.JSONEq(t, `{"error":{"code":"too_many","message":"Kolom ini berisi lebih dari 1000 task. Arsipkan bertahap: nyalakan arsip otomatis di pengaturan proyek, atau arsipkan task satu per satu."}}`, string(body))
	assert.Zero(t, e.Count(`SELECT count(*) FROM work_items WHERE archived_at IS NOT NULL`))

	e.Exec(`UPDATE work_items SET deleted_at = now() WHERE id = (SELECT id FROM work_items WHERE project_id = $1 ORDER BY id LIMIT 1)`, e.P.ID)
	start := time.Now()
	code, body = e.archiveClosed(done)
	require.Equal(t, 200, code, string(body))
	t.Logf("archiving %d items took %s", archive.MaxColumnArchive, time.Since(start))
	assert.JSONEq(t, `{"archived":1000,"skipped":0}`, string(body))
}
