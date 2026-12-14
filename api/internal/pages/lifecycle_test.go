package pages_test

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/events"
	"pmapp/internal/pages"
)

func (e *env) del(id uuid.UUID) *httptest.ResponseRecorder {
	return e.do("DELETE", "/api/pages/"+id.String(), "", e.c)
}

type restoreResp struct {
	Page       meta `json:"page"`
	MovedToTop bool `json:"moved_to_top"`
}

func (e *env) restore(id uuid.UUID) (*httptest.ResponseRecorder, restoreResp) {
	e.t.Helper()
	rec := e.do("POST", "/api/pages/"+id.String()+"/restore", "", e.c)
	var r restoreResp
	if rec.Code == 200 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &r))
	}
	return rec, r
}

func (e *env) grant(page uuid.UUID, expires time.Time) {
	e.t.Helper()
	e.exec(`INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at) VALUES ($1, $2, $3, $4, $5, 'write', $6)`,
		uuid.Must(uuid.NewV7()), page, e.pid, e.admin, uuid.Must(uuid.NewV7()), expires)
}

func (e *env) count(q string, args ...any) int {
	e.t.Helper()
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

type deletedRow struct {
	batch     *uuid.UUID
	deletedBy *uuid.UUID
	deleted   bool
	version   int64
}

func (e *env) deletedState(id uuid.UUID) deletedRow {
	e.t.Helper()
	var r deletedRow
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT delete_batch, deleted_by, deleted_at IS NOT NULL, version FROM pages WHERE id = $1`, id).Scan(&r.batch, &r.deletedBy, &r.deleted, &r.version))
	return r
}

func TestDeletePageWithChildrenOneBatch(t *testing.T) {
	e := newEnv(t)
	parent := e.create(`{"title":"Induk"}`)
	c1 := e.create(`{"parent_id":"` + parent.ID.String() + `"}`)
	c2 := e.create(`{"parent_id":"` + parent.ID.String() + `"}`)
	other := e.create(`{"title":"Lain"}`)
	for _, id := range []uuid.UUID{parent.ID, c1.ID, c2.ID, other.ID} {
		e.grant(id, time.Now().Add(time.Hour))
	}
	base := len(e.pageEvents())

	rec := e.del(parent.ID)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	first := e.deletedState(parent.ID)
	require.NotNil(t, first.batch)
	for _, id := range []uuid.UUID{parent.ID, c1.ID, c2.ID} {
		s := e.deletedState(id)
		assert.True(t, s.deleted)
		assert.Equal(t, *first.batch, *s.batch, "one batch")
		require.NotNil(t, s.deletedBy)
		assert.Equal(t, e.admin, *s.deletedBy)
		assert.EqualValues(t, 2, s.version)
	}
	assert.False(t, e.deletedState(other.ID).deleted)

	evs := e.pageEvents()[base:]
	require.Len(t, evs, 3)
	got := map[uuid.UUID]bool{}
	for _, ev := range evs {
		assert.Equal(t, events.PageDeleted, ev.Type)
		assert.EqualValues(t, 2, ev.Version, "the event carries the new version (P30)")
		assert.JSONEq(t, `{"id":"`+ev.EntityID.String()+`"}`, string(ev.Payload))
		got[ev.EntityID] = true
	}
	assert.Equal(t, map[uuid.UUID]bool{parent.ID: true, c1.ID: true, c2.ID: true}, got)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM collab_grants WHERE page_id = ANY($1)`, []uuid.UUID{parent.ID, c1.ID, c2.ID}))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM collab_grants WHERE page_id = $1`, other.ID))

	// Deleting it again: gone, 404.
	rec = e.del(parent.ID)
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "page_not_found", errOf(t, rec).Code)
}

func TestDeleteOnlyCreatorOrAdmin(t *testing.T) {
	e := newEnv(t)
	e.user("b@x.test", "Bob", "member")
	bob := e.login("b@x.test")
	adminPage := e.create(`{"title":"Admin"}`)
	rec := e.do("DELETE", "/api/pages/"+adminPage.ID.String(), "", bob)
	require.Equal(t, 403, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"forbidden", "Hanya pembuat halaman atau admin yang bisa menghapusnya."}, errOf(t, rec))
	assert.False(t, e.deletedState(adminPage.ID).deleted)

	rec = e.createRaw(e.pid, bob, `{"title":"Bob"}`)
	require.Equal(t, 201, rec.Code)
	var b struct{ Page meta }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b))
	require.Equal(t, 204, e.do("DELETE", "/api/pages/"+b.Page.ID.String(), "", bob).Code, "creator")
	rec = e.createRaw(e.pid, bob, `{"title":"Bob 2"}`)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b))
	require.Equal(t, 204, e.del(b.Page.ID).Code, "admin")
}

func TestRestoreWholeBatch(t *testing.T) {
	e := newEnv(t)
	parent := e.create(`{"title":"Induk"}`)
	c1 := e.create(`{"parent_id":"` + parent.ID.String() + `"}`)
	c2 := e.create(`{"parent_id":"` + parent.ID.String() + `"}`)
	require.Equal(t, 204, e.del(parent.ID).Code)
	base := len(e.pageEvents())

	rec, r := e.restore(c1.ID)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.False(t, r.MovedToTop)
	assert.Equal(t, c1.ID, r.Page.ID)
	require.NotNil(t, r.Page.ParentID)
	assert.Equal(t, parent.ID, *r.Page.ParentID)
	assert.Equal(t, c1.SortKey, r.Page.SortKey)
	assert.EqualValues(t, 3, r.Page.Version)
	for _, id := range []uuid.UUID{parent.ID, c1.ID, c2.ID} {
		s := e.deletedState(id)
		assert.False(t, s.deleted)
		assert.Nil(t, s.batch)
		assert.Nil(t, s.deletedBy)
	}
	evs := e.pageEvents()[base:]
	require.Len(t, evs, 3)
	for _, ev := range evs {
		assert.Equal(t, events.PageRestored, ev.Type)
		assert.EqualValues(t, 3, ev.Version)
		assert.Equal(t, sorted(metaKeys), keysOf(t, ev.Payload))
	}
	assert.Equal(t, parent.ID, evs[0].EntityID, "the parent comes back before its children")
}

func TestRestoreChildWhoseParentStaysDeleted(t *testing.T) {
	e := newEnv(t)
	parent := e.create(`{"title":"Induk"}`)
	child := e.create(`{"parent_id":"` + parent.ID.String() + `"}`)
	last := e.create(`{"title":"Terakhir"}`)
	require.Equal(t, 204, e.del(child.ID).Code)
	require.Equal(t, 204, e.del(parent.ID).Code)

	rec, r := e.restore(child.ID)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.True(t, r.MovedToTop)
	assert.Nil(t, r.Page.ParentID)
	assert.Less(t, last.SortKey, r.Page.SortKey, "last at the top level")
	assert.True(t, e.deletedState(parent.ID).deleted, "the parent's own batch stays in the trash")
}

// A sub-page's parent that has itself become a sub-page meanwhile (allowed
// while its own children were in the trash) cannot take it back: one level
// (G16), so the restored child goes to the top level.
func TestRestoreChildWhoseParentBecameSubPage(t *testing.T) {
	e := newEnv(t)
	top := e.create(`{"title":"Atas"}`)
	parent := e.create(`{"title":"Induk"}`)
	child := e.create(`{"parent_id":"` + parent.ID.String() + `"}`)
	require.Equal(t, 204, e.del(child.ID).Code)
	require.Equal(t, 200, e.patch(parent.ID, `{"parent_id":"`+top.ID.String()+`"}`).Code)

	rec, r := e.restore(child.ID)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.True(t, r.MovedToTop)
	assert.Nil(t, r.Page.ParentID)
}

func TestRestoreLivePageIsNoop(t *testing.T) {
	e := newEnv(t)
	p := e.create(`{"title":"Hidup"}`)
	base := len(e.pageEvents())
	rec, r := e.restore(p.ID)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.False(t, r.MovedToTop)
	assert.EqualValues(t, 1, r.Page.Version)
	assert.Equal(t, base, len(e.pageEvents()))
}

func TestRestoreRespectsPageLimit(t *testing.T) {
	e := newEnv(t)
	p := e.create(`{"title":"Dihapus"}`)
	require.Equal(t, 204, e.del(p.ID).Code)
	e.exec(`INSERT INTO pages (id, project_id, sort_key) SELECT gen_random_uuid(), $1, 'a0' FROM generate_series(1, $2::int)`, e.pid, pages.MaxPagesPerProject)
	rec, _ := e.restore(p.ID)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"too_many_pages", "Maksimal 1000 halaman per proyek."}, errOf(t, rec))
	assert.True(t, e.deletedState(p.ID).deleted)
}

func TestTrashLists30Days(t *testing.T) {
	e := newEnv(t)
	recent, older, old := e.create(`{"title":"Baru"}`), e.create(`{"title":"29 hari"}`), e.create(`{"title":"31 hari"}`)
	for _, p := range []meta{recent, older, old} {
		require.Equal(t, 204, e.del(p.ID).Code)
	}
	e.exec(`UPDATE pages SET deleted_at = now() - interval '29 days' WHERE id = $1`, older.ID)
	e.exec(`UPDATE pages SET deleted_at = now() - interval '31 days' WHERE id = $1`, old.ID)
	e.create(`{"title":"Hidup"}`)

	rec := e.do("GET", "/api/projects/"+e.pid.String()+"/pages/trash", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var b struct {
		Pages []json.RawMessage `json:"pages"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b))
	require.Len(t, b.Pages, 2)
	var ids []uuid.UUID
	for _, raw := range b.Pages {
		assert.Equal(t, sorted(append(append([]string{}, metaKeys...), "deleted_at", "deleted_by")), keysOf(t, raw))
		var m struct {
			ID        uuid.UUID `json:"id"`
			DeletedBy uuid.UUID `json:"deleted_by"`
			DeletedAt time.Time `json:"deleted_at"`
		}
		require.NoError(t, json.Unmarshal(raw, &m))
		assert.Equal(t, e.admin, m.DeletedBy)
		assert.False(t, m.DeletedAt.IsZero())
		ids = append(ids, m.ID)
	}
	assert.Equal(t, []uuid.UUID{recent.ID, older.ID}, ids, "newest first")
}

func TestTrashHiddenProject(t *testing.T) {
	e := newEnv(t)
	e.user("b@x.test", "Bob", "member")
	bob := e.login("b@x.test")
	priv := e.project(e.c, "PRV", true)
	rec := e.do("GET", "/api/projects/"+priv.String()+"/pages/trash", "", bob)
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "project_not_found", errOf(t, rec).Code)
}

func TestRevisionsListAndPreview(t *testing.T) {
	e := newEnv(t)
	siti := e.user("s@x.test", "Siti", "member")
	p := e.create(`{"title":"Revisi"}`)
	ghost := uuid.Must(uuid.NewV7()) // an editor id with no user row
	revs := make([]uuid.UUID, 3)
	for i := range revs {
		revs[i] = uuid.Must(uuid.NewV7())
		e.exec(`INSERT INTO page_revisions (id, page_id, project_id, content, content_text, editor_ids, created_at)
			VALUES ($1, $2, $3, $4::jsonb, 'teks', $5, now() - make_interval(hours => $6))`,
			revs[i], p.ID, e.pid, `{"type":"doc","n":`+string(rune('0'+i))+`}`, []uuid.UUID{e.admin, siti, ghost}, 3-i)
	}
	rec := e.do("GET", "/api/pages/"+p.ID.String()+"/revisions", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var l struct {
		Revisions []struct {
			ID        uuid.UUID `json:"id"`
			CreatedAt time.Time `json:"created_at"`
			Editors   []struct {
				ID   uuid.UUID `json:"id"`
				Name string    `json:"name"`
			} `json:"editors"`
		} `json:"revisions"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &l))
	require.Len(t, l.Revisions, 3)
	assert.Equal(t, revs[2], l.Revisions[0].ID, "newest first")
	assert.Equal(t, revs[0], l.Revisions[2].ID)
	require.Len(t, l.Revisions[0].Editors, 2, "unknown user ids omitted")
	assert.Equal(t, "Admin", l.Revisions[0].Editors[0].Name)
	assert.Equal(t, "Siti", l.Revisions[0].Editors[1].Name)

	rec = e.do("GET", "/api/page-revisions/"+revs[1].String(), "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var pv struct {
		Revision struct {
			ID     uuid.UUID `json:"id"`
			PageID uuid.UUID `json:"page_id"`
		} `json:"revision"`
		Content json.RawMessage `json:"content"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &pv))
	assert.Equal(t, revs[1], pv.Revision.ID)
	assert.Equal(t, p.ID, pv.Revision.PageID)
	assert.JSONEq(t, `{"type":"doc","n":1}`, string(pv.Content))

	// Hidden: a private project's page for a non-member, a deleted page, a
	// random id: all 404 page_not_found, the same bytes.
	e.user("b@x.test", "Bob", "member")
	bob := e.login("b@x.test")
	priv := e.project(e.c, "PRV", true)
	rec = e.createRaw(priv, e.c, `{"title":"Rahasia"}`)
	var hp struct{ Page meta }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &hp))
	hiddenRev := uuid.Must(uuid.NewV7())
	e.exec(`INSERT INTO page_revisions (id, page_id, project_id, created_at) VALUES ($1, $2, $3, now())`, hiddenRev, hp.Page.ID, priv)
	gone := e.create(`{"title":"Dihapus"}`)
	goneRev := uuid.Must(uuid.NewV7())
	e.exec(`INSERT INTO page_revisions (id, page_id, project_id, created_at) VALUES ($1, $2, $3, now())`, goneRev, gone.ID, e.pid)
	require.Equal(t, 204, e.del(gone.ID).Code)
	notFound := `{"error":{"code":"page_not_found","message":"Halaman tidak ditemukan."}}`
	for _, path := range []string{
		"/api/page-revisions/" + hiddenRev.String(),
		"/api/page-revisions/" + goneRev.String(),
		"/api/page-revisions/" + uuid.Must(uuid.NewV7()).String(),
		"/api/pages/" + hp.Page.ID.String() + "/revisions",
		"/api/pages/" + gone.ID.String() + "/revisions",
	} {
		rec := e.do("GET", path, "", bob)
		require.Equal(t, 404, rec.Code, path)
		assert.JSONEq(t, notFound, rec.Body.String(), path)
	}
}

// Deleted more than 30 days ago (not purged yet): gone from the trash, so
// not restorable either.
func TestRestoreRefusesPastTrashWindow(t *testing.T) {
	e := newEnv(t)
	p := e.create(`{"title":"Lama"}`)
	require.Equal(t, 204, e.del(p.ID).Code)
	e.exec(`UPDATE pages SET deleted_at = now() - interval '31 days' WHERE id = $1`, p.ID)
	rec, _ := e.restore(p.ID)
	require.Equal(t, 404, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"error":{"code":"page_not_found","message":"Halaman tidak ditemukan."}}`, rec.Body.String())
	assert.True(t, e.deletedState(p.ID).deleted)
}

// The page's old key went to a page created meanwhile (rank.After of the same
// last sibling): the restored page goes right after it, never on it.
func TestRestoreKeyTakenMeanwhile(t *testing.T) {
	e := newEnv(t)
	a := e.create(`{"title":"A"}`)
	b := e.create(`{"title":"B"}`)
	require.Equal(t, 204, e.del(b.ID).Code)
	c := e.create(`{"title":"C"}`)
	require.Equal(t, b.SortKey, c.SortKey, "precondition: c took b's key")
	rec, r := e.restore(b.ID)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.False(t, r.MovedToTop)
	assert.Less(t, a.SortKey, r.Page.SortKey)
	assert.Less(t, c.SortKey, r.Page.SortKey, "right after the page holding its old key")
}

// A trashed sub-page never outlives its parent: a parent is deleted after
// its trashed children (its live ones go in its own batch), the purge goes
// in deleted_at order with the same cutoff as the restore window, so the
// "parent purged, child still restorable" state cannot arise.
func TestPurgeNeverOrphansRestorableChild(t *testing.T) {
	e := newEnv(t)
	parent := e.create(`{"title":"Induk"}`)
	child := e.create(`{"parent_id":"` + parent.ID.String() + `"}`)
	require.Equal(t, 204, e.del(child.ID).Code)
	require.Equal(t, 204, e.del(parent.ID).Code)
	e.exec(`UPDATE pages SET deleted_at = now() - interval '32 days' WHERE id = $1`, child.ID)
	e.exec(`UPDATE pages SET deleted_at = now() - interval '31 days' WHERE id = $1`, parent.ID)
	res, err := pages.Housekeep(context.Background(), e.pool)
	require.NoError(t, err)
	assert.EqualValues(t, 2, res.Purged, "the child goes no later than its parent")
	rec, _ := e.restore(child.ID)
	assert.Equal(t, 404, rec.Code)
}

func TestDeleteRestoreHiddenOrArchived(t *testing.T) {
	e := newEnv(t)
	e.user("b@x.test", "Bob", "member")
	bob := e.login("b@x.test")
	priv := e.project(e.c, "PRV", true)
	rec := e.createRaw(priv, e.c, `{"title":"Rahasia"}`)
	require.Equal(t, 201, rec.Code)
	var hp struct{ Page meta }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &hp))
	trashed := e.createRaw(priv, e.c, `{"title":"Rahasia dihapus"}`)
	var tp struct{ Page meta }
	require.NoError(t, json.Unmarshal(trashed.Body.Bytes(), &tp))
	require.Equal(t, 204, e.del(tp.Page.ID).Code)

	strip := func(rec *httptest.ResponseRecorder) []any {
		h := rec.Header().Clone()
		h.Del("Date")
		return []any{rec.Code, rec.Body.String(), h}
	}
	random := uuid.Must(uuid.NewV7()).String()
	for _, c := range []struct{ method, suffix string }{{"DELETE", ""}, {"POST", "/restore"}} {
		want := strip(e.do(c.method, "/api/pages/"+random+c.suffix, "", bob))
		assert.Equal(t, 404, want[0])
		for _, id := range []uuid.UUID{hp.Page.ID, tp.Page.ID} {
			assert.Equal(t, want, strip(e.do(c.method, "/api/pages/"+id.String()+c.suffix, "", bob)), "%s %s", c.method, id)
		}
	}
	assert.False(t, e.deletedState(hp.Page.ID).deleted)
	assert.True(t, e.deletedState(tp.Page.ID).deleted)

	// Archived project: both are 409 project_archived.
	live := e.create(`{"title":"Hidup"}`)
	gone := e.create(`{"title":"Sampah"}`)
	require.Equal(t, 204, e.del(gone.ID).Code)
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, e.pid)
	for _, rec := range []*httptest.ResponseRecorder{e.del(live.ID), e.do("POST", "/api/pages/"+gone.ID.String()+"/restore", "", e.c)} {
		require.Equal(t, 409, rec.Code, rec.Body.String())
		assert.Equal(t, "project_archived", errOf(t, rec).Code)
	}
}
