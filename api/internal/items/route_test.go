package items_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/items"
)

func place(p items.Place) *items.Place { return &p }

func TestRouteEventTable(t *testing.T) {
	cases := []struct {
		before      *items.Place
		after       items.Place
		typ, reason string
		wantErr     bool
	}{
		{nil, items.PlaceBoard, events.ItemCreated, "", false},
		{nil, items.PlaceIntake, events.IntakeCreated, "", false},
		{place(items.PlaceBoard), items.PlaceBoard, events.ItemUpdated, "", false},
		{place(items.PlaceArchived), items.PlaceBoard, events.ItemCreated, "", false},
		{place(items.PlaceIntake), items.PlaceBoard, events.ItemCreated, "", false},
		{place(items.PlaceBoard), items.PlaceArchived, events.ItemDeleted, events.ReasonArchived, false},
		{place(items.PlaceIntake), items.PlaceIntake, events.IntakeUpdated, "", false},
		{place(items.PlaceArchived), items.PlaceArchived, "", "", false},
		{place(items.PlaceBoard), items.PlaceDeleted, events.ItemDeleted, events.ReasonDeleted, false},
		{place(items.PlaceArchived), items.PlaceDeleted, events.ItemDeleted, events.ReasonDeleted, false},
		{place(items.PlaceIntake), items.PlaceDeleted, events.IntakeDeleted, "", false},
		{place(items.PlaceBoard), items.PlaceIntake, "", "", true},
		{place(items.PlaceIntake), items.PlaceArchived, "", "", true},
		{place(items.PlaceDeleted), items.PlaceBoard, "", "", true},
		// the rest of the spec's "never": anything out of deleted, a create
		// that is already archived or deleted, archive → intake.
		{place(items.PlaceDeleted), items.PlaceDeleted, "", "", true},
		{place(items.PlaceDeleted), items.PlaceIntake, "", "", true},
		{place(items.PlaceDeleted), items.PlaceArchived, "", "", true},
		{nil, items.PlaceArchived, "", "", true},
		{nil, items.PlaceDeleted, "", "", true},
		{place(items.PlaceArchived), items.PlaceIntake, "", "", true},
		{place(items.Place("nowhere")), items.PlaceBoard, "", "", true},
		{place(items.PlaceBoard), items.Place("nowhere"), "", "", true},
	}
	for _, c := range cases {
		name := "nil"
		if c.before != nil {
			name = string(*c.before)
		}
		name += "→" + string(c.after)
		typ, reason, err := items.RouteEvent(c.before, c.after)
		if c.wantErr {
			assert.Error(t, err, name)
			assert.Empty(t, typ, name)
			continue
		}
		require.NoError(t, err, name)
		assert.Equal(t, c.typ, typ, name)
		assert.Equal(t, c.reason, reason, name)
	}
}

func TestPlaceOfAndRemoved(t *testing.T) {
	d := items.DTO{ID: uuid.New(), Title: "x", Version: 3}
	assert.Equal(t, items.PlaceBoard, items.PlaceOf(d))
	r := items.Removed(d)
	assert.Equal(t, items.PlaceDeleted, items.PlaceOf(r))
	assert.Equal(t, items.PlaceBoard, items.PlaceOf(d), "Removed returns a copy")
	assert.Equal(t, d.ID, r.ID)
	assert.Equal(t, d.Title, r.Title)
	// the mark never reaches the wire
	a, err := json.Marshal(d)
	require.NoError(t, err)
	b, err := json.Marshal(r)
	require.NoError(t, err)
	assert.JSONEq(t, string(a), string(b))

	// archived_at set → archived; deleted wins over archived (a deleted
	// archived item is item.deleted reason "deleted").
	at := time.Now()
	arch := d
	arch.ArchivedAt = &at
	assert.Equal(t, items.PlaceArchived, items.PlaceOf(arch))
	assert.Equal(t, items.PlaceDeleted, items.PlaceOf(items.Removed(arch)))
	// archived_at is omitted when null (board items keep their key set).
	assert.NotContains(t, string(a), "archived_at")
	c, err := json.Marshal(arch)
	require.NoError(t, err)
	assert.Contains(t, string(c), `"archived_at":`)
}

func strp(s string) *string { return &s }

// Pending, snoozed and declined requests are in intake; an accepted one is
// back on the board; deleted still wins (an intake delete is intake.deleted
// through RouteEvent's intake row).
func TestPlaceOfIntake(t *testing.T) {
	d := items.DTO{ID: uuid.New(), Title: "x", Version: 1}
	for state, want := range map[string]items.Place{
		"pending": items.PlaceIntake, "snoozed": items.PlaceIntake, "declined": items.PlaceIntake,
		"accepted": items.PlaceBoard,
	} {
		in := d
		in.IntakeState = strp(state)
		assert.Equal(t, want, items.PlaceOf(in), state)
		assert.Equal(t, items.PlaceDeleted, items.PlaceOf(items.Removed(in)), state)
		b, err := json.Marshal(in)
		require.NoError(t, err)
		assert.Contains(t, string(b), `"intake_state":"`+state+`"`)
	}
	// Both intake keys are omitted when null (board items keep their key set).
	b, err := json.Marshal(d)
	require.NoError(t, err)
	assert.NotContains(t, string(b), "intake_state")
	assert.NotContains(t, string(b), "intake_snoozed_until")
}

// The gate helpers read every form of an item the same way.
func TestGateHelpers(t *testing.T) {
	at := time.Now()
	type form struct {
		name     string
		archived bool
		intake   *string
	}
	for _, f := range []form{
		{"plain", false, nil}, {"archived", true, nil}, {"pending", false, strp("pending")},
		{"snoozed", false, strp("snoozed")}, {"declined", false, strp("declined")}, {"accepted", false, strp("accepted")},
	} {
		d := items.DTO{ID: uuid.New(), IntakeState: f.intake}
		r := items.Row{ID: d.ID, IntakeState: f.intake}
		if f.archived {
			d.ArchivedAt = &at
			r.ArchivedAt = pgtype.Timestamptz{Time: at, Valid: true}
		}
		inIntake := f.intake != nil && *f.intake != "accepted"
		for _, g := range []items.Gated{d, r} {
			ea, ei := items.GateArchived(g), items.GateIntake(g)
			assert.Equal(t, f.archived, ea != nil, f.name)
			assert.Equal(t, inIntake, ei != nil, f.name)
			if ea != nil {
				assert.Equal(t, "item_archived", ea.Code)
				assert.Equal(t, 409, ea.Status)
			}
			if ei != nil {
				assert.Equal(t, *items.ErrItemInIntake(), *ei)
				assert.Equal(t, 409, ei.Status)
				assert.Equal(t, "item_in_intake", ei.Code)
				assert.Equal(t, "Terima task ini dulu dari Intake.", ei.Message)
			}
		}
	}
}

// withItem creates a project with one item and passes it to fn, which runs in a tx that
// starts with the project lock, like every mutation.
func (e *env) withItem(fn func(ctx context.Context, tx pgx.Tx, p project, d items.DTO, actor uuid.UUID)) {
	e.t.Helper()
	uid := e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	d := e.mustCreate(c, p, `{"title":"x"}`)
	require.NoError(e.t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT 1 FROM projects WHERE id=$1 FOR NO KEY UPDATE`, p.ID); err != nil {
			return err
		}
		fn(ctx, tx, p, d, uid)
		return nil
	}))
}

func lastEvents(t *testing.T, ctx context.Context, tx pgx.Tx, projectID uuid.UUID, n int) []events.Event {
	t.Helper()
	rows, err := tx.Query(ctx, `SELECT type, coalesce(entity_id,'00000000-0000-0000-0000-000000000000'), coalesce(version,0), coalesce(client_mutation_id,''), payload
		FROM project_events WHERE project_id=$1 ORDER BY seq DESC LIMIT $2`, projectID, n)
	require.NoError(t, err)
	defer rows.Close()
	var out []events.Event
	for rows.Next() {
		var ev events.Event
		var payload []byte
		require.NoError(t, rows.Scan(&ev.Type, &ev.EntityID, &ev.Version, &ev.ClientMutationID, &payload))
		ev.Payload = payload
		out = append([]events.Event{ev}, out...)
	}
	require.NoError(t, rows.Err())
	return out
}

func countEvents(t *testing.T, ctx context.Context, tx pgx.Tx, projectID uuid.UUID) int {
	t.Helper()
	var n int
	require.NoError(t, tx.QueryRow(ctx, `SELECT count(*) FROM project_events WHERE project_id=$1`, projectID).Scan(&n))
	return n
}

func TestEmitItemChangePayloads(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.withItem(func(ctx context.Context, tx pgx.Tx, p project, d items.DTO, actor uuid.UUID) {
		// created: the DTO, envelope version = after.Version
		require.NoError(t, items.EmitItemChange(ctx, tx, nil, d, &actor, "cm-c"))
		ev := lastEvents(t, ctx, tx, p.ID, 1)[0]
		assert.Equal(t, events.ItemCreated, ev.Type)
		assert.Equal(t, d.ID, ev.EntityID)
		assert.Equal(t, d.Version, ev.Version)
		assert.Equal(t, "cm-c", ev.ClientMutationID)
		want, _ := json.Marshal(d)
		assert.JSONEq(t, string(want), string(ev.Payload))

		// updated
		next := d
		next.Title, next.Version = "y", d.Version+1
		require.NoError(t, items.EmitItemChange(ctx, tx, &d, next, &actor, "cm-u"))
		ev = lastEvents(t, ctx, tx, p.ID, 1)[0]
		assert.Equal(t, events.ItemUpdated, ev.Type)
		assert.Equal(t, next.Version, ev.Version)
		want, _ = json.Marshal(next)
		assert.JSONEq(t, string(want), string(ev.Payload))

		// deleted: {"id","reason":"deleted"}, version of the deleted row
		gone := items.Removed(next)
		gone.Version = next.Version + 1
		require.NoError(t, items.EmitItemChange(ctx, tx, &next, gone, &actor, "cm-d"))
		ev = lastEvents(t, ctx, tx, p.ID, 1)[0]
		assert.Equal(t, events.ItemDeleted, ev.Type)
		assert.Equal(t, gone.Version, ev.Version)
		assert.Equal(t, "cm-d", ev.ClientMutationID)
		assert.JSONEq(t, `{"id":"`+d.ID.String()+`","reason":"deleted"}`, string(ev.Payload))

		// archived (T4 places items there; the routing is already here)
		require.NoError(t, items.EmitPlacedForTest(ctx, tx, place(items.PlaceBoard), items.PlaceArchived, next, &actor, ""))
		ev = lastEvents(t, ctx, tx, p.ID, 1)[0]
		assert.Equal(t, events.ItemDeleted, ev.Type)
		assert.JSONEq(t, `{"id":"`+d.ID.String()+`","reason":"archived"}`, string(ev.Payload))

		// intake.deleted: {"id"} only
		require.NoError(t, items.EmitPlacedForTest(ctx, tx, place(items.PlaceIntake), items.PlaceDeleted, gone, &actor, ""))
		ev = lastEvents(t, ctx, tx, p.ID, 1)[0]
		assert.Equal(t, events.IntakeDeleted, ev.Type)
		assert.Equal(t, gone.Version, ev.Version)
		assert.JSONEq(t, `{"id":"`+d.ID.String()+`"}`, string(ev.Payload))

		// intake.created / intake.updated carry the DTO
		require.NoError(t, items.EmitPlacedForTest(ctx, tx, place(items.PlaceIntake), items.PlaceIntake, next, &actor, ""))
		ev = lastEvents(t, ctx, tx, p.ID, 1)[0]
		assert.Equal(t, events.IntakeUpdated, ev.Type)
		want, _ = json.Marshal(next)
		assert.JSONEq(t, string(want), string(ev.Payload))

		// archived → archived and an illegal move write nothing
		n := countEvents(t, ctx, tx, p.ID)
		require.NoError(t, items.EmitPlacedForTest(ctx, tx, place(items.PlaceArchived), items.PlaceArchived, next, &actor, ""))
		require.Error(t, items.EmitItemChange(ctx, tx, &gone, next, &actor, ""), "deleted → board")
		assert.Equal(t, n, countEvents(t, ctx, tx, p.ID))
	})
}

func TestDeleteEmitsReasonDeleted(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)
	it := e.mustCreate(c, p, `{"title":"x"}`)
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+it.ID.String(), "", c, "X-Client-Mutation-Id", "cm-d").Code)
	evs := e.events(p)
	last := evs[len(evs)-1]
	assert.Equal(t, events.ItemDeleted, last.Type)
	assert.Equal(t, it.ID, last.EntityID)
	assert.Equal(t, it.Version+1, last.Version)
	assert.Equal(t, "cm-d", last.ClientMutationID)
	var payload struct {
		ID     uuid.UUID `json:"id"`
		Reason string    `json:"reason"`
	}
	require.NoError(t, json.Unmarshal(last.Payload, &payload))
	assert.Equal(t, it.ID, payload.ID)
	assert.Equal(t, "deleted", payload.Reason)
}

func TestDeleteRunsOnDeleteHooks(t *testing.T) {
	var seen []items.DTO
	var deletedInTx []bool
	fail := false
	hooks := items.Hooks{OnDelete: []func(ctx context.Context, tx pgx.Tx, item items.DTO) error{
		func(ctx context.Context, tx pgx.Tx, item items.DTO) error {
			seen = append(seen, item)
			var gone bool
			if err := tx.QueryRow(ctx, `SELECT deleted_at IS NOT NULL FROM work_items WHERE id=$1`, item.ID).Scan(&gone); err != nil {
				return err
			}
			deletedInTx = append(deletedInTx, gone)
			if fail {
				return errors.New("hook failed")
			}
			return nil
		},
	}}
	e := newEnv(t, hooks)
	e.user("a@x.test", "Admin", "admin")
	c := e.login("a@x.test")
	p := e.project(c, "BIL", false)

	a := e.mustCreate(c, p, `{"title":"satu"}`)
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+a.ID.String(), "", c).Code)
	require.Len(t, seen, 1)
	assert.Equal(t, a.ID, seen[0].ID)
	assert.Equal(t, p.ID, seen[0].ProjectID)
	assert.Equal(t, "satu", seen[0].Title)
	assert.Equal(t, items.PlaceDeleted, items.PlaceOf(seen[0]))
	assert.True(t, deletedInTx[0], "the hook runs after the soft delete")

	fail = true
	b := e.mustCreate(c, p, `{"title":"dua"}`)
	before := len(e.events(p))
	rec := e.do("DELETE", "/api/items/"+b.ID.String(), "", c)
	assert.Equal(t, 500, rec.Code, rec.Body.String())
	assert.Len(t, seen, 2)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM work_items WHERE id=$1 AND deleted_at IS NULL`, b.ID), "the item stays live")
	assert.Len(t, e.events(p), before, "no event")
	assert.Equal(t, 200, e.do("GET", "/api/items/"+b.ID.String(), "", c).Code)
}

func TestBulkEmitterThreshold(t *testing.T) {
	assert.Equal(t, 100, items.BulkThreshold)
	e := newEnv(t, items.Hooks{})
	e.withItem(func(ctx context.Context, tx pgx.Tx, p project, d items.DTO, actor uuid.UUID) {
		run := func(n int) []events.Event {
			start := countEvents(t, ctx, tx, p.ID)
			b := items.NewBulkEmitter(p.ID, n)
			for i := 0; i < n; i++ {
				next := d
				next.ID = uuid.New()
				next.Version = d.Version + 1
				before := next
				before.Version = d.Version
				require.NoError(t, b.Change(ctx, tx, &before, next, &actor, "cm-b"))
			}
			require.NoError(t, b.Finish(ctx, tx, &actor, "cm-b", "test"))
			return lastEvents(t, ctx, tx, p.ID, countEvents(t, ctx, tx, p.ID)-start)
		}

		evs := run(100)
		require.Len(t, evs, 100)
		for _, ev := range evs {
			assert.Equal(t, events.ItemUpdated, ev.Type)
		}

		evs = run(101)
		require.Len(t, evs, 1)
		assert.Equal(t, events.ProjectResync, evs[0].Type)
		assert.Equal(t, "cm-b", evs[0].ClientMutationID)
		assert.JSONEq(t, `{"reason":"test","items":101}`, string(evs[0].Payload))
	})
}

func TestBulkEmitterRejectsIllegalMovesAndOverflow(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.withItem(func(ctx context.Context, tx pgx.Tx, p project, d items.DTO, actor uuid.UUID) {
		gone := items.Removed(d)
		// above the threshold the route is still checked, though nothing is emitted
		big := items.NewBulkEmitter(p.ID, 101)
		assert.Error(t, big.Change(ctx, tx, &gone, d, &actor, ""))
		// more changes than announced would bypass the threshold
		small := items.NewBulkEmitter(p.ID, 1)
		require.NoError(t, small.Change(ctx, tx, &d, d, &actor, ""))
		assert.Error(t, small.Change(ctx, tx, &d, d, &actor, ""))
	})
}

func TestBulkEmitterFinishIsChecked(t *testing.T) {
	e := newEnv(t, items.Hooks{})
	e.withItem(func(ctx context.Context, tx pgx.Tx, p project, d items.DTO, actor uuid.UUID) {
		// Finish with fewer changes than announced is an error (a caller that
		// announced 101 and changed 5 would resync for nothing, one that
		// announced 5 and skipped the rest lost events).
		short := items.NewBulkEmitter(p.ID, 2)
		require.NoError(t, short.Change(ctx, tx, &d, d, &actor, ""))
		assert.Error(t, short.Finish(ctx, tx, &actor, "", "test"))

		// A second Finish, or a Change after Finish, is an error.
		b := items.NewBulkEmitter(p.ID, 1)
		require.NoError(t, b.Change(ctx, tx, &d, d, &actor, ""))
		require.NoError(t, b.Finish(ctx, tx, &actor, "", "test"))
		assert.Error(t, b.Finish(ctx, tx, &actor, "", "test"))
		assert.Error(t, b.Change(ctx, tx, &d, d, &actor, ""))

		// An empty operation finishes cleanly and emits nothing.
		n := countEvents(t, ctx, tx, p.ID)
		require.NoError(t, items.NewBulkEmitter(p.ID, 0).Finish(ctx, tx, &actor, "", "test"))
		assert.Equal(t, n, countEvents(t, ctx, tx, p.ID))
	})
}
