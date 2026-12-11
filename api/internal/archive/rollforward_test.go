package archive_test

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/archive"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/items"
)

// intake creates an intake request in P (pending, in the first backlog status).
func (e *env) intake(title, requesterEmail string) items.DTO {
	e.T.Helper()
	body := map[string]any{"title": title, "intake": true}
	if requesterEmail != "" {
		body["requester_email"] = requesterEmail
	}
	b, _ := json.Marshal(body)
	return e.CreateIn(e.P, string(b))
}

// moveBehindTheAPI changes an item's status as another writer would, with a
// status-history row of the given source ('move' for a Fase 1.1 member move,
// 'reassign' for a Fase 2 status delete).
func (e *env) moveBehindTheAPI(id, to uuid.UUID, source string) {
	e.T.Helper()
	e.Exec(`UPDATE work_items SET status_id=$2, version=version+1 WHERE id=$1`, id, to)
	e.Exec(`INSERT INTO item_status_history (id, project_id, item_id, from_status_id, to_status_id, to_status_name, to_category, actor_user_id, source, at)
		SELECT gen_random_uuid(), w.project_id, w.id, NULL, s.id, s.name, s.category, NULL, $3, now()
		FROM work_items w, statuses s WHERE w.id=$1 AND s.id=$2`, id, to, source)
}

func (e *env) intakeState(id uuid.UUID) *string {
	e.T.Helper()
	var s *string
	require.NoError(e.T, e.Pool.QueryRow(context.Background(), `SELECT intake_state FROM work_items WHERE id=$1`, id).Scan(&s))
	return s
}

// Final review I1, the rollback scenario: the Fase 1.1 board shows intake
// requests, so a member moved some of them (one with a requester email to
// Done, which became Menunggu Konfirmasi with a round; one to In Progress; a
// declined one back to Backlog). When Fase 2 runs again they are accepted as
// "Sistem" where they stand (item.created), so they are on the board instead
// of stuck in the Intake tab. What Fase 2 itself did is left alone: a request
// moved by a status delete (reassign), one still in Backlog, one declined in
// Dibatalkan, a deleted one.
func TestRollForwardAcceptsIntakeMovedDuringRollback(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	awaiting := e.intake("Dikerjakan di 1.1", "sari@kantor.id")
	started := e.intake("Dimulai di 1.1", "")
	declinedMoved := e.intake("Ditolak lalu dipindah", "")
	reassigned := e.intake("Statusnya dihapus", "")
	waiting := e.intake("Masih menunggu", "")
	declined := e.intake("Ditolak", "")
	deleted := e.intake("Dihapus", "")
	for _, id := range []uuid.UUID{declinedMoved.ID, declined.ID} {
		rec := e.Do("POST", "/api/items/"+id.String()+"/intake/decline", `{}`, e.C, "X-Client-Mutation-Id", "cm-dec")
		require.Equal(t, 200, rec.Code, rec.Body.String())
	}
	// As the 1.1 api would: plain moves with history rows, a soft delete.
	e.moveBehindTheAPI(awaiting.ID, e.Status("awaiting_confirmation"), "move")
	e.moveBehindTheAPI(started.ID, e.Status("started"), "move")
	e.moveBehindTheAPI(declinedMoved.ID, e.Status("backlog"), "move")
	e.moveBehindTheAPI(deleted.ID, e.Status("done"), "move")
	e.Exec(`UPDATE work_items SET deleted_at=now() WHERE id=$1`, deleted.ID)
	// As Fase 2's ReassignStatus would (ruling F22b: intake_state untouched).
	e.moveBehindTheAPI(reassigned.ID, e.Status("started"), "reassign")
	before := map[uuid.UUID]int64{}
	for _, id := range []uuid.UUID{awaiting.ID, started.ID, declinedMoved.ID} {
		before[id] = e.Load(id).Version
	}
	n := len(e.Events())

	res, err := archive.RollForward(ctx, e.Pool, nil)
	require.NoError(t, err)
	assert.Equal(t, 3, res.Accepted)
	evs := e.Events()[n:]
	board := e.SnapshotIDs()
	for _, id := range []uuid.UUID{awaiting.ID, started.ID, declinedMoved.ID} {
		require.NotNil(t, e.intakeState(id))
		assert.Equal(t, items.IntakeAccepted, *e.intakeState(id))
		assert.Zero(t, e.Count(`SELECT count(*) FROM work_items WHERE id=$1 AND (intake_declined_at IS NOT NULL OR intake_snoozed_until IS NOT NULL)`, id))
		ie := itemEvents(evs, id)
		require.Len(t, ie, 1, "one event for %s", id)
		assert.Equal(t, events.ItemCreated, ie[0].Type)
		assert.Equal(t, before[id]+1, ie[0].Version)
		assert.Nil(t, ie[0].ActorUserID)
		last := lastActivity(e.Activities(id))
		assert.Equal(t, "intake_accepted", last.Kind)
		assert.Nil(t, last.ActorUserID)
		require.NotNil(t, last.ActorLabel)
		assert.Equal(t, "Sistem", *last.ActorLabel)
		assert.Contains(t, board, id)
	}
	assert.Equal(t, "awaiting_confirmation", e.Category(awaiting.ID), "the status (and its round) stay")

	for _, id := range []uuid.UUID{reassigned.ID, waiting.ID} {
		assert.Equal(t, items.IntakePending, *e.intakeState(id))
		assert.Empty(t, itemEvents(evs, id))
	}
	assert.Equal(t, items.IntakeDeclined, *e.intakeState(declined.ID))
	assert.Equal(t, items.IntakePending, *e.intakeState(deleted.ID), "a deleted request is left alone")
	assert.Empty(t, itemEvents(evs, deleted.ID))

	res, err = archive.RollForward(ctx, e.Pool, nil)
	require.NoError(t, err)
	assert.Equal(t, archive.RollForwardResult{}, res, "idempotent")
}

// The bulk rule: above items.BulkThreshold stranded requests in a project,
// one project.resync instead of an event per item.
func TestReconcileIntakeBulkThreshold(t *testing.T) {
	e := newEnv(t, "BIL")
	const n = items.BulkThreshold + 1
	for i := range n {
		e.intake(fmt.Sprintf("Minta %d", i), "")
	}
	e.Exec(`UPDATE work_items SET status_id=$2 WHERE project_id=$1`, e.P.ID, e.Status("done"))
	start := len(e.Events())
	accepted, err := archive.ReconcileIntake(context.Background(), e.Pool, nil)
	require.NoError(t, err)
	assert.Equal(t, n, accepted)
	evs := e.Events()[start:]
	require.Len(t, evs, 1)
	assert.Equal(t, events.ProjectResync, evs[0].Type)
	assert.JSONEq(t, fmt.Sprintf(`{"reason":"reconcile","items":%d}`, n), string(evs[0].Payload))
	assert.Len(t, e.SnapshotIDs(), n)
}

// Final review M7: module memberships of deleted items are removed, by the
// delete itself and, for items a Fase 1.1 api deleted, by the roll-forward.
func TestModuleMembershipsOfDeletedItems(t *testing.T) {
	e := newEnv(t, "BIL")
	rec := e.Do("POST", "/api/projects/"+e.P.ID.String()+"/modules", `{"name":"Laporan"}`, e.C, "X-Client-Mutation-Id", "cm-mod")
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var m struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &m))
	a, b, c := e.Create("A"), e.Create("B"), e.Create("C")
	for _, id := range []uuid.UUID{a.ID, b.ID, c.ID} {
		e.Exec(`INSERT INTO work_item_modules (item_id, module_id) VALUES ($1, $2)`, id, m.ID)
	}
	rec = e.Do("DELETE", "/api/items/"+a.ID.String(), "", e.C, "X-Client-Mutation-Id", "cm-del")
	require.Equal(t, 204, rec.Code, rec.Body.String())
	assert.Zero(t, e.Count(`SELECT count(*) FROM work_item_modules WHERE item_id=$1`, a.ID), "the delete takes them")

	e.Exec(`UPDATE work_items SET deleted_at=now() WHERE id=$1`, b.ID) // as the 1.1 api would
	res, err := archive.RollForward(context.Background(), e.Pool, nil)
	require.NoError(t, err)
	assert.EqualValues(t, 1, res.Memberships)
	assert.Zero(t, e.Count(`SELECT count(*) FROM work_item_modules WHERE item_id=$1`, b.ID))
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM work_item_modules WHERE item_id=$1`, c.ID), "a live item keeps its module")
}

// Final review round 2: the membership sweep is bounded per statement and
// never waits on a row lock. A membership a module delete holds (here: a
// transaction holding the row) is skipped, not waited on, so the sweep and
// DELETE module cannot deadlock; the rest goes in batches.
func TestModuleMembershipSweepBoundedAndSkipsLocked(t *testing.T) {
	e := newEnv(t, "BIL")
	ctx := context.Background()
	gone := e.Create("Dihapus 1.1")
	e.Exec(`INSERT INTO modules (id, project_id, name, created_by)
		SELECT gen_random_uuid(), $1, 'M' || g, (SELECT created_by FROM projects WHERE id = $1) FROM generate_series(1, 25) g`, e.P.ID)
	e.Exec(`INSERT INTO work_item_modules (item_id, module_id) SELECT $1, id FROM modules WHERE project_id = $2`, gone.ID, e.P.ID)
	e.Exec(`UPDATE work_items SET deleted_at = now() WHERE id = $1`, gone.ID)

	n, err := dbq.New(e.Pool).DeleteDeletedItemsModuleMemberships(ctx, 10)
	require.NoError(t, err)
	assert.EqualValues(t, 10, n, "one statement takes at most its batch")

	holder, err := e.Pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = holder.Rollback(ctx) }()
	var held uuid.UUID
	require.NoError(t, holder.QueryRow(ctx, `SELECT module_id FROM work_item_modules WHERE item_id = $1
		ORDER BY module_id LIMIT 1 FOR UPDATE`, gone.ID).Scan(&held))

	quick, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	res, err := archive.RollForward(quick, e.Pool, nil)
	require.NoError(t, err, "the sweep must not wait on the held row")
	assert.EqualValues(t, 14, res.Memberships)
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM work_item_modules WHERE item_id = $1`, gone.ID))
	require.NoError(t, holder.Rollback(ctx))
	res, err = archive.RollForward(ctx, e.Pool, nil)
	require.NoError(t, err)
	assert.EqualValues(t, 1, res.Memberships)
}
