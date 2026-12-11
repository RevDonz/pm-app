package intake_test

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/events"
	"pmapp/internal/items"
	"pmapp/internal/rank"
)

const (
	msgInIntake    = "Terima task ini dulu dari Intake."
	msgNotInIntake = "Task ini tidak ada di Intake."
	commentBody    = `{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"hai"}]}]}}`
)

// intakeItem creates an intake request through the API.
func (e *env) intakeItem(title string) items.DTO {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"title": title, "intake": true})
	rec := e.do("POST", "/api/projects/"+e.p.ID.String()+"/items", string(b), e.c, "X-Client-Mutation-Id", "cm-intake-"+title)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	return d
}

func (e *env) accept(id uuid.UUID, body map[string]any, cmid string) *httptest.ResponseRecorder {
	b, _ := json.Marshal(body)
	return e.do("POST", "/api/items/"+id.String()+"/intake/accept", string(b), e.c, "X-Client-Mutation-Id", cmid)
}

// snapshot returns the ids of the snapshot's items and intake arrays.
func (e *env) snapshot() (board, intake []uuid.UUID, intakeRaw []json.RawMessage) {
	e.t.Helper()
	rec := e.do("GET", "/api/projects/"+e.p.ID.String()+"/snapshot", "", e.c)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var sn struct {
		Items  []struct{ ID uuid.UUID } `json:"items"`
		Intake []json.RawMessage        `json:"intake"`
	}
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &sn))
	for _, it := range sn.Items {
		board = append(board, it.ID)
	}
	for _, raw := range sn.Intake {
		var id struct{ ID uuid.UUID }
		require.NoError(e.t, json.Unmarshal(raw, &id))
		intake = append(intake, id.ID)
	}
	return board, intake, sn.Intake
}

func (e *env) intakeState(id uuid.UUID) *string {
	e.t.Helper()
	var s *string
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT intake_state FROM work_items WHERE id=$1`, id).Scan(&s))
	return s
}

func (e *env) historySources(id uuid.UUID) []string {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(),
		`SELECT source FROM item_status_history WHERE item_id=$1 ORDER BY at, id`, id)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		require.NoError(e.t, rows.Scan(&s))
		out = append(out, s)
	}
	return out
}

func (e *env) statusName(id uuid.UUID) string {
	e.t.Helper()
	var n string
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT s.name FROM work_items w JOIN statuses s ON s.id = w.status_id WHERE w.id=$1`, id).Scan(&n))
	return n
}

func kinds(acts []activity) []string {
	out := make([]string, len(acts))
	for i, a := range acts {
		out[i] = a.Kind
	}
	return out
}

func TestCreateIntakeItem(t *testing.T) {
	e := newEnv(t, "BIL")
	board := e.create("Di papan")
	d := e.intakeItem("Minta laporan")

	require.NotNil(t, d.IntakeState)
	assert.Equal(t, "pending", *d.IntakeState)
	assert.Nil(t, d.IntakeSnoozedUntil)
	assert.Equal(t, "Backlog", e.statusName(d.ID))
	assert.Equal(t, e.status("backlog"), d.StatusID)
	assert.Equal(t, []string{items.SourceCreate}, e.historySources(d.ID))

	evs := itemEvents(e.events(), d.ID)
	require.Len(t, evs, 1)
	assert.Equal(t, events.IntakeCreated, evs[0].Type)
	assert.Equal(t, "cm-intake-Minta laporan", evs[0].ClientMutationID)
	assert.Equal(t, d.Version, evs[0].Version)
	var payload map[string]any
	require.NoError(t, json.Unmarshal(evs[0].Payload, &payload))
	assert.Equal(t, "pending", payload["intake_state"])

	boardIDs, intakeIDs, raw := e.snapshot()
	assert.Equal(t, []uuid.UUID{board.ID}, boardIDs, "snapshot.items lacks the intake item")
	assert.Equal(t, []uuid.UUID{d.ID}, intakeIDs, "snapshot.intake has it")
	var m map[string]any
	require.NoError(t, json.Unmarshal(raw[0], &m))
	assert.Equal(t, "pending", m["intake_state"])

	// GET still answers it (the panel reads intake items).
	rec := e.do("GET", "/api/items/"+d.ID.String(), "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())

	// The board item carries no intake keys at all (snapshot size, ruling F3).
	rec = e.do("GET", "/api/items/"+board.ID.String(), "", e.c)
	require.Equal(t, 200, rec.Code)
	var full struct{ Item map[string]json.RawMessage }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &full))
	assert.NotContains(t, full.Item, "intake_state")
	assert.NotContains(t, full.Item, "intake_snoozed_until")
}

func TestCreateIntakeFallsBackToUnstarted(t *testing.T) {
	e := newEnv(t, "BIL")
	e.exec(`DELETE FROM statuses WHERE project_id=$1 AND category='backlog'`, e.p.ID)
	d := e.intakeItem("Tanpa backlog")
	assert.Equal(t, "To Do", e.statusName(d.ID))
	assert.Equal(t, e.status("unstarted"), d.StatusID)
	require.NotNil(t, d.IntakeState)
	assert.Equal(t, "pending", *d.IntakeState)
}

func TestIntakeWithStatusID422(t *testing.T) {
	e := newEnv(t, "BIL")
	b, _ := json.Marshal(map[string]any{"title": "Minta", "intake": true, "status_id": e.status("unstarted")})
	rec := e.do("POST", "/api/projects/"+e.p.ID.String()+"/items", string(b), e.c)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"invalid_status", "Status tidak valid"}, errOf(t, rec))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE project_id=$1`, e.p.ID))
	assert.Empty(t, e.events())
}

func TestIntakeItemGates(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItem("Minta laporan")
	n := len(e.events())

	checks := []struct {
		name string
		run  func() *httptest.ResponseRecorder
	}{
		{"member move", func() *httptest.ResponseRecorder { return e.move(d.ID, e.status("started"), nil) }},
		{"member move same column", func() *httptest.ResponseRecorder {
			key, err := rank.After(d.SortKey)
			require.NoError(t, err)
			return e.move(d.ID, e.status("backlog"), map[string]any{"sort_key": key})
		}},
		{"archive", func() *httptest.ResponseRecorder { return e.action(d.ID, "archive", "", e.c) }},
	}
	for _, c := range checks {
		rec := c.run()
		assert.Equal(t, 409, rec.Code, c.name+": "+rec.Body.String())
		assert.Equal(t, apiErr{"item_in_intake", msgInIntake}, errOf(t, rec), c.name)
	}
	assert.Len(t, e.events(), n, "refused writes emit nothing")
	assert.Equal(t, d.Version, e.load(d.ID).Version, "refused writes change nothing")
	assert.Nil(t, e.load(d.ID).ArchivedAt)

	// Ordinary edits are allowed and route as intake.updated.
	rec := e.do("PATCH", "/api/items/"+d.ID.String(), `{"title":"Minta laporan bulanan"}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	evs := itemEvents(e.events(), d.ID)
	last := evs[len(evs)-1]
	assert.Equal(t, events.IntakeUpdated, last.Type)
	assert.Equal(t, d.Version+1, last.Version)

	rec = e.do("POST", "/api/items/"+d.ID.String()+"/comments", commentBody, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())

	_, intakeIDs, _ := e.snapshot()
	assert.Equal(t, []uuid.UUID{d.ID}, intakeIDs, "still in intake")

	// Delete stays allowed and reads as intake.deleted.
	rec = e.do("DELETE", "/api/items/"+d.ID.String(), "", e.c)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	evs = itemEvents(e.events(), d.ID)
	last = evs[len(evs)-1]
	assert.Equal(t, events.IntakeDeleted, last.Type)
	assert.JSONEq(t, `{"id":"`+d.ID.String()+`"}`, string(last.Payload))
}

type acceptResp struct {
	ID      uuid.UUID `json:"id"`
	Version int64     `json:"version"`
}

func decodeAccept(t *testing.T, rec *httptest.ResponseRecorder) acceptResp {
	t.Helper()
	var m map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &m))
	assert.Len(t, m, 2, "the answer is {id, version} only: %s", rec.Body.String())
	var v acceptResp
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &v))
	return v
}

func TestAcceptIntake(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItem("Minta laporan")
	n := len(itemEvents(e.events(), d.ID))

	rec := e.accept(d.ID, map[string]any{"status_id": e.status("started"), "assign_to_me": true}, "cm-accept")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	v := decodeAccept(t, rec)
	assert.Equal(t, d.ID, v.ID)
	assert.Equal(t, d.Version+1, v.Version)

	evs := itemEvents(e.events(), d.ID)
	require.Len(t, evs, n+1, "exactly one new item event")
	ev := evs[len(evs)-1]
	assert.Equal(t, events.ItemCreated, ev.Type)
	assert.Equal(t, v.Version, ev.Version)
	assert.Equal(t, "cm-accept", ev.ClientMutationID)
	var payload items.DTO
	require.NoError(t, json.Unmarshal(ev.Payload, &payload))
	require.NotNil(t, payload.IntakeState)
	assert.Equal(t, "accepted", *payload.IntakeState)
	assert.Equal(t, e.status("started"), payload.StatusID)
	assert.Equal(t, []uuid.UUID{e.uid}, payload.AssigneeIDs)

	after := e.load(d.ID)
	assert.Equal(t, v.Version, after.Version)
	require.NotNil(t, e.intakeState(d.ID))
	assert.Equal(t, "accepted", *e.intakeState(d.ID))
	assert.Equal(t, "In Progress", e.statusName(d.ID))
	assert.Equal(t, []uuid.UUID{e.uid}, after.AssigneeIDs)
	assert.Equal(t, []string{items.SourceCreate, items.SourceMove}, e.historySources(d.ID))
	ks := kinds(e.activities(d.ID))
	assert.Contains(t, ks, "intake_accepted")
	assert.Contains(t, ks, "assignee_added")

	boardIDs, intakeIDs, _ := e.snapshot()
	assert.Equal(t, []uuid.UUID{d.ID}, boardIDs, "on the board now")
	assert.Empty(t, intakeIDs)

	// Board rules apply again: a member move is allowed.
	require.Equal(t, 200, e.move(d.ID, e.status("unstarted"), nil).Code)
}

func TestAcceptIntakeSameStatusStillBumps(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItem("Minta laporan")
	n := len(itemEvents(e.events(), d.ID))

	rec := e.accept(d.ID, map[string]any{"status_id": e.status("backlog")}, "cm-same")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	v := decodeAccept(t, rec)
	assert.Equal(t, d.Version+1, v.Version)

	evs := itemEvents(e.events(), d.ID)
	require.Len(t, evs, n+1)
	assert.Equal(t, events.ItemCreated, evs[len(evs)-1].Type)
	assert.Equal(t, v.Version, evs[len(evs)-1].Version)
	assert.Equal(t, "accepted", *e.intakeState(d.ID))
	assert.Equal(t, "Backlog", e.statusName(d.ID))
	assert.Empty(t, e.load(d.ID).AssigneeIDs, "assign_to_me defaults to false")
	assert.Equal(t, []string{items.SourceCreate}, e.historySources(d.ID), "no status change, no history row")
	assert.Contains(t, kinds(e.activities(d.ID)), "intake_accepted")
}

func TestAcceptIntakeRejectsClosedTarget(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItem("Minta laporan")
	other := e.project(e.c, "LAIN", false)
	n := len(e.events())
	for name, st := range map[string]uuid.UUID{
		"done":          e.status("done"),
		"cancelled":     e.status("cancelled"),
		"awaiting":      e.status("awaiting_confirmation"),
		"other project": e.statusIn(other.ID, "started"),
		"unknown":       uuid.New(),
	} {
		rec := e.accept(d.ID, map[string]any{"status_id": st}, "")
		require.Equal(t, 422, rec.Code, name+": "+rec.Body.String())
		assert.Equal(t, apiErr{"invalid_status", "Status tidak valid"}, errOf(t, rec), name)
	}
	rec := e.accept(d.ID, map[string]any{}, "")
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_status", errOf(t, rec).Code)

	assert.Len(t, e.events(), n)
	assert.Equal(t, "pending", *e.intakeState(d.ID))
	assert.Equal(t, d.Version, e.load(d.ID).Version)
}

func TestAcceptNonIntake409(t *testing.T) {
	e := newEnv(t, "BIL")
	board := e.create("Di papan")
	rec := e.accept(board.ID, map[string]any{"status_id": e.status("started")}, "")
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"not_in_intake", msgNotInIntake}, errOf(t, rec))

	// Declined and already accepted requests are not in the queue either.
	d := e.intakeItem("Minta")
	require.Equal(t, 200, e.accept(d.ID, map[string]any{"status_id": e.status("unstarted")}, "").Code)
	rec = e.accept(d.ID, map[string]any{"status_id": e.status("started")}, "")
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "not_in_intake", errOf(t, rec).Code)

	dec := e.intakeItem("Ditolak")
	e.exec(`UPDATE work_items SET intake_state='declined' WHERE id=$1`, dec.ID)
	rec = e.accept(dec.ID, map[string]any{"status_id": e.status("started")}, "")
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "not_in_intake", errOf(t, rec).Code)

	// A snoozed request can be accepted.
	sn := e.intakeItem("Ditunda")
	e.exec(`UPDATE work_items SET intake_state='snoozed', intake_snoozed_until='2027-01-04' WHERE id=$1`, sn.ID)
	require.Equal(t, 200, e.accept(sn.ID, map[string]any{"status_id": e.status("started")}, "").Code)
	var until *string
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT intake_snoozed_until::text FROM work_items WHERE id=$1`, sn.ID).Scan(&until))
	assert.Nil(t, until, "accept clears the snooze date")
}

func TestAcceptIntakeHidden404(t *testing.T) {
	e := newEnv(t, "BIL")
	priv := e.project(e.c, "RHS", true)
	b, _ := json.Marshal(map[string]any{"title": "Rahasia", "intake": true})
	rec := e.do("POST", "/api/projects/"+priv.ID.String()+"/items", string(b), e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &d))

	e.user("m@x.test", "Mira", "member")
	mc := e.login("m@x.test")
	body, _ := json.Marshal(map[string]any{"status_id": e.statusIn(priv.ID, "started")})
	for _, id := range []uuid.UUID{d.ID, uuid.New()} {
		rec := e.do("POST", "/api/items/"+id.String()+"/intake/accept", string(body), mc)
		require.Equal(t, 404, rec.Code, rec.Body.String())
		assert.Equal(t, "item_not_found", errOf(t, rec).Code)
	}
	// The private project's intake list is not readable either.
	rec = e.do("GET", "/api/projects/"+priv.ID.String()+"/snapshot", "", mc)
	require.Equal(t, 404, rec.Code, rec.Body.String())
	assert.Equal(t, "pending", *e.intakeState(d.ID))
	assert.Equal(t, 401, e.do("POST", "/api/items/"+d.ID.String()+"/intake/accept", string(body), nil).Code)
}

func TestAcceptIntakeConcurrentlyOnlyOneWins(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItem("Minta laporan")
	targets := []uuid.UUID{e.status("started"), e.status("unstarted")}
	recs := make([]*httptest.ResponseRecorder, len(targets))
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, st := range targets {
		wg.Add(1)
		go func(i int, st uuid.UUID) {
			defer wg.Done()
			<-start
			b, _ := json.Marshal(map[string]any{"status_id": st})
			recs[i] = e.do("POST", "/api/items/"+d.ID.String()+"/intake/accept", string(b), e.c)
		}(i, st)
	}
	close(start)
	wg.Wait()

	var ok, conflict int
	for _, rec := range recs {
		switch rec.Code {
		case 200:
			ok++
		case 409:
			conflict++
			assert.Equal(t, apiErr{"not_in_intake", msgNotInIntake}, errOf(t, rec))
		default:
			t.Fatalf("unexpected %d: %s", rec.Code, rec.Body.String())
		}
	}
	assert.Equal(t, 1, ok)
	assert.Equal(t, 1, conflict)
	assert.Len(t, ofType(itemEvents(e.events(), d.ID), events.ItemCreated), 1)
	assert.Equal(t, d.Version+1, e.load(d.ID).Version)
	assert.Len(t, e.historySources(d.ID), 2, "one create and one move")
}

func TestArchiveClosedSkipsIntake(t *testing.T) {
	e := newEnv(t, "BIL")
	board := e.create("Batal")
	require.Equal(t, 200, e.move(board.ID, e.status("cancelled"), nil).Code)
	dec := e.intakeItem("Ditolak")
	// A declined request sits in the cancelled column, off the board (T6
	// moves it there through workflow; the state is set directly here).
	e.exec(`UPDATE work_items SET intake_state='declined', status_id=$2 WHERE id=$1`, dec.ID, e.status("cancelled"))

	b, _ := json.Marshal(map[string]any{"status_id": e.status("cancelled")})
	rec := e.do("POST", "/api/projects/"+e.p.ID.String()+"/archive-closed", string(b), e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"archived":1,"skipped":0}`, rec.Body.String())
	assert.NotNil(t, e.load(board.ID).ArchivedAt)
	assert.Nil(t, e.load(dec.ID).ArchivedAt, "intake items are never archived")

	// The single archive refuses it too, and it is not on the archive page.
	rec = e.action(dec.ID, "archive", "", e.c)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"item_in_intake", msgInIntake}, errOf(t, rec))
	rec = e.do("GET", "/api/projects/"+e.p.ID.String()+"/archived", "", e.c)
	require.Equal(t, 200, rec.Code)
	var pg struct{ Items []struct{ ID uuid.UUID } }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &pg))
	require.Len(t, pg.Items, 1)
	assert.Equal(t, board.ID, pg.Items[0].ID)
}
