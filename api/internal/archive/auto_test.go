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
	e.T.Helper()
	e.Exec(`UPDATE projects SET auto_archive_days=$2 WHERE id=$1`, projectID, days)
}

func days(n int) *int { return &n }

// statusAt moves every status-history row of the item to at, so its last
// status change happened then.
func (e *env) statusAt(itemID uuid.UUID, at time.Time) {
	e.T.Helper()
	e.Exec(`UPDATE item_status_history SET at=$2 WHERE item_id=$1`, itemID, at)
}

func (e *env) archivedAt(id uuid.UUID) *time.Time {
	e.T.Helper()
	var at *time.Time
	require.NoError(e.T, e.Pool.QueryRow(context.Background(),
		`SELECT archived_at FROM work_items WHERE id=$1`, id).Scan(&at))
	return at
}

func TestAutoArchiveEligibility(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	now := time.Now()
	e.setAutoArchive(e.P.ID, days(7))

	old := e.Done("Selesai 8 hari")
	e.statusAt(old.ID, now.Add(-8*24*time.Hour))
	fresh := e.Done("Selesai 6 hari")
	e.statusAt(fresh.ID, now.Add(-6*24*time.Hour))
	cancelled := e.Create("Dibatalkan 8 hari")
	require.Equal(t, 200, e.Move(cancelled.ID, e.Status("cancelled"), nil).Code)
	cancelled = e.Load(cancelled.ID)
	e.statusAt(cancelled.ID, now.Add(-8*24*time.Hour))
	todo := e.Create("Masih To Do")
	e.statusAt(todo.ID, now.Add(-30*24*time.Hour))
	declined := e.Create("Permintaan ditolak")
	require.Equal(t, 200, e.Move(declined.ID, e.Status("cancelled"), nil).Code)
	e.Exec(`UPDATE work_items SET intake_state='declined', intake_declined_at=now() WHERE id=$1`, declined.ID)
	e.statusAt(declined.ID, now.Add(-30*24*time.Hour))
	parent := e.Done("Induk dengan anak terbuka")
	kid := e.sub(parent.ID, "Anak terbuka")
	e.statusAt(parent.ID, now.Add(-8*24*time.Hour))
	e.statusAt(kid.ID, now.Add(-30*24*time.Hour))

	// A project with auto-archive off is untouched, and so is an archived one.
	off := e.Project(e.C, "OFF", false)
	offItem := e.CreateIn(off, `{"title":"Lama"}`)
	e.Exec(`UPDATE work_items SET status_id=$2 WHERE id=$1`, offItem.ID, e.StatusIn(off.ID, "done"))
	e.statusAt(offItem.ID, now.Add(-90*24*time.Hour))
	gone := e.Project(e.C, "ARS", false)
	e.setAutoArchive(gone.ID, days(7))
	goneItem := e.CreateIn(gone, `{"title":"Lama"}`)
	e.Exec(`UPDATE work_items SET status_id=$2 WHERE id=$1`, goneItem.ID, e.StatusIn(gone.ID, "done"))
	e.statusAt(goneItem.ID, now.Add(-90*24*time.Hour))
	e.Exec(`UPDATE projects SET archived_at=now() WHERE id=$1`, gone.ID)

	n, nOff, nGone := len(e.Events()), len(e.EventsOf(off.ID)), len(e.EventsOf(gone.ID))
	var woken atomic.Int32
	wake := func() { woken.Add(1) }
	res, err := archive.AutoArchive(ctx, e.Pool, now, wake)
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{Projects: 1, Archived: 2, Skipped: 1}, res)
	assert.Equal(t, int32(1), woken.Load(), "the dispatcher is woken after the commit")

	evs := e.Events()[n:]
	for _, d := range []items.DTO{old, cancelled} {
		assert.NotNil(t, e.archivedAt(d.ID), d.Title)
		de := itemEvents(evs, d.ID)
		require.Len(t, de, 1, d.Title)
		assert.Equal(t, events.ItemDeleted, de[0].Type)
		assert.JSONEq(t, fmt.Sprintf(`{"id":%q,"reason":"archived"}`, d.ID), string(de[0].Payload))
		assert.Equal(t, d.Version+1, de[0].Version)
		assert.Nil(t, de[0].ActorUserID, "the system archived it")
		assert.Empty(t, de[0].ClientMutationID)
		last := lastActivity(e.Activities(d.ID))
		assert.Equal(t, "archived", last.Kind)
		assert.Nil(t, last.ActorUserID)
		require.NotNil(t, last.ActorLabel)
		assert.Equal(t, "Sistem", *last.ActorLabel)
	}
	for _, id := range []uuid.UUID{fresh.ID, todo.ID, declined.ID, parent.ID, kid.ID, offItem.ID, goneItem.ID} {
		assert.Nil(t, e.archivedAt(id))
		assert.Empty(t, itemEvents(evs, id))
	}
	assert.Len(t, e.EventsOf(off.ID), nOff, "no event in the project with auto-archive off")
	assert.Len(t, e.EventsOf(gone.ID), nGone, "no event in the archived project")
	assert.Empty(t, ofType(evs, events.ProjectResync))

	// Nothing more to do: the parent is still skipped.
	res, err = archive.AutoArchive(ctx, e.Pool, now, wake)
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{Projects: 1, Archived: 0, Skipped: 1}, res)
	assert.Equal(t, int32(1), woken.Load(), "nothing emitted, nothing to wake")

	// Turning the setting off stops it.
	e.setAutoArchive(e.P.ID, nil)
	e.statusAt(fresh.ID, now.Add(-8*24*time.Hour))
	res, err = archive.AutoArchive(ctx, e.Pool, now, nil)
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{}, res)
	assert.Nil(t, e.archivedAt(fresh.ID))
}

// Ruling B2: a restored item counts from the moment it was restored.
func TestAutoArchiveRespectsUnarchivedAt(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	now := time.Now()
	e.setAutoArchive(e.P.ID, days(7))
	d := e.Done("Dipulihkan")
	e.statusAt(d.ID, now.Add(-30*24*time.Hour))
	e.MustAction(d.ID, "archive")
	e.MustAction(d.ID, "unarchive")
	restored := now.Add(-2 * 24 * time.Hour).Truncate(time.Microsecond)
	e.Exec(`UPDATE work_items SET unarchived_at=$2 WHERE id=$1`, d.ID, restored)

	res, err := archive.AutoArchive(ctx, e.Pool, now, nil)
	require.NoError(t, err)
	assert.Equal(t, 0, res.Archived)
	assert.Nil(t, e.archivedAt(d.ID))

	// Exactly N days after the restore is not older than N days yet.
	res, err = archive.AutoArchive(ctx, e.Pool, restored.Add(7*24*time.Hour), nil)
	require.NoError(t, err)
	assert.Equal(t, 0, res.Archived)
	assert.Nil(t, e.archivedAt(d.ID))

	res, err = archive.AutoArchive(ctx, e.Pool, restored.Add(7*24*time.Hour+time.Second), nil)
	require.NoError(t, err)
	assert.Equal(t, 1, res.Archived)
	assert.NotNil(t, e.archivedAt(d.ID))
}

func TestAutoArchiveBatch200(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	now := time.Now()
	e.setAutoArchive(e.P.ID, days(14))
	const n = archive.AutoArchiveBatch + 5
	ids := make([]uuid.UUID, 0, n)
	for i := range n {
		ids = append(ids, e.Create(fmt.Sprintf("Task %d", i)).ID)
	}
	e.Exec(`UPDATE work_items SET status_id=$2 WHERE project_id=$1`, e.P.ID, e.Status("done"))
	e.Exec(`UPDATE item_status_history SET at=$2 WHERE project_id=$1`, e.P.ID, now.Add(-15*24*time.Hour))
	versions := map[uuid.UUID]int64{}
	for _, id := range ids {
		versions[id] = e.Load(id).Version
	}
	start := len(e.Events())

	// Out of time budget: one transaction (one batch) per project only.
	restore := archive.SetAutoArchiveBudget(0)
	res, err := archive.AutoArchive(ctx, e.Pool, now, nil)
	restore()
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{Projects: 1, Archived: archive.AutoArchiveBatch}, res)
	evs := e.Events()[start:]
	require.Len(t, evs, 1, "one project.resync, no item or activity events")
	assert.Equal(t, events.ProjectResync, evs[0].Type)
	assert.JSONEq(t, fmt.Sprintf(`{"reason":"auto_archive","items":%d}`, archive.AutoArchiveBatch), string(evs[0].Payload))
	assert.Nil(t, evs[0].ActorUserID)
	assert.Equal(t, archive.AutoArchiveBatch,
		e.Count(`SELECT count(*) FROM activities WHERE project_id=$1 AND kind='archived' AND actor_user_id IS NULL AND actor_label='Sistem'`, e.P.ID))
	archived := 0
	for _, id := range ids {
		if at := e.archivedAt(id); at != nil {
			archived++
			assert.Equal(t, versions[id]+1, e.Load(id).Version, "every archived item's version is bumped")
		} else {
			assert.Equal(t, versions[id], e.Load(id).Version)
		}
	}
	assert.Equal(t, archive.AutoArchiveBatch, archived)

	// The next round takes the rest, with an event per item (5 <= 100).
	start = len(e.Events())
	res, err = archive.AutoArchive(ctx, e.Pool, now, nil)
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{Projects: 1, Archived: 5}, res)
	evs = e.Events()[start:]
	assert.Len(t, ofType(evs, events.ItemDeleted), 5)
	assert.Empty(t, ofType(evs, events.ProjectResync))
	assert.Empty(t, e.SnapshotIDs())
}

// Two api instances (a deploy overlap) running the round at once archive
// each item once: the project lock serialises them and the second one
// selects its candidates after the first committed.
func TestAutoArchiveConcurrentRunnersSingleEffect(t *testing.T) {
	e := newEnv(t, "BIL")
	now := time.Now()
	e.setAutoArchive(e.P.ID, days(7))
	var ids []uuid.UUID
	for i := range 5 {
		ids = append(ids, e.Done(fmt.Sprintf("Task %d", i)).ID)
	}
	e.Exec(`UPDATE item_status_history SET at=$2 WHERE project_id=$1`, e.P.ID, now.Add(-8*24*time.Hour))
	start := len(e.Events())

	var wg sync.WaitGroup
	results := make([]archive.AutoResult, 2)
	errs := make([]error, 2)
	for i := range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], errs[i] = archive.AutoArchive(context.Background(), e.Pool, now, nil)
		}()
	}
	wg.Wait()
	require.NoError(t, errs[0])
	require.NoError(t, errs[1])
	assert.Equal(t, 5, results[0].Archived+results[1].Archived)
	assert.Len(t, ofType(e.Events()[start:], events.ItemDeleted), 5)
	for _, id := range ids {
		assert.Equal(t, 1, e.Count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='archived'`, id))
	}
}

// Spec §5.0.6: an archived item that the Fase 1.1 api (rolled back, it shows
// archived items on the board) moved out of Selesai/Dibatalkan is restored
// to the board by the system when Fase 2 runs again.
func TestReconcileRestoresOpenArchived(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	moved := e.Done("Dipindah api 1.1")
	e.MustAction(moved.ID, "archive")
	stays := e.Done("Tetap arsip")
	e.MustAction(stays.ID, "archive")
	deleted := e.Done("Dihapus api 1.1")
	e.MustAction(deleted.ID, "archive")
	// As the 1.1 api would: a plain status change and a soft delete.
	e.Exec(`UPDATE work_items SET status_id=$2, version=version+1 WHERE id=$1`, moved.ID, e.Status("started"))
	e.Exec(`UPDATE work_items SET status_id=$2, deleted_at=now() WHERE id=$1`, deleted.ID, e.Status("started"))
	before := e.Load(moved.ID)
	n := len(e.Events())

	restored, err := archive.Reconcile(ctx, e.Pool, nil)
	require.NoError(t, err)
	assert.Equal(t, 1, restored)

	var archivedAt, unarchivedAt *time.Time
	require.NoError(t, e.Pool.QueryRow(ctx, `SELECT archived_at, unarchived_at FROM work_items WHERE id=$1`, moved.ID).
		Scan(&archivedAt, &unarchivedAt))
	assert.Nil(t, archivedAt)
	assert.NotNil(t, unarchivedAt, "the auto-archive clock restarts")
	evs := e.Events()[n:]
	ie := itemEvents(evs, moved.ID)
	require.Len(t, ie, 1)
	assert.Equal(t, events.ItemCreated, ie[0].Type)
	assert.Equal(t, before.Version+1, ie[0].Version)
	assert.Nil(t, ie[0].ActorUserID)
	last := lastActivity(e.Activities(moved.ID))
	assert.Equal(t, "unarchived", last.Kind)
	assert.Nil(t, last.ActorUserID)
	require.NotNil(t, last.ActorLabel)
	assert.Equal(t, "Sistem", *last.ActorLabel)
	assert.Contains(t, e.SnapshotIDs(), moved.ID)

	assert.NotNil(t, e.archivedAt(stays.ID), "a closed archived item stays archived")
	assert.Empty(t, itemEvents(evs, stays.ID))
	assert.NotNil(t, e.archivedAt(deleted.ID), "a deleted item is left alone")
	assert.Empty(t, itemEvents(evs, deleted.ID))

	restored, err = archive.Reconcile(ctx, e.Pool, nil)
	require.NoError(t, err)
	assert.Equal(t, 0, restored, "idempotent")
}

func TestReconcileBulkThreshold(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	const n = items.BulkThreshold + 1
	for i := range n {
		e.Create(fmt.Sprintf("Task %d", i))
	}
	e.Exec(`UPDATE work_items SET status_id=$2 WHERE project_id=$1`, e.P.ID, e.Status("done"))
	code, body := e.archiveClosed(e.Status("done"))
	require.Equal(t, 200, code, string(body))
	e.Exec(`UPDATE work_items SET status_id=$2 WHERE project_id=$1`, e.P.ID, e.Status("unstarted"))
	start := len(e.Events())

	restored, err := archive.Reconcile(ctx, e.Pool, nil)
	require.NoError(t, err)
	assert.Equal(t, n, restored)
	evs := e.Events()[start:]
	require.Len(t, evs, 1, "one project.resync, no item or activity events")
	assert.Equal(t, events.ProjectResync, evs[0].Type)
	assert.JSONEq(t, fmt.Sprintf(`{"reason":"reconcile","items":%d}`, n), string(evs[0].Payload))
	assert.Len(t, e.SnapshotIDs(), n)
	assert.Equal(t, n, e.Count(`SELECT count(*) FROM activities WHERE project_id=$1 AND kind='unarchived' AND actor_label='Sistem'`, e.P.ID))
}

func TestPatchAutoArchiveDays(t *testing.T) {
	e := newEnv(t, "BIL")
	path := "/api/projects/" + e.P.ID.String()
	stored := func() *int {
		var d *int
		require.NoError(t, e.Pool.QueryRow(context.Background(),
			`SELECT auto_archive_days FROM projects WHERE id=$1`, e.P.ID).Scan(&d))
		return d
	}
	assert.Nil(t, stored(), "off by default")

	rec := e.Do("PATCH", path, `{"auto_archive_days":30}`, e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, days(30), stored())

	// Absent keeps it.
	rec = e.Do("PATCH", path, `{"name":"Proyek baru"}`, e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, days(30), stored())

	for _, bad := range []string{"10", "0", "-7", "365", "100000"} {
		rec = e.Do("PATCH", path, `{"auto_archive_days":`+bad+`}`, e.C)
		require.Equal(t, 422, rec.Code, bad+": "+rec.Body.String())
		assert.Equal(t, apiErr{"invalid_auto_archive_days", "Pilihan arsip otomatis tidak valid."}, errOf(t, rec))
	}
	for _, bad := range []string{`"30"`, "7.5", "true"} {
		rec = e.Do("PATCH", path, `{"auto_archive_days":`+bad+`}`, e.C)
		require.Equal(t, 400, rec.Code, bad+": "+rec.Body.String())
		assert.Equal(t, "invalid_json", errOf(t, rec).Code)
	}
	assert.Equal(t, days(30), stored(), "a refused PATCH changes nothing")
	for _, ok := range []int{7, 14, 60, 90} {
		rec = e.Do("PATCH", path, fmt.Sprintf(`{"auto_archive_days":%d}`, ok), e.C)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		assert.Equal(t, days(ok), stored())
	}

	rec = e.Do("PATCH", path, `{"auto_archive_days":null}`, e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Nil(t, stored(), "null turns it off")

	e.User("m@x.test", "Member", "member")
	mc := e.Login("m@x.test")
	rec = e.Do("PATCH", path, `{"auto_archive_days":30}`, mc)
	assert.Equal(t, 403, rec.Code, rec.Body.String())
	assert.Nil(t, stored())
}

// createDone creates n items, puts them all in Done and dates their last
// status change at.
func (e *env) createDone(n int, at time.Time) []uuid.UUID {
	e.T.Helper()
	ids := make([]uuid.UUID, 0, n)
	for i := range n {
		ids = append(ids, e.Create(fmt.Sprintf("Task %d", i)).ID)
	}
	e.Exec(`UPDATE work_items SET status_id=$2 WHERE project_id=$1`, e.P.ID, e.Status("done"))
	e.Exec(`UPDATE item_status_history SET at=$2 WHERE project_id=$1`, e.P.ID, at)
	return ids
}

// Within its time budget one call drains more than one batch per project,
// each batch in its own transaction (and under the bulk rule on its own).
func TestAutoArchiveDrainsSeveralBatches(t *testing.T) {
	e := newEnv(t, "BIL")
	now := time.Now()
	e.setAutoArchive(e.P.ID, days(7))
	const n = archive.AutoArchiveBatch + 5
	e.createDone(n, now.Add(-8*24*time.Hour))
	start := len(e.Events())

	var woken atomic.Int32
	res, err := archive.AutoArchive(context.Background(), e.Pool, now, func() { woken.Add(1) })
	require.NoError(t, err)
	assert.Equal(t, archive.AutoResult{Projects: 1, Archived: n}, res)
	evs := e.Events()[start:]
	resync := ofType(evs, events.ProjectResync)
	require.Len(t, resync, 1)
	assert.JSONEq(t, fmt.Sprintf(`{"reason":"auto_archive","items":%d}`, archive.AutoArchiveBatch), string(resync[0].Payload))
	assert.Len(t, ofType(evs, events.ItemDeleted), 5)
	assert.Equal(t, int32(2), woken.Load(), "one wake per committed batch")
	assert.Empty(t, e.SnapshotIDs())
}

// insertHistory adds a status-history row of the item (its current status)
// with the given source at at.
func (e *env) insertHistory(itemID uuid.UUID, source string, at time.Time) {
	e.T.Helper()
	e.Exec(`INSERT INTO item_status_history (id, project_id, item_id, from_status_id, to_status_id, to_status_name, to_category, source, at)
		SELECT gen_random_uuid(), w.project_id, w.id, w.status_id, w.status_id, s.name, s.category, $2, $3
		FROM work_items w JOIN statuses s ON s.id = w.status_id WHERE w.id = $1`, itemID, source, at)
}

// Ruling B2 with several history rows: the latest status change counts; a
// status delete (source 'reassign', done→done) does not restart the clock.
func TestAutoArchiveClockUsesLatestChangeNotReassign(t *testing.T) {
	e := newEnv(t, "BIL")
	now := time.Now()
	e.setAutoArchive(e.P.ID, days(7))
	recent := e.Done("Pindah 3 hari lalu")
	e.statusAt(recent.ID, now.Add(-20*24*time.Hour))
	e.insertHistory(recent.ID, "move", now.Add(-10*24*time.Hour))
	e.insertHistory(recent.ID, "move", now.Add(-3*24*time.Hour))
	older := e.Done("Pindah 10 hari lalu")
	e.statusAt(older.ID, now.Add(-20*24*time.Hour))
	e.insertHistory(older.ID, "move", now.Add(-10*24*time.Hour))
	reassigned := e.Done("Statusnya dihapus kemarin")
	e.statusAt(reassigned.ID, now.Add(-10*24*time.Hour))
	e.insertHistory(reassigned.ID, "reassign", now.Add(-24*time.Hour))

	res, err := archive.AutoArchive(context.Background(), e.Pool, now, nil)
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
	d := e.Done("Di proyek arsip")
	e.MustAction(d.ID, "archive")
	e.Exec(`UPDATE work_items SET status_id=$2 WHERE id=$1`, d.ID, e.Status("review"))
	e.Exec(`UPDATE projects SET archived_at=now() WHERE id=$1`, e.P.ID)

	var woken atomic.Int32
	restored, err := archive.Reconcile(context.Background(), e.Pool, func() { woken.Add(1) })
	require.NoError(t, err)
	assert.Equal(t, 1, restored)
	assert.Nil(t, e.archivedAt(d.ID))
	assert.Equal(t, int32(1), woken.Load())
	ie := itemEvents(e.Events(), d.ID)
	assert.Equal(t, events.ItemCreated, ie[len(ie)-1].Type)
}
