package intake_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/intake"
	"pmapp/internal/items"
	"pmapp/internal/rank"
	"pmapp/internal/wib"
	"pmapp/internal/workflow"
)

const (
	msgInIntake    = "Terima task ini dulu dari Intake."
	msgNotInIntake = "Task ini tidak ada di Intake."
	commentBody    = `{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"hai"}]}]}}`
)

// intakeItem creates an intake request through the API.
func (e *env) intakeItem(title string) items.DTO {
	e.T.Helper()
	b, _ := json.Marshal(map[string]any{"title": title, "intake": true})
	rec := e.Do("POST", "/api/projects/"+e.P.ID.String()+"/items", string(b), e.C, "X-Client-Mutation-Id", "cm-intake-"+strings.ReplaceAll(title, " ", "-"))
	require.Equal(e.T, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &d))
	return d
}

func (e *env) accept(id uuid.UUID, body map[string]any, cmid string) *httptest.ResponseRecorder {
	b, _ := json.Marshal(body)
	return e.Do("POST", "/api/items/"+id.String()+"/intake/accept", string(b), e.C, "X-Client-Mutation-Id", cmid)
}

// snapshot returns the ids of the snapshot's items and intake arrays.
func (e *env) snapshot() (board, intake []uuid.UUID, intakeRaw []json.RawMessage) {
	e.T.Helper()
	rec := e.Do("GET", "/api/projects/"+e.P.ID.String()+"/snapshot", "", e.C)
	require.Equal(e.T, 200, rec.Code, rec.Body.String())
	var sn struct {
		Items  []struct{ ID uuid.UUID } `json:"items"`
		Intake []json.RawMessage        `json:"intake"`
	}
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &sn))
	for _, it := range sn.Items {
		board = append(board, it.ID)
	}
	for _, raw := range sn.Intake {
		var id struct{ ID uuid.UUID }
		require.NoError(e.T, json.Unmarshal(raw, &id))
		intake = append(intake, id.ID)
	}
	return board, intake, sn.Intake
}

func (e *env) intakeState(id uuid.UUID) *string {
	e.T.Helper()
	var s *string
	require.NoError(e.T, e.Pool.QueryRow(context.Background(), `SELECT intake_state FROM work_items WHERE id=$1`, id).Scan(&s))
	return s
}

func (e *env) historySources(id uuid.UUID) []string {
	e.T.Helper()
	rows, err := e.Pool.Query(context.Background(),
		`SELECT source FROM item_status_history WHERE item_id=$1 ORDER BY at, id`, id)
	require.NoError(e.T, err)
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		require.NoError(e.T, rows.Scan(&s))
		out = append(out, s)
	}
	return out
}

func (e *env) statusName(id uuid.UUID) string {
	e.T.Helper()
	var n string
	require.NoError(e.T, e.Pool.QueryRow(context.Background(),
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
	board := e.Create("Di papan")
	d := e.intakeItem("Minta laporan")

	require.NotNil(t, d.IntakeState)
	assert.Equal(t, "pending", *d.IntakeState)
	assert.Nil(t, d.IntakeSnoozedUntil)
	assert.Equal(t, "Backlog", e.statusName(d.ID))
	assert.Equal(t, e.Status("backlog"), d.StatusID)
	assert.Equal(t, []string{items.SourceCreate}, e.historySources(d.ID))

	evs := itemEvents(e.Events(), d.ID)
	require.Len(t, evs, 1)
	assert.Equal(t, events.IntakeCreated, evs[0].Type)
	assert.Equal(t, "cm-intake-Minta-laporan", evs[0].ClientMutationID)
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
	rec := e.Do("GET", "/api/items/"+d.ID.String(), "", e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())

	// The board item carries no intake keys at all (snapshot size, ruling F3).
	rec = e.Do("GET", "/api/items/"+board.ID.String(), "", e.C)
	require.Equal(t, 200, rec.Code)
	var full struct{ Item map[string]json.RawMessage }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &full))
	assert.NotContains(t, full.Item, "intake_state")
	assert.NotContains(t, full.Item, "intake_snoozed_until")
}

func TestCreateIntakeFallsBackToUnstarted(t *testing.T) {
	e := newEnv(t, "BIL")
	e.Exec(`DELETE FROM statuses WHERE project_id=$1 AND category='backlog'`, e.P.ID)
	d := e.intakeItem("Tanpa backlog")
	assert.Equal(t, "To Do", e.statusName(d.ID))
	assert.Equal(t, e.Status("unstarted"), d.StatusID)
	require.NotNil(t, d.IntakeState)
	assert.Equal(t, "pending", *d.IntakeState)
}

func TestIntakeWithStatusID422(t *testing.T) {
	e := newEnv(t, "BIL")
	b, _ := json.Marshal(map[string]any{"title": "Minta", "intake": true, "status_id": e.Status("unstarted")})
	rec := e.Do("POST", "/api/projects/"+e.P.ID.String()+"/items", string(b), e.C)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"invalid_status", "Status tidak valid"}, errOf(t, rec))
	assert.Equal(t, 0, e.Count(`SELECT count(*) FROM work_items WHERE project_id=$1`, e.P.ID))
	assert.Empty(t, e.Events())
}

func TestIntakeItemGates(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItem("Minta laporan")
	n := len(e.Events())

	checks := []struct {
		name string
		run  func() *httptest.ResponseRecorder
	}{
		{"member move", func() *httptest.ResponseRecorder { return e.Move(d.ID, e.Status("started"), nil) }},
		{"member move same column", func() *httptest.ResponseRecorder {
			key, err := rank.After(d.SortKey)
			require.NoError(t, err)
			return e.Move(d.ID, e.Status("backlog"), map[string]any{"sort_key": key})
		}},
		{"archive", func() *httptest.ResponseRecorder { return e.Action(d.ID, "archive", "", e.C) }},
	}
	for _, c := range checks {
		rec := c.run()
		assert.Equal(t, 409, rec.Code, c.name+": "+rec.Body.String())
		assert.Equal(t, apiErr{"item_in_intake", msgInIntake}, errOf(t, rec), c.name)
	}
	assert.Len(t, e.Events(), n, "refused writes emit nothing")
	assert.Equal(t, d.Version, e.Load(d.ID).Version, "refused writes change nothing")
	assert.Nil(t, e.Load(d.ID).ArchivedAt)

	// Ordinary edits are allowed and route as intake.updated.
	rec := e.Do("PATCH", "/api/items/"+d.ID.String(), `{"title":"Minta laporan bulanan"}`, e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	evs := itemEvents(e.Events(), d.ID)
	last := evs[len(evs)-1]
	assert.Equal(t, events.IntakeUpdated, last.Type)
	assert.Equal(t, d.Version+1, last.Version)

	rec = e.Do("POST", "/api/items/"+d.ID.String()+"/comments", commentBody, e.C)
	require.Equal(t, 201, rec.Code, rec.Body.String())

	_, intakeIDs, _ := e.snapshot()
	assert.Equal(t, []uuid.UUID{d.ID}, intakeIDs, "still in intake")

	// Delete stays allowed and reads as intake.deleted.
	rec = e.Do("DELETE", "/api/items/"+d.ID.String(), "", e.C)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	evs = itemEvents(e.Events(), d.ID)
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
	n := len(itemEvents(e.Events(), d.ID))

	rec := e.accept(d.ID, map[string]any{"status_id": e.Status("started"), "assign_to_me": true}, "cm-accept")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	v := decodeAccept(t, rec)
	assert.Equal(t, d.ID, v.ID)
	assert.Equal(t, d.Version+1, v.Version)

	evs := itemEvents(e.Events(), d.ID)
	require.Len(t, evs, n+1, "exactly one new item event")
	ev := evs[len(evs)-1]
	assert.Equal(t, events.ItemCreated, ev.Type)
	assert.Equal(t, v.Version, ev.Version)
	assert.Equal(t, "cm-accept", ev.ClientMutationID)
	var payload items.DTO
	require.NoError(t, json.Unmarshal(ev.Payload, &payload))
	require.NotNil(t, payload.IntakeState)
	assert.Equal(t, "accepted", *payload.IntakeState)
	assert.Equal(t, e.Status("started"), payload.StatusID)
	assert.Equal(t, []uuid.UUID{e.UID}, payload.AssigneeIDs)

	after := e.Load(d.ID)
	assert.Equal(t, v.Version, after.Version)
	require.NotNil(t, e.intakeState(d.ID))
	assert.Equal(t, "accepted", *e.intakeState(d.ID))
	assert.Equal(t, "In Progress", e.statusName(d.ID))
	assert.Equal(t, []uuid.UUID{e.UID}, after.AssigneeIDs)
	assert.Equal(t, []string{items.SourceCreate, items.SourceMove}, e.historySources(d.ID))
	ks := kinds(e.Activities(d.ID))
	assert.Contains(t, ks, "intake_accepted")
	assert.Contains(t, ks, "assignee_added")

	boardIDs, intakeIDs, _ := e.snapshot()
	assert.Equal(t, []uuid.UUID{d.ID}, boardIDs, "on the board now")
	assert.Empty(t, intakeIDs)

	// Board rules apply again: a member move is allowed.
	require.Equal(t, 200, e.Move(d.ID, e.Status("unstarted"), nil).Code)
}

func TestAcceptIntakeSameStatusStillBumps(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItem("Minta laporan")
	n := len(itemEvents(e.Events(), d.ID))

	rec := e.accept(d.ID, map[string]any{"status_id": e.Status("backlog")}, "cm-same")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	v := decodeAccept(t, rec)
	assert.Equal(t, d.Version+1, v.Version)

	evs := itemEvents(e.Events(), d.ID)
	require.Len(t, evs, n+1)
	assert.Equal(t, events.ItemCreated, evs[len(evs)-1].Type)
	assert.Equal(t, v.Version, evs[len(evs)-1].Version)
	assert.Equal(t, "accepted", *e.intakeState(d.ID))
	assert.Equal(t, "Backlog", e.statusName(d.ID))
	assert.Empty(t, e.Load(d.ID).AssigneeIDs, "assign_to_me defaults to false")
	assert.Equal(t, []string{items.SourceCreate}, e.historySources(d.ID), "no status change, no history row")
	assert.Contains(t, kinds(e.Activities(d.ID)), "intake_accepted")
}

func TestAcceptIntakeRejectsClosedTarget(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItem("Minta laporan")
	other := e.Project(e.C, "LAIN", false)
	n := len(e.Events())
	for name, st := range map[string]uuid.UUID{
		"done":          e.Status("done"),
		"cancelled":     e.Status("cancelled"),
		"awaiting":      e.Status("awaiting_confirmation"),
		"other project": e.StatusIn(other.ID, "started"),
		"unknown":       uuid.New(),
	} {
		rec := e.accept(d.ID, map[string]any{"status_id": st}, "")
		require.Equal(t, 422, rec.Code, name+": "+rec.Body.String())
		assert.Equal(t, apiErr{"invalid_status", "Status tidak valid"}, errOf(t, rec), name)
	}
	rec := e.accept(d.ID, map[string]any{}, "")
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_status", errOf(t, rec).Code)

	assert.Len(t, e.Events(), n)
	assert.Equal(t, "pending", *e.intakeState(d.ID))
	assert.Equal(t, d.Version, e.Load(d.ID).Version)
}

func TestAcceptNonIntake409(t *testing.T) {
	e := newEnv(t, "BIL")
	board := e.Create("Di papan")
	rec := e.accept(board.ID, map[string]any{"status_id": e.Status("started")}, "")
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"not_in_intake", msgNotInIntake}, errOf(t, rec))

	// Declined and already accepted requests are not in the queue either.
	d := e.intakeItem("Minta")
	require.Equal(t, 200, e.accept(d.ID, map[string]any{"status_id": e.Status("unstarted")}, "").Code)
	rec = e.accept(d.ID, map[string]any{"status_id": e.Status("started")}, "")
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "not_in_intake", errOf(t, rec).Code)

	dec := e.intakeItem("Ditolak")
	e.Exec(`UPDATE work_items SET intake_state='declined', intake_declined_at=now() WHERE id=$1`, dec.ID)
	rec = e.accept(dec.ID, map[string]any{"status_id": e.Status("started")}, "")
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "not_in_intake", errOf(t, rec).Code)

	// A snoozed request can be accepted.
	sn := e.intakeItem("Ditunda")
	e.Exec(`UPDATE work_items SET intake_state='snoozed', intake_snoozed_until='2027-01-04' WHERE id=$1`, sn.ID)
	require.Equal(t, 200, e.accept(sn.ID, map[string]any{"status_id": e.Status("started")}, "").Code)
	var until *string
	require.NoError(t, e.Pool.QueryRow(context.Background(),
		`SELECT intake_snoozed_until::text FROM work_items WHERE id=$1`, sn.ID).Scan(&until))
	assert.Nil(t, until, "accept clears the snooze date")
}

func TestAcceptIntakeHidden404(t *testing.T) {
	e := newEnv(t, "BIL")
	priv := e.Project(e.C, "RHS", true)
	b, _ := json.Marshal(map[string]any{"title": "Rahasia", "intake": true})
	rec := e.Do("POST", "/api/projects/"+priv.ID.String()+"/items", string(b), e.C)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &d))

	e.User("m@x.test", "Mira", "member")
	mc := e.Login("m@x.test")
	body, _ := json.Marshal(map[string]any{"status_id": e.StatusIn(priv.ID, "started")})
	for _, id := range []uuid.UUID{d.ID, uuid.New()} {
		rec := e.Do("POST", "/api/items/"+id.String()+"/intake/accept", string(body), mc)
		require.Equal(t, 404, rec.Code, rec.Body.String())
		assert.Equal(t, "item_not_found", errOf(t, rec).Code)
	}
	// The private project's intake list is not readable either.
	rec = e.Do("GET", "/api/projects/"+priv.ID.String()+"/snapshot", "", mc)
	require.Equal(t, 404, rec.Code, rec.Body.String())
	assert.Equal(t, "pending", *e.intakeState(d.ID))
	assert.Equal(t, 401, e.Do("POST", "/api/items/"+d.ID.String()+"/intake/accept", string(body), nil).Code)
}

func TestAcceptIntakeConcurrentlyOnlyOneWins(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItem("Minta laporan")
	targets := []uuid.UUID{e.Status("started"), e.Status("unstarted")}
	recs := make([]*httptest.ResponseRecorder, len(targets))
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, st := range targets {
		wg.Add(1)
		go func(i int, st uuid.UUID) {
			defer wg.Done()
			<-start
			b, _ := json.Marshal(map[string]any{"status_id": st})
			recs[i] = e.Do("POST", "/api/items/"+d.ID.String()+"/intake/accept", string(b), e.C)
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
	assert.Len(t, ofType(itemEvents(e.Events(), d.ID), events.ItemCreated), 1)
	assert.Equal(t, d.Version+1, e.Load(d.ID).Version)
	assert.Len(t, e.historySources(d.ID), 2, "one create and one move")
}

func TestArchiveClosedSkipsIntake(t *testing.T) {
	e := newEnv(t, "BIL")
	board := e.Create("Batal")
	require.Equal(t, 200, e.Move(board.ID, e.Status("cancelled"), nil).Code)
	dec := e.intakeItem("Ditolak")
	// A declined request sits in the cancelled column, off the board (T6
	// moves it there through workflow; the state is set directly here).
	e.Exec(`UPDATE work_items SET intake_state='declined', intake_declined_at=now(), status_id=$2 WHERE id=$1`, dec.ID, e.Status("cancelled"))

	b, _ := json.Marshal(map[string]any{"status_id": e.Status("cancelled")})
	rec := e.Do("POST", "/api/projects/"+e.P.ID.String()+"/archive-closed", string(b), e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"archived":1,"skipped":0}`, rec.Body.String())
	assert.NotNil(t, e.Load(board.ID).ArchivedAt)
	assert.Nil(t, e.Load(dec.ID).ArchivedAt, "intake items are never archived")

	// The single archive refuses it too, and it is not on the archive page.
	rec = e.Action(dec.ID, "archive", "", e.C)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"item_in_intake", msgInIntake}, errOf(t, rec))
	rec = e.Do("GET", "/api/projects/"+e.P.ID.String()+"/archived", "", e.C)
	require.Equal(t, 200, rec.Code)
	var pg struct{ Items []struct{ ID uuid.UUID } }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &pg))
	require.Len(t, pg.Items, 1)
	assert.Equal(t, board.ID, pg.Items[0].ID)
}

// ---- Task 6: decline, snooze, reopen, unsnooze, declined list ----

func (e *env) post(id uuid.UUID, verb, body, cmid string) *httptest.ResponseRecorder {
	return e.Do("POST", "/api/items/"+id.String()+"/intake/"+verb, body, e.C, "X-Client-Mutation-Id", cmid)
}

func (e *env) intakeItemWith(title, email string) items.DTO {
	e.T.Helper()
	b, _ := json.Marshal(map[string]any{"title": title, "intake": true, "requester_email": email})
	rec := e.Do("POST", "/api/projects/"+e.P.ID.String()+"/items", string(b), e.C)
	require.Equal(e.T, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &d))
	return d
}

func (e *env) outboxKinds(id uuid.UUID) []string {
	e.T.Helper()
	rows, err := e.Pool.Query(context.Background(), `SELECT kind FROM email_outbox WHERE item_id=$1 ORDER BY created_at, id`, id)
	require.NoError(e.T, err)
	defer rows.Close()
	var out []string
	for rows.Next() {
		var k string
		require.NoError(e.T, rows.Scan(&k))
		out = append(out, k)
	}
	return out
}

func mustVersion(t *testing.T, rec *httptest.ResponseRecorder) versionResp {
	t.Helper()
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var v versionResp
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &v))
	return v
}

func TestDeclineIntakeMovesToCancelledAndEmails(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItemWith("Minta laporan", "sari@kantor.id")
	n := len(itemEvents(e.Events(), d.ID))

	v := mustVersion(t, e.post(d.ID, "decline", `{"reason":"Sudah ada di BIL-3"}`, "cm-dec"))
	assert.Equal(t, d.ID, v.ID)
	assert.Equal(t, d.Version+1, v.Version, "one bump")
	got := e.Load(d.ID)
	assert.Equal(t, v.Version, got.Version)
	assert.Equal(t, "Dibatalkan", e.statusName(d.ID))
	require.NotNil(t, e.intakeState(d.ID))
	assert.Equal(t, "declined", *e.intakeState(d.ID))
	assert.Equal(t, []string{"cancelled"}, e.outboxKinds(d.ID))

	var body string
	var toReq bool
	var kind string
	require.NoError(t, e.Pool.QueryRow(context.Background(),
		`SELECT body_text, to_requester, kind FROM comments WHERE item_id=$1`, d.ID).Scan(&body, &toReq, &kind))
	assert.Equal(t, "Sudah ada di BIL-3", body)
	assert.False(t, toReq)
	assert.Equal(t, "member", kind)
	assert.Equal(t, 0, e.Count(`SELECT count(*) FROM email_outbox WHERE item_id=$1 AND kind<>'cancelled'`, d.ID))

	var data string
	require.NoError(t, e.Pool.QueryRow(context.Background(),
		`SELECT data::text FROM activities WHERE item_id=$1 AND kind='intake_declined'`, d.ID).Scan(&data))
	assert.JSONEq(t, `{"reason":"Sudah ada di BIL-3"}`, data)

	evs := itemEvents(e.Events(), d.ID)
	require.Len(t, evs, n+1, "only one item/intake event")
	last := evs[len(evs)-1]
	assert.Equal(t, events.IntakeUpdated, last.Type)
	assert.Equal(t, "cm-dec", last.ClientMutationID)
	assert.Equal(t, v.Version, last.Version)
	var payload map[string]any
	require.NoError(t, json.Unmarshal(last.Payload, &payload))
	assert.Equal(t, "declined", payload["intake_state"])

	// Off the queue: not in the snapshot's intake.
	_, intakeIDs, _ := e.snapshot()
	assert.Empty(t, intakeIDs)
	// Declining twice is a wrong state.
	rec := e.post(d.ID, "decline", `{}`, "")
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, apiErr{"not_in_intake", msgNotInIntake}, errOf(t, rec))
}

func TestDeclineWithoutNotifySendsNothing(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItemWith("Minta laporan", "sari@kantor.id")
	mustVersion(t, e.post(d.ID, "decline", `{"notify_requester":false}`, ""))
	assert.Empty(t, e.outboxKinds(d.ID))
	assert.Equal(t, 0, e.Count(`SELECT count(*) FROM comments WHERE item_id=$1`, d.ID), "no reason, no comment")
	assert.Equal(t, "declined", *e.intakeState(d.ID))

	// An empty body works too.
	d2 := e.intakeItem("Tanpa badan")
	mustVersion(t, e.post(d2.ID, "decline", ``, ""))
}

func TestDeclineReasonTooLong(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItem("Minta laporan")
	long, _ := json.Marshal(map[string]string{"reason": strings.Repeat("a", 1001)})
	rec := e.post(d.ID, "decline", string(long), "")
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"invalid_reason", "Alasan maksimal 1000 karakter."}, errOf(t, rec))
	assert.Equal(t, "pending", *e.intakeState(d.ID))

	ok, _ := json.Marshal(map[string]string{"reason": strings.Repeat("é", 1000)})
	mustVersion(t, e.post(d.ID, "decline", string(ok), ""))
}

func TestSnoozeValidatesWIBDates(t *testing.T) {
	// 17:30 UTC on 14 Dec is 00:30 WIB on 15 Dec.
	clock := func() time.Time { return time.Date(2026, 12, 14, 17, 30, 0, 0, time.UTC) }
	e := newEnvAt(t, "BIL", clock)
	d := e.intakeItem("Minta laporan")

	for _, until := range []string{"2026-12-15", "2026-12-14", "2027-12-16", "bukan", ""} {
		b, _ := json.Marshal(map[string]string{"until": until})
		rec := e.post(d.ID, "snooze", string(b), "")
		require.Equal(t, 422, rec.Code, until+": "+rec.Body.String())
		assert.Equal(t, apiErr{"invalid_snooze", "Pilih tanggal setelah hari ini."}, errOf(t, rec), until)
	}
	assert.Equal(t, "pending", *e.intakeState(d.ID))

	v := mustVersion(t, e.post(d.ID, "snooze", `{"until":"2026-12-16"}`, "cm-sn"))
	assert.Equal(t, d.Version+1, v.Version)
	got := e.Load(d.ID)
	require.NotNil(t, got.IntakeSnoozedUntil)
	assert.Equal(t, "2026-12-16", *got.IntakeSnoozedUntil)
	assert.Equal(t, "snoozed", *e.intakeState(d.ID))
	var data string
	require.NoError(t, e.Pool.QueryRow(context.Background(),
		`SELECT data::text FROM activities WHERE item_id=$1 AND kind='intake_snoozed'`, d.ID).Scan(&data))
	assert.JSONEq(t, `{"until":"2026-12-16"}`, data)
	evs := itemEvents(e.Events(), d.ID)
	assert.Equal(t, events.IntakeUpdated, evs[len(evs)-1].Type)
	_, intakeIDs, _ := e.snapshot()
	assert.Equal(t, []uuid.UUID{d.ID}, intakeIDs, "snoozed stays in the snapshot queue")

	// The last allowed day is today + 365 (15 Des 2026 + 365 = 15 Des 2027).
	mustVersion(t, e.post(d.ID, "snooze", `{"until":"2027-12-15"}`, ""))

	// A declined request cannot be snoozed.
	d2 := e.intakeItem("Lain")
	mustVersion(t, e.post(d2.ID, "decline", `{}`, ""))
	rec := e.post(d2.ID, "snooze", `{"until":"2026-12-20"}`, "")
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, "not_in_intake", errOf(t, rec).Code)
}

func TestReopenDeclinedReturnsToBacklog(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItem("Minta laporan")
	dv := mustVersion(t, e.post(d.ID, "decline", `{}`, ""))
	require.Equal(t, "Dibatalkan", e.statusName(d.ID))

	v := mustVersion(t, e.post(d.ID, "reopen", ``, "cm-re"))
	assert.Equal(t, dv.Version+1, v.Version)
	assert.Equal(t, "Backlog", e.statusName(d.ID))
	assert.Equal(t, "pending", *e.intakeState(d.ID))
	evs := itemEvents(e.Events(), d.ID)
	last := evs[len(evs)-1]
	assert.Equal(t, events.IntakeUpdated, last.Type)
	assert.Equal(t, "cm-re", last.ClientMutationID)
	assert.Equal(t, "intake_reopened", lastActivity(e.Activities(d.ID)).Kind)
	_, intakeIDs, _ := e.snapshot()
	assert.Equal(t, []uuid.UUID{d.ID}, intakeIDs)

	// Reopening a snoozed request keeps its status and clears the date.
	clock := func() time.Time { return time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC) }
	e2 := newEnvAt(t, "BIL", clock)
	s := e2.intakeItem("Tunda")
	mustVersion(t, e2.post(s.ID, "snooze", `{"until":"2026-12-20"}`, ""))
	sv := mustVersion(t, e2.post(s.ID, "reopen", ``, ""))
	assert.Equal(t, s.Version+2, sv.Version)
	assert.Equal(t, "pending", *e2.intakeState(s.ID))
	assert.Nil(t, e2.Load(s.ID).IntakeSnoozedUntil)

	// A pending one cannot be reopened; a board item neither.
	rec := e2.post(s.ID, "reopen", ``, "")
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, apiErr{"not_in_intake", msgNotInIntake}, errOf(t, rec))
	b := e2.Create("Di papan")
	rec = e2.post(b.ID, "reopen", ``, "")
	assert.Equal(t, 409, rec.Code)
}

func TestUnsnoozeAtWIBMidnight(t *testing.T) {
	clock := func() time.Time { return time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC) }
	e := newEnvAt(t, "BIL", clock)
	d := e.intakeItem("Tunda")
	sv := mustVersion(t, e.post(d.ID, "snooze", `{"until":"2026-12-15"}`, ""))
	other := e.intakeItem("Tetap pending")
	ctx := context.Background()

	n, err := intake.Unsnooze(ctx, e.Pool, e.WF, time.Date(2026, 12, 14, 16, 59, 59, 0, time.UTC))
	require.NoError(t, err)
	assert.Equal(t, 0, n, "14 Des 23:59:59 WIB is not yet 15 Des")
	assert.Equal(t, "snoozed", *e.intakeState(d.ID))

	n, err = intake.Unsnooze(ctx, e.Pool, e.WF, time.Date(2026, 12, 14, 17, 0, 0, 0, time.UTC))
	require.NoError(t, err)
	assert.Equal(t, 1, n)
	assert.Equal(t, "pending", *e.intakeState(d.ID))
	assert.Equal(t, "pending", *e.intakeState(other.ID))
	got := e.Load(d.ID)
	assert.Equal(t, sv.Version+1, got.Version)
	assert.Nil(t, got.IntakeSnoozedUntil)
	a := lastActivity(e.Activities(d.ID))
	assert.Equal(t, "intake_reopened", a.Kind)
	assert.Nil(t, a.ActorUserID)
	require.NotNil(t, a.ActorLabel)
	assert.Equal(t, "Sistem", *a.ActorLabel)
	evs := itemEvents(e.Events(), d.ID)
	assert.Equal(t, events.IntakeUpdated, evs[len(evs)-1].Type)
	assert.Equal(t, got.Version, evs[len(evs)-1].Version)

	// Idempotent: a second run (an overlapping instance) does nothing.
	n, err = intake.Unsnooze(ctx, e.Pool, e.WF, time.Date(2026, 12, 14, 17, 0, 0, 0, time.UTC))
	require.NoError(t, err)
	assert.Equal(t, 0, n)
	assert.Equal(t, got.Version, e.Load(d.ID).Version)
}

func TestUnsnoozeRespectsReSnoozeAndRaces(t *testing.T) {
	clock := func() time.Time { return time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC) }
	e := newEnvAt(t, "BIL", clock)
	d := e.intakeItem("Tunda")
	mustVersion(t, e.post(d.ID, "snooze", `{"until":"2026-12-15"}`, ""))
	now := time.Date(2026, 12, 14, 17, 0, 0, 0, time.UTC)

	// Two runners at once: exactly one reopens.
	var wg sync.WaitGroup
	counts := make([]int, 2)
	for i := range counts {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c, err := intake.Unsnooze(context.Background(), e.Pool, e.WF, now)
			assert.NoError(t, err)
			counts[i] = c
		}()
	}
	wg.Wait()
	assert.Equal(t, 1, counts[0]+counts[1])
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='intake_reopened'`, d.ID))

	// A request re-snoozed to a later date after the job read its due list
	// (simulated by calling UnsnoozeDue directly: the due-list query would no
	// longer return it): the recheck under the item lock changes nothing.
	r := e.intakeItem("Tunda lagi")
	mustVersion(t, e.post(r.ID, "snooze", `{"until":"2026-12-15"}`, ""))
	rv := mustVersion(t, e.post(r.ID, "snooze", `{"until":"2026-12-20"}`, ""))
	var reopened bool
	require.NoError(t, db.WithTx(context.Background(), e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		reopened, err = e.WF.UnsnoozeDue(ctx, tx, r.ID, wib.Today(now))
		return err
	}))
	assert.False(t, reopened)
	got := e.Load(r.ID)
	assert.Equal(t, "snoozed", *got.IntakeState)
	require.NotNil(t, got.IntakeSnoozedUntil)
	assert.Equal(t, "2026-12-20", *got.IntakeSnoozedUntil)
	assert.Equal(t, rv.Version, got.Version)
	assert.Zero(t, e.Count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='intake_reopened'`, r.ID))
}

// TestIntakeActionsAuthzMatrix: decline, snooze and reopen answer alike for
// every caller: 401 without a session, 404 item_not_found for an item of a
// private project the caller is not in (and for an unknown or malformed id),
// 200 for any user on a public project, 409 not_in_intake for a board item.
// The body is validated before the item is read, so a bad body is 422 on a
// hidden item too: the answer does not depend on the item, nothing leaks.
func TestIntakeActionsAuthzMatrix(t *testing.T) {
	e := newEnv(t, "BIL")
	until := `{"until":"` + wib.Today(time.Now()).AddDate(0, 0, 3).Format(time.DateOnly) + `"}`
	priv := e.Project(e.C, "RHS", true)
	e.User("m@x.test", "Mira", "member")
	mc := e.Login("m@x.test")
	privItem := func(declined bool) items.DTO {
		d := e.CreateIn(priv, `{"title":"Rahasia","intake":true}`)
		if declined {
			mustVersion(t, e.post(d.ID, "decline", `{}`, ""))
		}
		return e.Load(d.ID)
	}
	pubItem := func(declined bool) items.DTO {
		d := e.intakeItem("Publik " + uuid.NewString()[:8])
		if declined {
			mustVersion(t, e.post(d.ID, "decline", `{}`, ""))
		}
		return e.Load(d.ID)
	}
	for _, v := range []struct {
		verb, body, badBody string
		declined            bool // the action needs a declined request
	}{
		{"decline", `{"notify_requester":false}`, `{"reason":"` + strings.Repeat("x", intake.MaxReasonRunes+1) + `"}`, false},
		{"snooze", until, `{"until":"bukan"}`, false},
		{"reopen", ``, ``, true},
	} {
		t.Run(v.verb, func(t *testing.T) {
			path := func(id string) string { return "/api/items/" + id + "/intake/" + v.verb }
			pub, hidden := pubItem(v.declined), privItem(v.declined)

			assert.Equal(t, 401, e.Do("POST", path(pub.ID.String()), v.body, nil).Code)
			for _, id := range []string{hidden.ID.String(), uuid.NewString(), "bukan-uuid"} {
				rec := e.Do("POST", path(id), v.body, mc)
				require.Equal(t, 404, rec.Code, "%s: %s", id, rec.Body.String())
				assert.Equal(t, "item_not_found", errOf(t, rec).Code)
			}
			assert.Equal(t, hidden.Version, e.Load(hidden.ID).Version, "the hidden request is untouched")
			if v.badBody != "" {
				for _, id := range []uuid.UUID{hidden.ID, pub.ID} {
					assert.Equal(t, 422, e.Do("POST", path(id.String()), v.badBody, mc).Code, "bad body before the item lookup")
				}
			}
			board := e.Create("Papan " + v.verb)
			rec := e.Do("POST", path(board.ID.String()), v.body, mc)
			require.Equal(t, 409, rec.Code, rec.Body.String())
			assert.Equal(t, apiErr{"not_in_intake", msgNotInIntake}, errOf(t, rec))

			rec = e.Do("POST", path(pub.ID.String()), v.body, mc)
			require.Equal(t, 200, rec.Code, rec.Body.String())
			assert.Greater(t, mustVersion(t, rec).Version, pub.Version)
		})
	}
}

func TestDeclinedListPages(t *testing.T) {
	e := newEnv(t, "BIL")
	var ids []uuid.UUID
	for i := range 53 {
		d := e.intakeItem("Minta " + strconv.Itoa(i))
		mustVersion(t, e.post(d.ID, "decline", `{}`, ""))
		ids = append(ids, d.ID)
	}
	keep := e.intakeItem("Masih pending")
	e.Create("Di papan")

	type pageResp struct {
		Items      []items.DTO `json:"items"`
		NextCursor *string     `json:"next_cursor"`
	}
	get := func(q string) (*httptest.ResponseRecorder, pageResp) {
		rec := e.Do("GET", "/api/projects/"+e.P.ID.String()+"/intake?"+q, "", e.C)
		var p pageResp
		if rec.Code == 200 {
			require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
		}
		return rec, p
	}
	rec, p1 := get("state=declined")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.Len(t, p1.Items, 50)
	require.NotNil(t, p1.NextCursor)
	assert.Equal(t, ids[52], p1.Items[0].ID, "newest change first")
	rec, p2 := get("state=declined&cursor=" + url.QueryEscape(*p1.NextCursor))
	require.Equal(t, 200, rec.Code, rec.Body.String())
	require.Len(t, p2.Items, 3)
	assert.Nil(t, p2.NextCursor)
	assert.Equal(t, ids[2], p2.Items[0].ID)
	seen := map[uuid.UUID]bool{}
	for _, it := range append(p1.Items, p2.Items...) {
		assert.NotEqual(t, keep.ID, it.ID)
		assert.Equal(t, "declined", *it.IntakeState)
		seen[it.ID] = true
	}
	assert.Len(t, seen, 53)

	for _, q := range []string{"", "state=pending", "state=snoozed", "state=x"} {
		rec, _ := get(q)
		require.Equal(t, 422, rec.Code, q)
		assert.Equal(t, apiErr{"invalid_state", "Keadaan tidak valid."}, errOf(t, rec), q)
	}
	rec, _ = get("state=declined&cursor=nonsense")
	assert.Equal(t, 422, rec.Code)

	// A private project is invisible to a non-member.
	priv := e.Project(e.C, "RHS", true)
	e.User("m@x.test", "Mira", "member")
	mc := e.Login("m@x.test")
	rec = e.Do("GET", "/api/projects/"+priv.ID.String()+"/intake?state=declined", "", mc)
	assert.Equal(t, 404, rec.Code)
}

// Final review M2: the "Ditolak" list pages on the moment of the decline. A
// write that touches updated_at between two pages (a PATCH, a status
// reassign) neither moves a row to the top nor makes a page skip or repeat.
func TestDeclinedListStableWhileRowsChange(t *testing.T) {
	e := newEnv(t, "BIL")
	var ids []uuid.UUID
	for i := range 53 {
		d := e.intakeItem("Minta " + strconv.Itoa(i))
		mustVersion(t, e.post(d.ID, "decline", `{}`, ""))
		ids = append(ids, d.ID)
	}
	type pageResp struct {
		Items      []items.DTO `json:"items"`
		NextCursor *string     `json:"next_cursor"`
	}
	get := func(q string) pageResp {
		rec := e.Do("GET", "/api/projects/"+e.P.ID.String()+"/intake?"+q, "", e.C)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var p pageResp
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
		return p
	}
	// Before the first page: the request that ends page 1 was changed since
	// its decline (its updated_at is newer than every decline).
	e.Exec(`UPDATE work_items SET updated_at = now() + interval '1 minute' WHERE id = $1`, ids[3])
	p1 := get("state=declined")
	require.Len(t, p1.Items, 50)
	require.NotNil(t, p1.NextCursor)
	assert.Equal(t, ids[3], p1.Items[49].ID)
	// Between the pages: the oldest declined request (on page 2) and one on
	// page 1 are changed, as a PATCH or a status reassign would.
	e.Exec(`UPDATE work_items SET updated_at = now() + interval '1 minute' WHERE id = ANY($1)`, []uuid.UUID{ids[0], ids[40]})
	p2 := get("state=declined&cursor=" + url.QueryEscape(*p1.NextCursor))
	require.Equal(t, 3, len(p2.Items), "no row skipped or repeated")
	seen := map[uuid.UUID]bool{}
	for _, it := range append(p1.Items, p2.Items...) {
		assert.False(t, seen[it.ID], "repeated %s", it.ID)
		seen[it.ID] = true
	}
	assert.Len(t, seen, 53)
	again := get("state=declined")
	assert.Equal(t, ids[52], again.Items[0].ID, "newest decline first, whatever changed since")
	// Reopening clears the key; declining again sets a new one (top again).
	mustVersion(t, e.post(ids[0], "reopen", `{}`, ""))
	assert.Equal(t, 0, e.Count(`SELECT count(*) FROM work_items WHERE id=$1 AND intake_declined_at IS NOT NULL`, ids[0]))
	mustVersion(t, e.post(ids[0], "decline", `{}`, ""))
	assert.Equal(t, ids[0], get("state=declined").Items[0].ID)
}

// F22c: accepting a request that has a requester email creates no
// confirmation or outbox rows and exactly one item.created.
func TestAcceptWithRequesterEmailCreatesNoConfirmationOrEmail(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItemWith("Minta laporan", "sari@kantor.id")
	n := len(itemEvents(e.Events(), d.ID))
	rec := e.accept(d.ID, map[string]any{"status_id": e.Status("started")}, "cm-acc")
	require.Equal(t, 200, rec.Code, rec.Body.String())

	assert.Equal(t, 0, e.Count(`SELECT count(*) FROM confirmations WHERE item_id=$1`, d.ID))
	assert.Equal(t, 0, e.Count(`SELECT count(*) FROM email_outbox WHERE item_id=$1`, d.ID))
	evs := itemEvents(e.Events(), d.ID)
	require.Len(t, evs, n+1)
	assert.Equal(t, events.ItemCreated, evs[len(evs)-1].Type)
	assert.Len(t, ofType(evs, events.ItemCreated), 1)
}

// F22c: a member move of a declined or snoozed request is 409 item_in_intake
// over HTTP.
func TestMemberMoveOfDeclinedAndSnoozedIs409(t *testing.T) {
	clock := func() time.Time { return time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC) }
	e := newEnvAt(t, "BIL", clock)
	declined := e.intakeItem("Ditolak")
	mustVersion(t, e.post(declined.ID, "decline", `{}`, ""))
	snoozed := e.intakeItem("Ditunda")
	mustVersion(t, e.post(snoozed.ID, "snooze", `{"until":"2026-12-20"}`, ""))
	n := len(e.Events())
	for name, id := range map[string]uuid.UUID{"declined": declined.ID, "snoozed": snoozed.ID} {
		for _, to := range []string{"started", "backlog", "cancelled"} {
			rec := e.Move(id, e.Status(to), nil)
			assert.Equal(t, 409, rec.Code, name+" to "+to+": "+rec.Body.String())
			assert.Equal(t, apiErr{"item_in_intake", msgInIntake}, errOf(t, rec), name)
		}
	}
	assert.Len(t, e.Events(), n)
}

func TestIntakeDuplicate(t *testing.T) {
	e := newEnv(t, "BIL")
	target := e.Create("Laporan bulanan")
	req := e.intakeItem("Minta laporan bulanan")
	evBefore := len(e.Events())

	// The general endpoint still refuses an intake source.
	rec := e.Do("POST", "/api/items/"+req.ID.String()+"/relations",
		`{"kind":"duplicate_of","item_id":"`+target.ID.String()+`"}`, e.C)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_relation", errOf(t, rec).Code)
	assert.Len(t, e.Events(), evBefore)

	// An unusable target leaves the request untouched (one tx).
	other := e.Project(e.C, "OTH", false)
	foreign := e.CreateIn(other, `{"title":"Lain"}`)
	for _, id := range []uuid.UUID{foreign.ID, req.ID, uuid.New(), uuid.Nil} {
		rec = e.Do("POST", "/api/items/"+req.ID.String()+"/intake/duplicate", `{"item_id":"`+id.String()+`"}`, e.C)
		require.Equal(t, 422, rec.Code, id.String()+": "+rec.Body.String())
		assert.Equal(t, "invalid_relation", errOf(t, rec).Code)
	}
	assert.Len(t, e.Events(), evBefore)
	assert.Equal(t, 0, e.Count(`SELECT count(*) FROM item_relations`))

	rec = e.Do("POST", "/api/items/"+req.ID.String()+"/intake/duplicate",
		`{"item_id":"`+target.ID.String()+`","notify_requester":false}`, e.C, "X-Client-Mutation-Id", "cm-dup")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	v := decodeAccept(t, rec)
	assert.Equal(t, req.ID, v.ID)

	got := e.Load(req.ID)
	require.NotNil(t, got.IntakeState)
	assert.Equal(t, "declined", *got.IntakeState)
	assert.Equal(t, "cancelled", e.Category(req.ID))
	assert.Equal(t, got.Version, v.Version)

	evs := e.Events()[evBefore:]
	require.Len(t, ofType(evs, events.IntakeUpdated), 1)
	rel := ofType(evs, events.RelationCreated)
	require.Len(t, rel, 1)
	assert.Equal(t, "cm-dup", rel[0].ClientMutationID)
	var dto struct {
		Kind       string    `json:"kind"`
		FromItemID uuid.UUID `json:"from_item_id"`
		ToItemID   uuid.UUID `json:"to_item_id"`
	}
	require.NoError(t, json.Unmarshal(rel[0].Payload, &dto))
	assert.Equal(t, "duplicate_of", dto.Kind)
	assert.Equal(t, req.ID, dto.FromItemID)
	assert.Equal(t, target.ID, dto.ToItemID)

	acts := e.Activities(req.ID)
	var kinds []string
	for _, a := range acts {
		kinds = append(kinds, a.Kind)
	}
	assert.Contains(t, kinds, "intake_declined")
	assert.Contains(t, kinds, "intake_duplicate")
	assert.Contains(t, kinds, "relation_added")
	var data string
	require.NoError(t, e.Pool.QueryRow(context.Background(),
		`SELECT data::text FROM activities WHERE item_id=$1 AND kind='intake_duplicate'`, req.ID).Scan(&data))
	assert.JSONEq(t, `{"item":{"id":"`+target.ID.String()+`","key":"`+target.Key+`"}}`, data)

	// Only a request in the queue can be marked: it is declined now.
	rec = e.Do("POST", "/api/items/"+req.ID.String()+"/intake/duplicate", `{"item_id":"`+target.ID.String()+`"}`, e.C)
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, "not_in_intake", errOf(t, rec).Code)

	// A plain task is not a request.
	rec = e.Do("POST", "/api/items/"+target.ID.String()+"/intake/duplicate", `{"item_id":"`+target.ID.String()+`"}`, e.C)
	assert.Equal(t, 409, rec.Code)
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM item_relations`))

	// Deleting the declined request takes its relation, silently.
	require.Equal(t, 204, e.Do("DELETE", "/api/items/"+req.ID.String(), "", e.C).Code)
	assert.Equal(t, 0, e.Count(`SELECT count(*) FROM item_relations`))
	assert.Empty(t, ofType(e.Events(), events.RelationDeleted))
}

// --- Task 16: cycles ---

// cycleIn creates a cycle of projectID through the API.
func (e *env) cycleIn(projectID uuid.UUID, name, start, end string) uuid.UUID {
	e.T.Helper()
	b, _ := json.Marshal(map[string]any{"name": name, "start_date": start, "end_date": end})
	rec := e.Do("POST", "/api/projects/"+projectID.String()+"/cycles", string(b), e.C)
	require.Equal(e.T, 201, rec.Code, rec.Body.String())
	var out struct{ ID uuid.UUID }
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.ID
}

// cycleNow is the clock of the cycle tests: 15 Des 2026, 10:00 WIB.
func cycleNow() time.Time { return time.Date(2026, 12, 15, 3, 0, 0, 0, time.UTC) }

func TestIntakeAcceptWithCycleWritesScope(t *testing.T) {
	e := newEnvAt(t, "BIL", cycleNow)
	cyc := e.cycleIn(e.P.ID, "Sprint 1", "2026-12-14", "2026-12-27")
	d := e.CreateIn(e.P, `{"title":"Minta laporan","intake":true,"estimate_points":2}`)
	assert.Zero(t, e.Count(`SELECT count(*) FROM item_scope_history WHERE item_id=$1`, d.ID), "an estimate on a request records nothing")

	// A foreign or unknown cycle: 422, nothing changes.
	foreign := e.cycleIn(e.Project(e.C, "OTH", false).ID, "Lain", "2026-12-14", "2026-12-27")
	for _, id := range []uuid.UUID{foreign, uuid.Must(uuid.NewV7())} {
		rec := e.accept(d.ID, map[string]any{"status_id": e.Status("unstarted"), "cycle_id": id}, "cm-bad")
		require.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, apiErr{"invalid_cycle", "Siklus tidak valid."}, errOf(t, rec))
	}
	assert.Equal(t, d.Version, e.Load(d.ID).Version)
	assert.Equal(t, "pending", *e.intakeState(d.ID))

	n := len(itemEvents(e.Events(), d.ID))
	rec := e.accept(d.ID, map[string]any{"status_id": e.Status("unstarted"), "cycle_id": cyc}, "cm-accept")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	v := decodeAccept(t, rec)
	assert.Equal(t, d.Version+1, v.Version, "still exactly one bump")

	after := e.Load(d.ID)
	require.NotNil(t, after.CycleID)
	assert.Equal(t, cyc, *after.CycleID)
	evs := itemEvents(e.Events(), d.ID)
	require.Len(t, evs, n+1)
	var payload items.DTO
	require.NoError(t, json.Unmarshal(evs[n].Payload, &payload))
	assert.Equal(t, events.ItemCreated, evs[n].Type)
	assert.Equal(t, cyc, *payload.CycleID)

	var (
		cycleID *uuid.UUID
		points  *int16
		removed bool
		actor   *uuid.UUID
		source  string
		at      time.Time
	)
	require.Equal(t, 1, e.Count(`SELECT count(*) FROM item_scope_history WHERE item_id=$1`, d.ID))
	require.NoError(t, e.Pool.QueryRow(context.Background(),
		`SELECT cycle_id, estimate_points, removed, actor_user_id, source, at FROM item_scope_history WHERE item_id=$1`, d.ID).
		Scan(&cycleID, &points, &removed, &actor, &source, &at))
	assert.Equal(t, cyc, *cycleID)
	assert.Equal(t, int16(2), *points)
	assert.False(t, removed)
	assert.Equal(t, e.UID, *actor)
	assert.Equal(t, items.ScopeIntakeAccept, source)
	var updated time.Time
	require.NoError(t, e.Pool.QueryRow(context.Background(), `SELECT updated_at FROM work_items WHERE id=$1`, d.ID).Scan(&updated))
	assert.True(t, at.Equal(updated), "at is the accept transaction's now()")

	// Accepting without a cycle leaves cycle_id null and writes no row.
	d2 := e.intakeItem("Tanpa siklus")
	require.Equal(t, 200, e.accept(d2.ID, map[string]any{"status_id": e.Status("unstarted")}, "cm-2").Code)
	assert.Nil(t, e.Load(d2.ID).CycleID)
	assert.Zero(t, e.Count(`SELECT count(*) FROM item_scope_history WHERE item_id=$1`, d2.ID))
}

func TestIntakeCannotJoinCycle(t *testing.T) {
	e := newEnvAt(t, "BIL", cycleNow)
	cyc := e.cycleIn(e.P.ID, "Sprint 1", "2026-12-14", "2026-12-27")
	d := e.intakeItem("Minta laporan")
	n := len(e.Events())

	rec := e.Do("PATCH", "/api/items/"+d.ID.String(), `{"cycle_id":"`+cyc.String()+`"}`, e.C)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"item_in_intake", msgInIntake}, errOf(t, rec))
	// Clearing it is no change and is allowed.
	rec = e.Do("PATCH", "/api/items/"+d.ID.String(), `{"cycle_id":null}`, e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())

	// Creating a request in a cycle is refused too.
	b, _ := json.Marshal(map[string]any{"title": "x", "intake": true, "cycle_id": cyc})
	rec = e.Do("POST", "/api/projects/"+e.P.ID.String()+"/items", string(b), e.C)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"item_in_intake", msgInIntake}, errOf(t, rec))

	// A declined request cannot join a cycle either.
	dec := e.intakeItem("Ditolak")
	mustVersion(t, e.post(dec.ID, "decline", `{"notify_requester":false}`, "cm-dec"))
	n = len(e.Events())
	rec = e.Do("PATCH", "/api/items/"+dec.ID.String(), `{"cycle_id":"`+cyc.String()+`"}`, e.C)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"item_in_intake", msgInIntake}, errOf(t, rec))
	assert.Equal(t, "declined", *e.intakeState(dec.ID))

	assert.Len(t, e.Events(), n, "refused writes emit nothing")
	assert.Equal(t, d.Version, e.Load(d.ID).Version)
	assert.Nil(t, e.Load(d.ID).CycleID)
	assert.Nil(t, e.Load(dec.ID).CycleID)
	assert.Zero(t, e.Count(`SELECT count(*) FROM item_scope_history`))
}

// Ruling F31: accepting into a cycle that has ended is 422 invalid_cycle.
func TestIntakeAcceptIntoEndedCycle422(t *testing.T) {
	e := newEnvAt(t, "BIL", cycleNow)
	ended := e.cycleIn(e.P.ID, "Sprint 1", "2026-12-01", "2026-12-14")
	d := e.intakeItem("Minta laporan")
	rec := e.accept(d.ID, map[string]any{"status_id": e.Status("unstarted"), "cycle_id": ended}, "cm-ended")
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, apiErr{"invalid_cycle", "Siklus tidak valid."}, errOf(t, rec))
	assert.Equal(t, "pending", *e.intakeState(d.ID))
	assert.Equal(t, d.Version, e.Load(d.ID).Version)
}

// AcceptInput.Today is required with a cycle: a zero Today never reads as
// "no cycle has ended" (it is an internal error, nothing changes).
func TestAcceptIntoCycleWithoutTodayIsRefused(t *testing.T) {
	e := newEnvAt(t, "BIL", cycleNow)
	ended := e.cycleIn(e.P.ID, "Sprint 1", "2026-12-01", "2026-12-14")
	d := e.intakeItem("Minta laporan")
	err := db.WithTx(context.Background(), e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		_, err := e.WF.AcceptIntake(ctx, tx, workflow.AcceptInput{
			ItemID: d.ID, StatusID: e.Status("unstarted"), CycleID: &ended,
			Actor: items.Actor{UserID: &e.UID, Label: "Admin", Kind: "member"},
		})
		return err
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "without Today")
	assert.Equal(t, "pending", *e.intakeState(d.ID))
	assert.Equal(t, d.Version, e.Load(d.ID).Version)
}

// Ruling F32: an archived project is frozen; its snoozed requests come back
// only after a restore. The due list skips it and UnsnoozeDue re-checks
// under the project lock.
func TestUnsnoozeSkipsArchivedProject(t *testing.T) {
	clock := func() time.Time { return time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC) }
	e := newEnvAt(t, "BIL", clock)
	d := e.intakeItem("Tunda")
	sv := mustVersion(t, e.post(d.ID, "snooze", `{"until":"2026-12-15"}`, ""))
	e.Exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, e.P.ID)
	ctx := context.Background()
	now := time.Date(2026, 12, 15, 1, 0, 0, 0, time.UTC)

	n, err := intake.Unsnooze(ctx, e.Pool, e.WF, now)
	require.NoError(t, err)
	assert.Equal(t, 0, n)
	assert.Equal(t, "snoozed", *e.intakeState(d.ID))
	assert.Equal(t, sv.Version, e.Load(d.ID).Version)

	// Archived after the due list was read: the re-check under the lock.
	var ok bool
	require.NoError(t, db.WithTx(ctx, e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		ok, err = e.WF.UnsnoozeDue(ctx, tx, d.ID, wib.Today(now))
		return err
	}))
	assert.False(t, ok)
	assert.Equal(t, "snoozed", *e.intakeState(d.ID))

	e.Exec(`UPDATE projects SET archived_at = NULL WHERE id = $1`, e.P.ID)
	n, err = intake.Unsnooze(ctx, e.Pool, e.WF, now)
	require.NoError(t, err)
	assert.Equal(t, 1, n, "back after a restore")
}

// AppSec L2: a decline/reopen loop cannot mail-bomb a requester. At most 5
// "cancelled" emails reach one address in any 24 hours (any item, any
// project, case ignored); beyond it the decline still succeeds and the email
// is skipped. Another address is not affected.
func TestCancelledEmailThrottledPerRecipient(t *testing.T) {
	e := newEnv(t, "BIL")
	d := e.intakeItemWith("Minta laporan", "sari@kantor.id")
	other := e.intakeItemWith("Minta data", "SARI@kantor.id")
	for i := range 5 {
		mustVersion(t, e.post(d.ID, "decline", `{}`, "cm-dec-"+strconv.Itoa(i)))
		mustVersion(t, e.post(d.ID, "reopen", `{}`, "cm-re-"+strconv.Itoa(i)))
	}
	// The sixth: the same address on another item.
	mustVersion(t, e.post(other.ID, "decline", `{}`, "cm-dec-other"))
	assert.Equal(t, 5, e.Count(`SELECT count(*) FROM email_outbox WHERE kind='cancelled' AND to_email='sari@kantor.id'`))
	assert.Equal(t, "declined", *e.Load(other.ID).IntakeState, "the action itself succeeded")

	fresh := e.intakeItemWith("Lain", "budi@kantor.id")
	mustVersion(t, e.post(fresh.ID, "decline", `{}`, "cm-budi"))
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM email_outbox WHERE kind='cancelled' AND to_email='budi@kantor.id'`))

	// Emails older than 24 hours no longer count.
	e.Exec(`UPDATE email_outbox SET created_at = now() - interval '25 hours' WHERE to_email='sari@kantor.id'`)
	mustVersion(t, e.post(d.ID, "decline", `{}`, "cm-dec-late"))
	assert.Equal(t, 6, e.Count(`SELECT count(*) FROM email_outbox WHERE kind='cancelled' AND to_email='sari@kantor.id'`))
}

// AppSec L2 round 2: "+tag" addresses reach one inbox, so they share its
// cap: user+1@d, USER+2@d and user@d count together.
func TestCancelledEmailThrottleFoldsPlusTag(t *testing.T) {
	e := newEnv(t, "BIL")
	for i := range 6 {
		d := e.intakeItemWith("Minta "+strconv.Itoa(i), fmt.Sprintf("Sari+%d@Kantor.id", i))
		mustVersion(t, e.post(d.ID, "decline", `{}`, "cm-dec-"+strconv.Itoa(i)))
	}
	assert.Equal(t, 5, e.Count(`SELECT count(*) FROM email_outbox WHERE kind='cancelled'`))
	d := e.intakeItemWith("Polos", "sari@kantor.id")
	mustVersion(t, e.post(d.ID, "decline", `{}`, "cm-dec-plain"))
	assert.Equal(t, 5, e.Count(`SELECT count(*) FROM email_outbox WHERE kind='cancelled'`))
}

// AppSec L2 rounds 2-3: one member triggers at most 100 throttled requester
// emails ("cancelled" and "developer_reply" together) in 24 hours, whatever
// the recipients; another member is not affected. The actions succeed, and
// the skip is visible: a "Sistem" activity for a cancel, the comment's
// requester_email_status "skipped" for a reply.
func TestRequesterMailCappedPerActor(t *testing.T) {
	e := newEnv(t, "BIL")
	// 99 earlier emails of this member to 99 different inboxes.
	e.Exec(`INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, actor_user_id)
		SELECT gen_random_uuid(), CASE WHEN g % 2 = 0 THEN 'cancelled' ELSE 'developer_reply' END,
		       'lama' || g || '@kantor.id', 'old:' || g, 's', 'h', 't', $1
		FROM generate_series(1, 99) g`, e.UID)
	sent := e.intakeItemWith("Keseratus", "baru1@kantor.id")
	mustVersion(t, e.post(sent.ID, "decline", `{}`, "cm-dec-100"))
	skipped := e.intakeItemWith("Keseratus satu", "baru2@kantor.id")
	mustVersion(t, e.post(skipped.ID, "decline", `{}`, "cm-dec-101"))
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM email_outbox WHERE to_email='baru1@kantor.id'`))
	assert.Zero(t, e.Count(`SELECT count(*) FROM email_outbox WHERE to_email='baru2@kantor.id'`))
	assert.Equal(t, "declined", *e.Load(skipped.ID).IntakeState, "the action itself succeeded")
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='requester_email_skipped'
		AND actor_user_id IS NULL AND actor_label='Sistem' AND data->>'email_kind'='cancelled' AND data->>'reason'='daily_limit'`, skipped.ID))
	assert.Zero(t, e.Count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='requester_email_skipped'`, sent.ID))

	// A developer reply by the same member is skipped too; the comment is
	// saved and says so.
	it := e.CreateIn(e.P, `{"title":"Balasan","requester_email":"lain@kantor.id"}`)
	rec := e.Do("POST", "/api/items/"+it.ID.String()+"/comments", replyBody("Sudah kami cek"), e.C)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"requester_email_status":"skipped"`)
	assert.Zero(t, e.Count(`SELECT count(*) FROM email_outbox WHERE to_email='lain@kantor.id'`))
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM comments WHERE item_id=$1 AND to_requester AND requester_email_skipped`, it.ID))

	e.User("m@x.test", "Mira", "member")
	mc := e.Login("m@x.test")
	rec = e.Do("POST", "/api/items/"+it.ID.String()+"/comments", replyBody("Dari Mira"), mc)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	assert.NotContains(t, rec.Body.String(), "requester_email_status", "absent when sent (ruling F3)")
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM email_outbox WHERE to_email='lain@kantor.id'`))
}

// AppSec L2 round 2: developer replies (free text to the requester) have the
// per-inbox cap too: the sixth reply in 24 hours is saved, its email skipped.
func TestDeveloperReplyThrottledPerRecipient(t *testing.T) {
	e := newEnv(t, "BIL")
	it := e.CreateIn(e.P, `{"title":"Balasan","requester_email":"sari@kantor.id"}`)
	other := e.CreateIn(e.P, `{"title":"Lain","requester_email":"Sari+2@kantor.id"}`)
	for i := range 6 {
		id := it.ID
		if i == 5 {
			id = other.ID // the same inbox through another item
		}
		rec := e.Do("POST", "/api/items/"+id.String()+"/comments", replyBody("Balasan "+strconv.Itoa(i)), e.C)
		require.Equal(t, 201, rec.Code, rec.Body.String())
	}
	assert.Equal(t, 5, e.Count(`SELECT count(*) FROM email_outbox WHERE kind='developer_reply'`))
	assert.Equal(t, 6, e.Count(`SELECT count(*) FROM comments WHERE to_requester`))
	// The skipped one says so in the comment list, the activity and the
	// comment.created event; the sent ones carry no status key.
	rec := e.Do("GET", "/api/items/"+other.ID.String(), "", e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var full struct {
		Comments []struct {
			RequesterEmailStatus string `json:"requester_email_status"`
		} `json:"comments"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &full))
	require.Len(t, full.Comments, 1)
	assert.Equal(t, "skipped", full.Comments[0].RequesterEmailStatus)
	rec = e.Do("GET", "/api/items/"+it.ID.String(), "", e.C)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.NotContains(t, rec.Body.String(), "requester_email_status")
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM activities WHERE kind='comment_added' AND data->>'requester_email_status'='skipped'`))
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM project_events WHERE type='comment.created' AND payload->>'requester_email_status'='skipped'`))
	// Cancelled emails have their own count per inbox.
	assert.Equal(t, 200, e.Move(it.ID, e.Status("cancelled"), nil).Code)
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM email_outbox WHERE kind='cancelled'`))
}

func replyBody(text string) string {
	return fmt.Sprintf(`{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":%q}]}]},"to_requester":true}`, text)
}
