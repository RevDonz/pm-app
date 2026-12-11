package archive_test

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/archive"
	"pmapp/internal/events"
	"pmapp/internal/items"
)

// setAutoArchive sets a project's auto_archive_days directly (nil = off).
func (e *env) setAutoArchive(projectID uuid.UUID, days *int) {
	e.t.Helper()
	e.exec(`UPDATE projects SET auto_archive_days=$2 WHERE id=$1`, projectID, days)
}

func days(n int) *int { return &n }

// statusAt moves every status-history row of the item to at, so its last
// status change happened then.
func (e *env) statusAt(itemID uuid.UUID, at time.Time) {
	e.t.Helper()
	e.exec(`UPDATE item_status_history SET at=$2 WHERE item_id=$1`, itemID, at)
}

func (e *env) archivedAt(id uuid.UUID) *time.Time {
	e.t.Helper()
	var at *time.Time
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT archived_at FROM work_items WHERE id=$1`, id).Scan(&at))
	return at
}

func TestAutoArchiveEligibility(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	now := time.Now()
	e.setAutoArchive(e.p.ID, days(7))

	old := e.done("Selesai 8 hari")
	e.statusAt(old.ID, now.Add(-8*24*time.Hour))
	fresh := e.done("Selesai 6 hari")
	e.statusAt(fresh.ID, now.Add(-6*24*time.Hour))
	cancelled := e.create("Dibatalkan 8 hari")
	require.Equal(t, 200, e.move(cancelled.ID, e.status("cancelled"), nil).Code)
	cancelled = e.load(cancelled.ID)
	e.statusAt(cancelled.ID, now.Add(-8*24*time.Hour))
	todo := e.create("Masih To Do")
	e.statusAt(todo.ID, now.Add(-30*24*time.Hour))
	declined := e.create("Permintaan ditolak")
	require.Equal(t, 200, e.move(declined.ID, e.status("cancelled"), nil).Code)
	e.exec(`UPDATE work_items SET intake_state='declined' WHERE id=$1`, declined.ID)
	e.statusAt(declined.ID, now.Add(-30*24*time.Hour))
	parent := e.done("Induk dengan anak terbuka")
	kid := e.sub(parent.ID, "Anak terbuka")
	e.statusAt(parent.ID, now.Add(-8*24*time.Hour))
	e.statusAt(kid.ID, now.Add(-30*24*time.Hour))

	// A project with auto-archive off is untouched, and so is an archived one.
	off := e.project(e.c, "OFF", false)
	offItem := e.createIn(off, `{"title":"Lama"}`)
	e.exec(`UPDATE work_items SET status_id=$2 WHERE id=$1`, offItem.ID, e.statusIn(off.ID, "done"))
	e.statusAt(offItem.ID, now.Add(-90*24*time.Hour))
	gone := e.project(e.c, "ARS", false)
	e.setAutoArchive(gone.ID, days(7))
	goneItem := e.createIn(gone, `{"title":"Lama"}`)
	e.exec(`UPDATE work_items SET status_id=$2 WHERE id=$1`, goneItem.ID, e.statusIn(gone.ID, "done"))
	e.statusAt(goneItem.ID, now.Add(-90*24*time.Hour))
	e.exec(`UPDATE projects SET archived_at=now() WHERE id=$1`, gone.ID)

	n, nOff, nGone := len(e.events()), len(e.eventsOf(off.ID)), len(e.eventsOf(gone.ID))
	var woken atomic.Int32
	wake := func() { woken.Add(1) }
	res, err := archive.AutoArchive(ctx, e.pool, now, wake)
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{Projects: 1, Archived: 2, Skipped: 1}, res)
	assert.Equal(t, int32(1), woken.Load(), "the dispatcher is woken after the commit")

	evs := e.events()[n:]
	for _, d := range []items.DTO{old, cancelled} {
		assert.NotNil(t, e.archivedAt(d.ID), d.Title)
		de := itemEvents(evs, d.ID)
		require.Len(t, de, 1, d.Title)
		assert.Equal(t, events.ItemDeleted, de[0].Type)
		assert.JSONEq(t, fmt.Sprintf(`{"id":%q,"reason":"archived"}`, d.ID), string(de[0].Payload))
		assert.Equal(t, d.Version+1, de[0].Version)
		assert.Nil(t, de[0].ActorUserID, "the system archived it")
		assert.Empty(t, de[0].ClientMutationID)
		last := lastActivity(e.activities(d.ID))
		assert.Equal(t, "archived", last.Kind)
		assert.Nil(t, last.ActorUserID)
		require.NotNil(t, last.ActorLabel)
		assert.Equal(t, "Sistem", *last.ActorLabel)
	}
	for _, id := range []uuid.UUID{fresh.ID, todo.ID, declined.ID, parent.ID, kid.ID, offItem.ID, goneItem.ID} {
		assert.Nil(t, e.archivedAt(id))
		assert.Empty(t, itemEvents(evs, id))
	}
	assert.Len(t, e.eventsOf(off.ID), nOff, "no event in the project with auto-archive off")
	assert.Len(t, e.eventsOf(gone.ID), nGone, "no event in the archived project")
	assert.Empty(t, ofType(evs, events.ProjectResync))

	// Nothing more to do: the parent is still skipped.
	res, err = archive.AutoArchive(ctx, e.pool, now, wake)
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{Projects: 1, Archived: 0, Skipped: 1}, res)
	assert.Equal(t, int32(1), woken.Load(), "nothing emitted, nothing to wake")

	// Turning the setting off stops it.
	e.setAutoArchive(e.p.ID, nil)
	e.statusAt(fresh.ID, now.Add(-8*24*time.Hour))
	res, err = archive.AutoArchive(ctx, e.pool, now, nil)
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{}, res)
	assert.Nil(t, e.archivedAt(fresh.ID))
}

// Ruling B2: a restored item counts from the moment it was restored.
func TestAutoArchiveRespectsUnarchivedAt(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	now := time.Now()
	e.setAutoArchive(e.p.ID, days(7))
	d := e.done("Dipulihkan")
	e.statusAt(d.ID, now.Add(-30*24*time.Hour))
	e.mustAction(d.ID, "archive")
	e.mustAction(d.ID, "unarchive")
	restored := now.Add(-2 * 24 * time.Hour).Truncate(time.Microsecond)
	e.exec(`UPDATE work_items SET unarchived_at=$2 WHERE id=$1`, d.ID, restored)

	res, err := archive.AutoArchive(ctx, e.pool, now, nil)
	require.NoError(t, err)
	assert.Equal(t, 0, res.Archived)
	assert.Nil(t, e.archivedAt(d.ID))

	// Exactly N days after the restore is not older than N days yet.
	res, err = archive.AutoArchive(ctx, e.pool, restored.Add(7*24*time.Hour), nil)
	require.NoError(t, err)
	assert.Equal(t, 0, res.Archived)
	assert.Nil(t, e.archivedAt(d.ID))

	res, err = archive.AutoArchive(ctx, e.pool, restored.Add(7*24*time.Hour+time.Second), nil)
	require.NoError(t, err)
	assert.Equal(t, 1, res.Archived)
	assert.NotNil(t, e.archivedAt(d.ID))
}

func TestAutoArchiveBatch200(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	now := time.Now()
	e.setAutoArchive(e.p.ID, days(14))
	const n = archive.AutoArchiveBatch + 5
	ids := make([]uuid.UUID, 0, n)
	for i := range n {
		ids = append(ids, e.create(fmt.Sprintf("Task %d", i)).ID)
	}
	e.exec(`UPDATE work_items SET status_id=$2 WHERE project_id=$1`, e.p.ID, e.status("done"))
	e.exec(`UPDATE item_status_history SET at=$2 WHERE project_id=$1`, e.p.ID, now.Add(-15*24*time.Hour))
	versions := map[uuid.UUID]int64{}
	for _, id := range ids {
		versions[id] = e.load(id).Version
	}
	start := len(e.events())

	// Out of time budget: one transaction (one batch) per project only.
	restore := archive.SetAutoArchiveBudget(0)
	res, err := archive.AutoArchive(ctx, e.pool, now, nil)
	restore()
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{Projects: 1, Archived: archive.AutoArchiveBatch}, res)
	evs := e.events()[start:]
	require.Len(t, evs, 1, "one project.resync, no item or activity events")
	assert.Equal(t, events.ProjectResync, evs[0].Type)
	assert.JSONEq(t, fmt.Sprintf(`{"reason":"auto_archive","items":%d}`, archive.AutoArchiveBatch), string(evs[0].Payload))
	assert.Nil(t, evs[0].ActorUserID)
	assert.Equal(t, archive.AutoArchiveBatch,
		e.count(`SELECT count(*) FROM activities WHERE project_id=$1 AND kind='archived' AND actor_user_id IS NULL AND actor_label='Sistem'`, e.p.ID))
	archived := 0
	for _, id := range ids {
		if at := e.archivedAt(id); at != nil {
			archived++
			assert.Equal(t, versions[id]+1, e.load(id).Version, "every archived item's version is bumped")
		} else {
			assert.Equal(t, versions[id], e.load(id).Version)
		}
	}
	assert.Equal(t, archive.AutoArchiveBatch, archived)

	// The next round takes the rest, with an event per item (5 <= 100).
	start = len(e.events())
	res, err = archive.AutoArchive(ctx, e.pool, now, nil)
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{Projects: 1, Archived: 5}, res)
	evs = e.events()[start:]
	assert.Len(t, ofType(evs, events.ItemDeleted), 5)
	assert.Empty(t, ofType(evs, events.ProjectResync))
	assert.Empty(t, e.snapshotIDs())
}

// Two api instances (a deploy overlap) running the round at once archive
// each item once: the project lock serialises them and the second one
// selects its candidates after the first committed.
func TestAutoArchiveConcurrentRunnersSingleEffect(t *testing.T) {
	e := newEnv(t, "BIL")
	now := time.Now()
	e.setAutoArchive(e.p.ID, days(7))
	var ids []uuid.UUID
	for i := range 5 {
		ids = append(ids, e.done(fmt.Sprintf("Task %d", i)).ID)
	}
	e.exec(`UPDATE item_status_history SET at=$2 WHERE project_id=$1`, e.p.ID, now.Add(-8*24*time.Hour))
	start := len(e.events())

	var wg sync.WaitGroup
	results := make([]archive.AutoResult, 2)
	errs := make([]error, 2)
	for i := range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], errs[i] = archive.AutoArchive(context.Background(), e.pool, now, nil)
		}()
	}
	wg.Wait()
	require.NoError(t, errs[0])
	require.NoError(t, errs[1])
	assert.Equal(t, 5, results[0].Archived+results[1].Archived)
	assert.Len(t, ofType(e.events()[start:], events.ItemDeleted), 5)
	for _, id := range ids {
		assert.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='archived'`, id))
	}
}

// Spec §5.0.6: an archived item that the Fase 1.1 api (rolled back, it shows
// archived items on the board) moved out of Selesai/Dibatalkan is restored
// to the board by the system when Fase 2 runs again.
func TestReconcileRestoresOpenArchived(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	moved := e.done("Dipindah api 1.1")
	e.mustAction(moved.ID, "archive")
	stays := e.done("Tetap arsip")
	e.mustAction(stays.ID, "archive")
	deleted := e.done("Dihapus api 1.1")
	e.mustAction(deleted.ID, "archive")
	// As the 1.1 api would: a plain status change and a soft delete.
	e.exec(`UPDATE work_items SET status_id=$2, version=version+1 WHERE id=$1`, moved.ID, e.status("started"))
	e.exec(`UPDATE work_items SET status_id=$2, deleted_at=now() WHERE id=$1`, deleted.ID, e.status("started"))
	before := e.load(moved.ID)
	n := len(e.events())

	restored, err := archive.Reconcile(ctx, e.pool, nil)
	require.NoError(t, err)
	assert.Equal(t, 1, restored)

	var archivedAt, unarchivedAt *time.Time
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT archived_at, unarchived_at FROM work_items WHERE id=$1`, moved.ID).
		Scan(&archivedAt, &unarchivedAt))
	assert.Nil(t, archivedAt)
	assert.NotNil(t, unarchivedAt, "the auto-archive clock restarts")
	evs := e.events()[n:]
	ie := itemEvents(evs, moved.ID)
	require.Len(t, ie, 1)
	assert.Equal(t, events.ItemCreated, ie[0].Type)
	assert.Equal(t, before.Version+1, ie[0].Version)
	assert.Nil(t, ie[0].ActorUserID)
	last := lastActivity(e.activities(moved.ID))
	assert.Equal(t, "unarchived", last.Kind)
	assert.Nil(t, last.ActorUserID)
	require.NotNil(t, last.ActorLabel)
	assert.Equal(t, "Sistem", *last.ActorLabel)
	assert.Contains(t, e.snapshotIDs(), moved.ID)

	assert.NotNil(t, e.archivedAt(stays.ID), "a closed archived item stays archived")
	assert.Empty(t, itemEvents(evs, stays.ID))
	assert.NotNil(t, e.archivedAt(deleted.ID), "a deleted item is left alone")
	assert.Empty(t, itemEvents(evs, deleted.ID))

	restored, err = archive.Reconcile(ctx, e.pool, nil)
	require.NoError(t, err)
	assert.Equal(t, 0, restored, "idempotent")
}

func TestReconcileBulkThreshold(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	const n = items.BulkThreshold + 1
	for i := range n {
		e.create(fmt.Sprintf("Task %d", i))
	}
	e.exec(`UPDATE work_items SET status_id=$2 WHERE project_id=$1`, e.p.ID, e.status("done"))
	code, body := e.archiveClosed(e.status("done"))
	require.Equal(t, 200, code, string(body))
	e.exec(`UPDATE work_items SET status_id=$2 WHERE project_id=$1`, e.p.ID, e.status("unstarted"))
	start := len(e.events())

	restored, err := archive.Reconcile(ctx, e.pool, nil)
	require.NoError(t, err)
	assert.Equal(t, n, restored)
	evs := e.events()[start:]
	require.Len(t, evs, 1, "one project.resync, no item or activity events")
	assert.Equal(t, events.ProjectResync, evs[0].Type)
	assert.JSONEq(t, fmt.Sprintf(`{"reason":"reconcile","items":%d}`, n), string(evs[0].Payload))
	assert.Len(t, e.snapshotIDs(), n)
	assert.Equal(t, n, e.count(`SELECT count(*) FROM activities WHERE project_id=$1 AND kind='unarchived' AND actor_label='Sistem'`, e.p.ID))
}

func TestPatchAutoArchiveDays(t *testing.T) {
	e := newEnv(t, "BIL")
	path := "/api/projects/" + e.p.ID.String()
	stored := func() *int {
		var d *int
		require.NoError(t, e.pool.QueryRow(context.Background(),
			`SELECT auto_archive_days FROM projects WHERE id=$1`, e.p.ID).Scan(&d))
		return d
	}
	assert.Nil(t, stored(), "off by default")

	rec := e.do("PATCH", path, `{"auto_archive_days":30}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, days(30), stored())

	// Absent keeps it.
	rec = e.do("PATCH", path, `{"name":"Proyek baru"}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, days(30), stored())

	for _, bad := range []string{"10", "0", "-7", "365", "100000"} {
		rec = e.do("PATCH", path, `{"auto_archive_days":`+bad+`}`, e.c)
		require.Equal(t, 422, rec.Code, bad+": "+rec.Body.String())
		assert.Equal(t, apiErr{"invalid_auto_archive_days", "Pilihan arsip otomatis tidak valid."}, errOf(t, rec))
	}
	for _, bad := range []string{`"30"`, "7.5", "true"} {
		rec = e.do("PATCH", path, `{"auto_archive_days":`+bad+`}`, e.c)
		require.Equal(t, 400, rec.Code, bad+": "+rec.Body.String())
		assert.Equal(t, "invalid_json", errOf(t, rec).Code)
	}
	assert.Equal(t, days(30), stored(), "a refused PATCH changes nothing")
	for _, ok := range []int{7, 14, 60, 90} {
		rec = e.do("PATCH", path, fmt.Sprintf(`{"auto_archive_days":%d}`, ok), e.c)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		assert.Equal(t, days(ok), stored())
	}

	rec = e.do("PATCH", path, `{"auto_archive_days":null}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Nil(t, stored(), "null turns it off")

	e.user("m@x.test", "Member", "member")
	mc := e.login("m@x.test")
	rec = e.do("PATCH", path, `{"auto_archive_days":30}`, mc)
	assert.Equal(t, 403, rec.Code, rec.Body.String())
	assert.Nil(t, stored())
}

// createDone creates n items, puts them all in Done and dates their last
// status change at.
func (e *env) createDone(n int, at time.Time) []uuid.UUID {
	e.t.Helper()
	ids := make([]uuid.UUID, 0, n)
	for i := range n {
		ids = append(ids, e.create(fmt.Sprintf("Task %d", i)).ID)
	}
	e.exec(`UPDATE work_items SET status_id=$2 WHERE project_id=$1`, e.p.ID, e.status("done"))
	e.exec(`UPDATE item_status_history SET at=$2 WHERE project_id=$1`, e.p.ID, at)
	return ids
}

// Within its time budget one call drains more than one batch per project,
// each batch in its own transaction (and under the bulk rule on its own).
func TestAutoArchiveDrainsSeveralBatches(t *testing.T) {
	e := newEnv(t, "BIL")
	now := time.Now()
	e.setAutoArchive(e.p.ID, days(7))
	const n = archive.AutoArchiveBatch + 5
	e.createDone(n, now.Add(-8*24*time.Hour))
	start := len(e.events())

	var woken atomic.Int32
	res, err := archive.AutoArchive(context.Background(), e.pool, now, func() { woken.Add(1) })
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{Projects: 1, Archived: n}, res)
	evs := e.events()[start:]
	resync := ofType(evs, events.ProjectResync)
	require.Len(t, resync, 1)
	assert.JSONEq(t, fmt.Sprintf(`{"reason":"auto_archive","items":%d}`, archive.AutoArchiveBatch), string(resync[0].Payload))
	assert.Len(t, ofType(evs, events.ItemDeleted), 5)
	assert.Equal(t, int32(2), woken.Load(), "one wake per committed batch")
	assert.Empty(t, e.snapshotIDs())
}

// insertHistory adds a status-history row of the item (its current status)
// with the given source at at.
func (e *env) insertHistory(itemID uuid.UUID, source string, at time.Time) {
	e.t.Helper()
	e.exec(`INSERT INTO item_status_history (id, project_id, item_id, from_status_id, to_status_id, to_status_name, to_category, source, at)
		SELECT gen_random_uuid(), w.project_id, w.id, w.status_id, w.status_id, s.name, s.category, $2, $3
		FROM work_items w JOIN statuses s ON s.id = w.status_id WHERE w.id = $1`, itemID, source, at)
}

// Ruling B2 with several history rows: the latest status change counts; a
// status delete (source 'reassign', done→done) does not restart the clock.
func TestAutoArchiveClockUsesLatestChangeNotReassign(t *testing.T) {
	e := newEnv(t, "BIL")
	now := time.Now()
	e.setAutoArchive(e.p.ID, days(7))
	recent := e.done("Pindah 3 hari lalu")
	e.statusAt(recent.ID, now.Add(-20*24*time.Hour))
	e.insertHistory(recent.ID, "move", now.Add(-10*24*time.Hour))
	e.insertHistory(recent.ID, "move", now.Add(-3*24*time.Hour))
	older := e.done("Pindah 10 hari lalu")
	e.statusAt(older.ID, now.Add(-20*24*time.Hour))
	e.insertHistory(older.ID, "move", now.Add(-10*24*time.Hour))
	reassigned := e.done("Statusnya dihapus kemarin")
	e.statusAt(reassigned.ID, now.Add(-10*24*time.Hour))
	e.insertHistory(reassigned.ID, "reassign", now.Add(-24*time.Hour))

	res, err := archive.AutoArchive(context.Background(), e.pool, now, nil)
	require.NoError(t, err)
	assert.Equal(t, 2, res.Archived)
	assert.Nil(t, e.archivedAt(recent.ID), "its latest change is 3 days old")
	assert.NotNil(t, e.archivedAt(older.ID))
	assert.NotNil(t, e.archivedAt(reassigned.ID), "a status delete is not a change of the item")
}

// Reconcile covers archived projects too (the archive is not the project's
// state but the item's).
func TestReconcileInArchivedProject(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.done("Di proyek arsip")
	e.mustAction(d.ID, "archive")
	e.exec(`UPDATE work_items SET status_id=$2 WHERE id=$1`, d.ID, e.status("review"))
	e.exec(`UPDATE projects SET archived_at=now() WHERE id=$1`, e.p.ID)

	var woken atomic.Int32
	restored, err := archive.Reconcile(context.Background(), e.pool, func() { woken.Add(1) })
	require.NoError(t, err)
	assert.Equal(t, 1, restored)
	assert.Nil(t, e.archivedAt(d.ID))
	assert.Equal(t, int32(1), woken.Load())
	ie := itemEvents(e.events(), d.ID)
	assert.Equal(t, events.ItemCreated, ie[len(ie)-1].Type)
}
