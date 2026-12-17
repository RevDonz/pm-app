package workflow_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/items"
	"pmapp/internal/mail"
	"pmapp/internal/rank"
	"pmapp/internal/testutil"
	"pmapp/internal/token"
	"pmapp/internal/workflow"
)

var (
	requester = items.Actor{Kind: "requester", Label: "Sari"}
	system    = items.Actor{Kind: "system", Label: "Sistem"}
)

// awaiting creates an item with a requester and moves it to Done, which
// routes it to Menunggu Konfirmasi.
func (e *env) awaiting(extra string) items.DTO {
	e.t.Helper()
	it := e.create(`{"title":"Laporan","requester_email":"sari@kantor.id"` + extra + `}`)
	d := e.mustMove(it.ID, e.status("done"), map[string]any{"completion_note": "Sudah diperbaiki"})
	require.Equal(e.t, "awaiting_confirmation", e.category(d.StatusID))
	return d
}

func (e *env) completionNote(id uuid.UUID) *string {
	e.t.Helper()
	var n *string
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT completion_note FROM work_items WHERE id=$1`, id).Scan(&n))
	return n
}

// assertNoRawToken checks that raw never reaches events, activity or the DTO.
func (e *env) assertNoRawToken(raw string, itemID uuid.UUID, bodies ...string) {
	e.t.Helper()
	for _, ev := range e.events() {
		assert.NotContains(e.t, string(ev.Payload), raw, "event %s leaks the raw token", ev.Type)
	}
	assert.Equal(e.t, 0, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND data::text LIKE '%'||$2||'%'`, itemID, raw))
	dto, _ := json.Marshal(e.load(itemID))
	assert.NotContains(e.t, string(dto), raw)
	for _, b := range bodies {
		assert.NotContains(e.t, b, raw)
	}
}

func TestMoveToDoneWithRequesterGoesToAwaitingAndEmails(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"Laporan","requester_name":"Sari","requester_email":"sari@kantor.id"}`)
	rec, d := e.move(it.ID, e.status("done"), map[string]any{"completion_note": "  Sudah diperbaiki  "}, "X-Client-Mutation-Id", "m-1")
	require.Equal(t, 200, rec.Code, rec.Body.String())

	assert.Equal(t, "awaiting_confirmation", e.category(d.StatusID))
	assert.Equal(t, it.Version+1, d.Version)
	require.NotNil(t, d.Requester)
	require.NotNil(t, d.Requester.Confirmation)
	conf := d.Requester.Confirmation
	assert.Equal(t, "pending", conf.Status)
	assert.Equal(t, int32(1), conf.Round)
	require.NotNil(t, conf.Note)
	assert.Equal(t, "Sudah diperbaiki", *conf.Note)
	assert.WithinDuration(t, time.Now().Add(7*24*time.Hour), conf.ExpiresAt, time.Minute)
	require.NotNil(t, e.completionNote(it.ID))
	assert.Equal(t, "Sudah diperbaiki", *e.completionNote(it.ID))

	ob := e.outbox(it.ID)
	require.Len(t, ob, 1)
	assert.Equal(t, "awaiting_confirmation", ob[0].Kind)
	assert.Equal(t, "sari@kantor.id", ob[0].To)
	assert.Equal(t, "confirmation:"+conf.ID.String()+":awaiting:sari@kantor.id", ob[0].DedupeKey)
	require.NotNil(t, d.Requester.LastEmail)
	assert.Equal(t, ob[0].ID, d.Requester.LastEmail.OutboxID)

	// The email carries a fresh link whose hash is stored for the current email.
	raw := rawToken(t, ob[0].Text)
	assert.Contains(t, ob[0].HTML, baseURL+"/r/"+raw)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM requester_links WHERE item_id=$1 AND email='sari@kantor.id' AND token_hash=$2 AND revoked_at IS NULL`,
		it.ID, token.Hash(raw)))
	e.assertNoRawToken(raw, it.ID, rec.Body.String())

	acts := e.activities(it.ID)
	assert.Equal(t, []string{"created", "status_changed", "confirmation_sent"}, kinds(acts))
	sc := findActivity(acts, "status_changed")
	assert.Equal(t, "awaiting_confirmation", sc.Data["to"].(map[string]any)["category"])
	assert.Equal(t, "unstarted", sc.Data["from"].(map[string]any)["category"])

	upd := ofType(e.events(), "item.updated")
	require.Len(t, upd, 1)
	assert.Equal(t, d.Version, upd[0].Version)
	assert.Equal(t, "m-1", upd[0].ClientMutationID)
	var payload items.DTO
	require.NoError(t, json.Unmarshal(upd[0].Payload, &payload))
	assert.Equal(t, d.StatusID, payload.StatusID)
	assert.Equal(t, ob[0].ID, payload.Requester.LastEmail.OutboxID, "event carries the queued email")
}

func TestMoveToDoneWithoutRequesterIsDone(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"Tanpa pemohon"}`)
	d := e.mustMove(it.ID, e.status("done"), nil)
	assert.Equal(t, e.status("done"), d.StatusID)
	assert.Nil(t, d.Requester)
	assert.Empty(t, e.outbox(it.ID))
	assert.Empty(t, e.confirmations(it.ID))
	assert.Equal(t, []string{"created", "status_changed"}, kinds(e.activities(it.ID)))
	assert.Greater(t, d.SortKey, it.SortKey, "a column change without sort_key appends after the max")
}

func TestMoveToAwaitingWithoutRequester422(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"Tanpa pemohon"}`)
	rec, _ := e.move(it.ID, e.status("awaiting_confirmation"), nil)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, "requester_required", errCode(t, rec))
	assert.Contains(t, rec.Body.String(), "Task ini perlu email pemohon. Isi email pemohon dulu.")
	assert.Equal(t, it.StatusID, e.load(it.ID).StatusID)
	assert.Empty(t, ofType(e.events(), "item.updated"))
}

func TestCloseWithoutConfirmationRequiresReason(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	for _, reason := range []string{"", "   \n "} {
		rec, _ := e.move(d.ID, e.status("done"), map[string]any{"close_without_confirmation_reason": reason})
		require.Equal(t, 422, rec.Code, rec.Body.String())
		assert.Equal(t, "reason_required", errCode(t, rec))
	}
	assert.Equal(t, d.StatusID, e.load(d.ID).StatusID)
}

func TestCloseWithoutConfirmationCancelsPending(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	// The reason closes to Done whatever column was dropped on.
	got := e.mustMove(d.ID, e.status("started"), map[string]any{"close_without_confirmation_reason": "  Pemohon sudah konfirmasi lewat telepon "})
	assert.Equal(t, e.status("done"), got.StatusID)
	cs := e.confirmations(d.ID)
	require.Len(t, cs, 1)
	assert.Equal(t, "cancelled", cs[0].Status)
	assert.Len(t, e.outbox(d.ID), 1, "no email on close without confirmation")
	a := findActivity(e.activities(d.ID), "closed_without_confirmation")
	require.NotNil(t, a)
	assert.Equal(t, "Pemohon sudah konfirmasi lewat telepon", a.Data["reason"])
	require.NotNil(t, a.ActorLabel)
	assert.Equal(t, "Admin", *a.ActorLabel)
}

func TestAwaitingToDoneWithoutReason422(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	rec, _ := e.move(d.ID, e.status("done"), nil)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, "confirmation_pending", errCode(t, rec))
	assert.Contains(t, rec.Body.String(), "Tutup tanpa konfirmasi")
	assert.Len(t, e.confirmations(d.ID), 1)
	assert.Len(t, e.outbox(d.ID), 1)
}

func TestManualLeaveAwaitingCancelsConfirmationNoEmail(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	got := e.mustMove(d.ID, e.status("started"), nil)
	assert.Equal(t, e.status("started"), got.StatusID)
	cs := e.confirmations(d.ID)
	require.Len(t, cs, 1)
	assert.Equal(t, "cancelled", cs[0].Status)
	require.NotNil(t, got.Requester.Confirmation)
	assert.Equal(t, "cancelled", got.Requester.Confirmation.Status)
	assert.Len(t, e.outbox(d.ID), 1, "leaving awaiting sends no email")
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM requester_links WHERE item_id=$1 AND revoked_at IS NULL`, d.ID),
		"the link stays valid for replies")
}

func TestCancelNotifiesRequesterByDefaultAndCanOptOut(t *testing.T) {
	e := newEnv(t)
	a := e.create(`{"title":"A","requester_name":"Sari","requester_email":"sari@kantor.id"}`)
	b := e.create(`{"title":"B","requester_email":"budi@kantor.id"}`)
	c := e.create(`{"title":"C"}`)

	ga := e.mustMove(a.ID, e.status("cancelled"), nil)
	ob := e.outbox(a.ID)
	require.Len(t, ob, 1)
	assert.Equal(t, "cancelled", ob[0].Kind)
	assert.Equal(t, "sari@kantor.id", ob[0].To)
	assert.Equal(t, "cancelled:"+a.ID.String()+":"+itoa(ga.Version)+":sari@kantor.id", ob[0].DedupeKey)
	assert.NotContains(t, ob[0].Text, "/r/", "a cancelled email carries no link")
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM requester_links WHERE item_id=$1`, a.ID))
	assert.Equal(t, "cancelled", ga.Requester.LastEmail.Kind)

	e.mustMove(b.ID, e.status("cancelled"), map[string]any{"notify_requester": false})
	assert.Empty(t, e.outbox(b.ID))

	e.mustMove(c.ID, e.status("cancelled"), nil)
	assert.Empty(t, e.outbox(c.ID))

	// From awaiting: the pending round is cancelled and the requester told.
	d := e.awaiting("")
	e.mustMove(d.ID, e.status("cancelled"), nil)
	assert.Equal(t, "cancelled", e.confirmations(d.ID)[0].Status)
	ob = e.outbox(d.ID)
	require.Len(t, ob, 2)
	assert.Equal(t, "cancelled", ob[1].Kind)
}

func itoa(v int64) string { return strconv.FormatInt(v, 10) }

func TestSameStatusReorderNoRoundNoEmail(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	before := len(e.events())

	// Moving within the awaiting column is a reorder, not a new round.
	key, err := rank.After(d.SortKey)
	require.NoError(t, err)
	got := e.mustMove(d.ID, e.status("awaiting_confirmation"), map[string]any{"sort_key": key})
	assert.Equal(t, key, got.SortKey)
	assert.Equal(t, d.Version+1, got.Version)
	assert.Len(t, e.confirmations(d.ID), 1)
	assert.Equal(t, "pending", e.confirmations(d.ID)[0].Status)
	assert.Len(t, e.outbox(d.ID), 1)
	assert.Equal(t, 1, countKind(e.activities(d.ID), "status_changed"))
	evs := e.events()[before:]
	require.Len(t, evs, 1)
	assert.Equal(t, "item.updated", evs[0].Type)
	assert.Equal(t, got.Version, evs[0].Version)

	// Nothing changes: same DTO, no event.
	again := e.mustMove(d.ID, e.status("awaiting_confirmation"), nil)
	assert.Equal(t, got.Version, again.Version)
	assert.Equal(t, key, again.SortKey)
	assert.Len(t, e.events(), before+1)

	// Plain column item: same-column reorder bumps without status_changed.
	it := e.create(`{"title":"x"}`)
	key2, err := rank.After(it.SortKey)
	require.NoError(t, err)
	r := e.mustMove(it.ID, it.StatusID, map[string]any{"sort_key": key2})
	assert.Equal(t, it.Version+1, r.Version)
	assert.Equal(t, 0, countKind(e.activities(it.ID), "status_changed"))
}

func TestDoneReorderWithRequesterStartsNoRoundNoEmail(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"Selesai","requester_email":"sari@kantor.id"}`)
	done := e.mustMove(it.ID, e.status("done"), map[string]any{"close_without_confirmation_reason": "Sudah dibahas"})
	require.Equal(t, "done", e.category(done.StatusID))
	rounds, mails := len(e.confirmations(it.ID)), len(e.outbox(it.ID))

	key, err := rank.After(done.SortKey)
	require.NoError(t, err)
	got := e.mustMove(it.ID, e.status("done"), map[string]any{"sort_key": key})
	assert.Equal(t, "done", e.category(got.StatusID))
	assert.Equal(t, key, got.SortKey)
	assert.Len(t, e.confirmations(it.ID), rounds, "no new confirmation round")
	assert.Len(t, e.outbox(it.ID), mails, "no email")

	// A close reason on a same-column drop is ignored too: still a plain reorder.
	again := e.mustMove(it.ID, e.status("done"), map[string]any{"sort_key": key, "close_without_confirmation_reason": "lagi"})
	assert.Equal(t, got.Version, again.Version)
	assert.Equal(t, "done", e.category(again.StatusID))
	assert.Len(t, e.outbox(it.ID), mails)
}

func TestCancelledReorderSendsNoCancelEmail(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"Batal","requester_email":"sari@kantor.id"}`)
	c := e.mustMove(it.ID, e.status("cancelled"), nil)
	mails := len(e.outbox(it.ID))
	require.Equal(t, 1, mails)

	key, err := rank.After(c.SortKey)
	require.NoError(t, err)
	got := e.mustMove(it.ID, e.status("cancelled"), map[string]any{"sort_key": key, "notify_requester": true})
	assert.Equal(t, "cancelled", e.category(got.StatusID))
	assert.Equal(t, key, got.SortKey)
	assert.Len(t, e.outbox(it.ID), mails, "no second cancel email")
}

func countKind(acts []activity, kind string) int {
	n := 0
	for _, a := range acts {
		if a.Kind == kind {
			n++
		}
	}
	return n
}

func TestReenterAwaitingCreatesNewRoundAndOldConfirmationStale(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	round1 := d.Requester.Confirmation.ID
	e.mustMove(d.ID, e.status("started"), nil)
	again := e.mustMove(d.ID, e.status("done"), map[string]any{"completion_note": "Coba lagi"})
	require.Equal(t, "awaiting_confirmation", e.category(again.StatusID))
	round2 := again.Requester.Confirmation.ID
	assert.NotEqual(t, round1, round2)
	assert.Equal(t, int32(2), again.Requester.Confirmation.Round)

	cs := e.confirmations(d.ID)
	require.Len(t, cs, 2)
	assert.Equal(t, "cancelled", cs[0].Status)
	assert.Equal(t, "pending", cs[1].Status)
	ob := e.outbox(d.ID)
	require.Len(t, ob, 2)
	assert.NotEqual(t, rawToken(t, ob[0].Text), rawToken(t, ob[1].Text), "every email mints a new link")
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM requester_links WHERE item_id=$1 AND revoked_at IS NULL`, d.ID),
		"older links stay valid")

	_, err := e.direct(workflow.MoveInput{ItemID: d.ID, ToStatusID: e.status("done"), Actor: requester, ExpectConfirmationID: &round1})
	assert.ErrorIs(t, err, workflow.ErrStale)
	assert.Equal(t, again.StatusID, e.load(d.ID).StatusID)

	got, err := e.direct(workflow.MoveInput{ItemID: d.ID, ToStatusID: e.status("done"), Actor: requester, ExpectConfirmationID: &round2})
	require.NoError(t, err)
	assert.Equal(t, e.status("done"), got.StatusID)
	assert.Equal(t, "confirmed", e.confirmations(d.ID)[1].Status)
	a := findActivity(e.activities(d.ID), "confirmation_confirmed")
	require.NotNil(t, a)
	assert.Equal(t, "Sari", *a.ActorLabel)
}

func TestRequesterRejectReturnsToStartedOrUnstarted(t *testing.T) {
	e := newEnv(t)
	withAssignee := e.awaiting(`,"assignee_ids":["` + e.uid.String() + `"]`)
	without := e.awaiting("")

	for _, tc := range []struct {
		item items.DTO
		want string
	}{{withAssignee, "started"}, {without, "unstarted"}} {
		cid := tc.item.Requester.Confirmation.ID
		// The requester path passes any started/unstarted status; Move applies the rule.
		got, err := e.direct(workflow.MoveInput{ItemID: tc.item.ID, ToStatusID: e.status("unstarted"), Actor: requester, ExpectConfirmationID: &cid})
		require.NoError(t, err)
		assert.Equal(t, e.status(tc.want), got.StatusID, tc.want)
		assert.Equal(t, "rejected", e.confirmations(tc.item.ID)[0].Status)
		assert.Equal(t, tc.item.Version+1, got.Version)
		acts := e.activities(tc.item.ID)
		assert.Equal(t, "confirmation_rejected", acts[len(acts)-1].Kind)
		assert.Len(t, e.outbox(tc.item.ID), 1, "a rejection sends no email")
	}
}

func TestSystemExpireClosesAsDone(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	cid := d.Requester.Confirmation.ID
	got, err := e.direct(workflow.MoveInput{ItemID: d.ID, ToStatusID: e.status("done"), Actor: system, ExpectConfirmationID: &cid})
	require.NoError(t, err)
	assert.Equal(t, e.status("done"), got.StatusID)
	assert.Equal(t, "expired", e.confirmations(d.ID)[0].Status)
	a := findActivity(e.activities(d.ID), "confirmation_expired")
	require.NotNil(t, a)
	assert.Equal(t, "Sistem", *a.ActorLabel)
	assert.Equal(t, "ditutup otomatis, tidak ada respons pemohon", a.Data["reason"])
	upd := ofType(e.events(), "item.updated")
	assert.Equal(t, got.Version, upd[len(upd)-1].Version)
	assert.Nil(t, upd[len(upd)-1].ActorUserID)
}

func TestStaleRequesterActionReturnsErrStale(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	cid := d.Requester.Confirmation.ID
	in := workflow.MoveInput{ItemID: d.ID, ToStatusID: e.status("done"), Actor: requester, ExpectConfirmationID: &cid}
	first, err := e.direct(in)
	require.NoError(t, err)
	evs := len(e.events())

	_, err = e.direct(in)
	assert.ErrorIs(t, err, workflow.ErrStale, "second confirm")
	_, err = e.direct(workflow.MoveInput{ItemID: d.ID, ToStatusID: e.status("done"), Actor: system, ExpectConfirmationID: &cid})
	assert.ErrorIs(t, err, workflow.ErrStale, "expire after confirm")
	unknown := uuid.Must(uuid.NewV7())
	_, err = e.direct(workflow.MoveInput{ItemID: d.ID, ToStatusID: e.status("done"), Actor: requester, ExpectConfirmationID: &unknown})
	assert.ErrorIs(t, err, workflow.ErrStale, "unknown confirmation")

	// A pending round of another item does not authorise this one.
	other := e.awaiting("")
	ocid := other.Requester.Confirmation.ID
	_, err = e.direct(workflow.MoveInput{ItemID: d.ID, ToStatusID: e.status("done"), Actor: requester, ExpectConfirmationID: &ocid})
	assert.ErrorIs(t, err, workflow.ErrStale, "confirmation of another item")
	assert.Equal(t, "pending", e.confirmations(other.ID)[0].Status)

	assert.Equal(t, first.Version, e.load(d.ID).Version)
	for _, ev := range e.events()[evs:] {
		assert.NotEqual(t, d.ID, ev.EntityID, "stale actions emit nothing for the item")
	}
}

func TestMoveValidation(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"x"}`)

	rec := e.do("POST", "/api/projects", `{"name":"Lain","key":"OTH"}`, e.c)
	require.Equal(t, 201, rec.Code)
	var other project
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &other))
	var foreign uuid.UUID
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT id FROM statuses WHERE project_id=$1 LIMIT 1`, other.ID).Scan(&foreign))

	rec, _ = e.move(it.ID, foreign, nil)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_status", errCode(t, rec))
	rec, _ = e.move(it.ID, uuid.Must(uuid.NewV7()), nil)
	assert.Equal(t, "invalid_status", errCode(t, rec))
	rec = e.do("POST", "/api/items/"+it.ID.String()+"/move", `{}`, e.c)
	assert.Equal(t, "invalid_status", errCode(t, rec))
	rec, _ = e.move(it.ID, e.status("started"), map[string]any{"sort_key": "!!"})
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, "invalid_sort_key", errCode(t, rec))

	require.Equal(t, 204, e.do("DELETE", "/api/items/"+it.ID.String(), "", e.c).Code)
	rec, _ = e.move(it.ID, e.status("started"), nil)
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "item_not_found", errCode(t, rec))
	assert.Contains(t, rec.Body.String(), "Task tidak ditemukan")
	_, err := e.direct(workflow.MoveInput{ItemID: it.ID, ToStatusID: e.status("started"), Actor: items.Actor{UserID: &e.uid, Label: "Admin", Kind: "member"}})
	assert.ErrorIs(t, err, workflow.ErrNotFound)

	// A private project hides the item from non-members.
	e.user("m@x.test", "Mia", "member")
	mc := e.login("m@x.test")
	rec = e.do("POST", "/api/projects", `{"name":"Rahasia","key":"SEC","is_private":true}`, e.c)
	require.Equal(t, 201, rec.Code)
	var sec project
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &sec))
	rec = e.do("POST", "/api/projects/"+sec.ID.String()+"/items", `{"title":"rahasia"}`, e.c)
	require.Equal(t, 201, rec.Code)
	var hidden items.DTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &hidden))
	rec = e.do("POST", "/api/items/"+hidden.ID.String()+"/move", `{"status_id":"`+hidden.StatusID.String()+`"}`, mc)
	require.Equal(t, 404, rec.Code)
	assert.Equal(t, "item_not_found", errCode(t, rec))
}

func TestRequesterEmailChangeOpensNewRoundWithNewLink(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	oldRaw := rawToken(t, e.outbox(d.ID)[0].Text)

	rec := e.do("PATCH", "/api/items/"+d.ID.String(), `{"requester_email":"Budi@Kantor.id"}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var got items.DTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))

	cs := e.confirmations(d.ID)
	require.Len(t, cs, 2)
	assert.Equal(t, "cancelled", cs[0].Status)
	assert.Equal(t, "pending", cs[1].Status)
	require.NotNil(t, cs[1].Note)
	assert.Equal(t, "Sudah diperbaiki", *cs[1].Note, "the new round keeps the note")
	assert.Equal(t, cs[1].ID, got.Requester.Confirmation.ID)

	ob := e.outbox(d.ID)
	require.Len(t, ob, 2)
	assert.Equal(t, "budi@kantor.id", ob[1].To)
	assert.Equal(t, "awaiting_confirmation", ob[1].Kind)
	assert.Equal(t, ob[1].ID, got.Requester.LastEmail.OutboxID)
	newRaw := rawToken(t, ob[1].Text)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM requester_links WHERE token_hash=$1 AND revoked_at IS NOT NULL`, token.Hash(oldRaw)),
		"old link revoked")
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM requester_links WHERE token_hash=$1 AND email='budi@kantor.id' AND revoked_at IS NULL`, token.Hash(newRaw)))
	assert.Equal(t, 2, countKind(e.activities(d.ID), "confirmation_sent"))

	upd := ofType(e.events(), "item.updated")
	last := upd[len(upd)-1]
	assert.Equal(t, got.Version, last.Version)
	e.assertNoRawToken(newRaw, d.ID, rec.Body.String())
	e.assertNoRawToken(oldRaw, d.ID)
}

func TestEmailStatusHookBumpsVersionAndLogsFailure(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	sender := &testutil.FakeSender{}
	w := mail.NewWorker(e.pool, sender, e.wf.EmailStatusHook())

	n, err := w.RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 1, n)
	got := e.load(d.ID)
	assert.Equal(t, d.Version+1, got.Version)
	assert.Equal(t, "sent", got.Requester.LastEmail.Status)
	upd := ofType(e.events(), "item.updated")
	assert.Equal(t, got.Version, upd[len(upd)-1].Version)
	var payload items.DTO
	require.NoError(t, json.Unmarshal(upd[len(upd)-1].Payload, &payload))
	assert.Equal(t, "sent", payload.Requester.LastEmail.Status)
	assert.Equal(t, 0, countKind(e.activities(d.ID), "email_failed"))

	// Last attempt fails: status failed, activity email_failed {kind,to}.
	ob := e.outbox(d.ID)[0]
	_, err = e.pool.Exec(context.Background(), `UPDATE email_outbox SET status='queued', attempts=7, next_attempt_at=now() WHERE id=$1`, ob.ID)
	require.NoError(t, err)
	sender.SetErr(errors.New("smtp down"))
	_, err = w.RunOnce(context.Background())
	require.NoError(t, err)
	failed := e.load(d.ID)
	assert.Equal(t, got.Version+1, failed.Version)
	assert.Equal(t, "failed", failed.Requester.LastEmail.Status)
	a := findActivity(e.activities(d.ID), "email_failed")
	require.NotNil(t, a)
	assert.Equal(t, "awaiting_confirmation", a.Data["kind"])
	assert.Equal(t, "sari@kantor.id", a.Data["to"])

	// Non-requester kinds, rows without an item and deleted items are ignored.
	hook := e.wf.EmailStatusHook()
	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		return hook(ctx, tx, uuid.Must(uuid.NewV7()), nil, "sent")
	}))
	require.Equal(t, 204, e.do("DELETE", "/api/items/"+d.ID.String(), "", e.c).Code)
	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		return hook(ctx, tx, ob.ID, &d.ID, "failed")
	}))
	assert.Equal(t, 1, countKind(e.activities(d.ID), "email_failed"))
}

func TestResendRequeuesLatestFailed(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	path := "/api/items/" + d.ID.String() + "/requester/resend"

	rec := e.do("POST", path, "", e.c)
	require.Equal(t, 409, rec.Code)
	assert.Equal(t, "nothing_to_resend", errCode(t, rec))

	ob := e.outbox(d.ID)[0]
	_, err := e.pool.Exec(context.Background(), `UPDATE email_outbox SET status='failed', attempts=8, last_error='x' WHERE id=$1`, ob.ID)
	require.NoError(t, err)
	rec = e.do("POST", path, "", e.c, "X-Client-Mutation-Id", "m-9")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var got items.DTO
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.Equal(t, d.Version+1, got.Version)
	assert.Equal(t, "queued", got.Requester.LastEmail.Status)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM email_outbox WHERE id=$1 AND status='queued' AND attempts=0`, ob.ID))
	upd := ofType(e.events(), "item.updated")
	assert.Equal(t, got.Version, upd[len(upd)-1].Version)
	assert.Equal(t, "m-9", upd[len(upd)-1].ClientMutationID)

	rec = e.do("POST", path, "", e.c)
	assert.Equal(t, 409, rec.Code)
}

func TestConcurrentMovesConverge(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"rebutan"}`)
	targets := []uuid.UUID{e.status("started"), e.status("review")}
	for round := 0; round < 5; round++ {
		before := len(ofType(e.events(), "item.updated"))
		var wg sync.WaitGroup
		codes := make([]int, 2)
		for i, to := range targets {
			wg.Add(1)
			go func() {
				defer wg.Done()
				rec, _ := e.move(it.ID, to, nil)
				codes[i] = rec.Code
			}()
		}
		wg.Wait()
		assert.Equal(t, []int{200, 200}, codes)

		upd := ofType(e.events(), "item.updated")[before:]
		require.Len(t, upd, 2, "both moves emit")
		assert.Less(t, upd[0].Version, upd[1].Version)
		assert.Less(t, upd[0].Seq, upd[1].Seq)
		var last items.DTO
		require.NoError(t, json.Unmarshal(upd[1].Payload, &last))
		final := e.load(it.ID)
		assert.Equal(t, final.StatusID, last.StatusID, "DB state equals the last event")
		assert.Equal(t, final.Version, last.Version)
		assert.Equal(t, final.SortKey, last.SortKey)
		// Reset to a third column so both moves change the status next round.
		e.mustMove(it.ID, e.status("unstarted"), nil)
	}
}

func TestSendDeveloperReplyMintsLinkWithoutRound(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"Laporan","requester_name":"Sari","requester_email":"sari@kantor.id"}`)
	commentID := uuid.Must(uuid.NewV7())
	_, err := e.pool.Exec(context.Background(),
		`INSERT INTO comments (id,item_id,kind,author_user_id,body_text,to_requester) VALUES ($1,$2,'member',$3,'Mohon kirim tangkapan layar',true)`,
		commentID, it.ID, e.uid)
	require.NoError(t, err)
	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		queued, skipped, err := e.wf.SendDeveloperReply(ctx, tx, e.load(it.ID), commentID)
		assert.Equal(t, 1, queued)
		assert.Zero(t, skipped)
		return err
	}))
	ob := e.outbox(it.ID)
	require.Len(t, ob, 1)
	assert.Equal(t, "developer_reply", ob[0].Kind)
	assert.Equal(t, "comment:"+commentID.String()+":sari@kantor.id", ob[0].DedupeKey)
	assert.Contains(t, ob[0].Text, "Mohon kirim tangkapan layar")
	raw := rawToken(t, ob[0].Text)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM requester_links WHERE item_id=$1 AND token_hash=$2 AND email='sari@kantor.id'`, it.ID, token.Hash(raw)))
	assert.Empty(t, e.confirmations(it.ID), "no confirmation round needed")
}

func TestResendIgnoresSupersededFailedEmail(t *testing.T) {
	for _, tc := range []struct {
		name  string
		later func(e *env, d items.DTO)
	}{
		{"new round", func(e *env, d items.DTO) {
			e.mustMove(d.ID, e.status("started"), nil)
			e.mustMove(d.ID, e.status("done"), nil)
		}},
		{"cancelled", func(e *env, d items.DTO) {
			e.mustMove(d.ID, e.status("cancelled"), nil)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			d := e.awaiting("")
			round1 := e.outbox(d.ID)[0]
			_, err := e.pool.Exec(context.Background(), `UPDATE email_outbox SET status='failed', attempts=8 WHERE id=$1`, round1.ID)
			require.NoError(t, err)
			tc.later(e, d)
			ob := e.outbox(d.ID)
			require.Len(t, ob, 2)
			// The later email is delivered; the failed round-1 email is superseded.
			_, err = e.pool.Exec(context.Background(), `UPDATE email_outbox SET status='sent', sent_at=now() WHERE id=$1`, ob[1].ID)
			require.NoError(t, err)
			version := e.load(d.ID).Version
			evs := len(e.events())

			rec := e.do("POST", "/api/items/"+d.ID.String()+"/requester/resend", "", e.c)
			require.Equal(t, 409, rec.Code, rec.Body.String())
			assert.Equal(t, "nothing_to_resend", errCode(t, rec))
			assert.Equal(t, 1, e.count(`SELECT count(*) FROM email_outbox WHERE id=$1 AND status='failed'`, round1.ID))
			assert.Equal(t, version, e.load(d.ID).Version)
			assert.Len(t, e.events(), evs)
		})
	}
}

func TestServerUsesInjectedWorkflow(t *testing.T) {
	// A distinct BaseURL shows which instance built the links.
	const other = "http://wf.example"
	e := newEnvWith(t, workflow.New(mail.NewRenderer("pm-app", other), other, nil))
	d := e.awaiting("")
	require.NotEqual(t, uuid.Nil, d.ID)
	assert.Contains(t, e.outbox(d.ID)[0].Text, other+"/r/", "move endpoint uses Deps.Workflow")

	rec := e.do("PATCH", "/api/items/"+d.ID.String(), `{"requester_email":"budi@kantor.id"}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	ob := e.outbox(d.ID)
	require.Len(t, ob, 2)
	assert.Contains(t, ob[1].Text, other+"/r/", "OnRequesterEmailChanged comes from the same instance")
}

func TestResendDoesNotWaitOnWorkerLockedRow(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	row := e.outbox(d.ID)[0]
	ctx := context.Background()
	_, err := e.pool.Exec(ctx, `UPDATE email_outbox SET status='sending' WHERE id=$1`, row.ID)
	require.NoError(t, err)

	// Simulate the worker's outcome tx: it holds the outbox row lock (and
	// would next take the project and item locks in EmailStatusHook).
	worker, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = worker.Rollback(ctx) }()
	_, err = worker.Exec(ctx, `UPDATE email_outbox SET attempts = attempts + 1 WHERE id=$1`, row.ID)
	require.NoError(t, err)

	rctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req := httptest.NewRequest("POST", "/api/items/"+d.ID.String()+"/requester/resend", nil).WithContext(rctx)
	req.Header.Set("Origin", baseURL)
	req.AddCookie(e.c)
	rec := httptest.NewRecorder()
	start := time.Now()
	e.h.ServeHTTP(rec, req)
	assert.Less(t, time.Since(start), 2*time.Second, "resend must not block on a row the worker holds")
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "nothing_to_resend", errCode(t, rec))

	// The worker can still take the project and item locks and commit.
	_, err = worker.Exec(ctx, `SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE`, e.p.ID)
	require.NoError(t, err)
	_, err = worker.Exec(ctx, `SELECT id FROM work_items WHERE id=$1 FOR UPDATE`, d.ID)
	require.NoError(t, err)
	require.NoError(t, worker.Commit(ctx))
}

// Deleting a task revokes its requester links; its unsent requester emails
// (which carry such a link) are cancelled in the same tx so none goes out.
func TestDeleteItemCancelsUnsentRequesterEmails(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	ctx := context.Background()
	_, err := e.pool.Exec(ctx, `
		INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, item_id, status, sent_at)
		VALUES (gen_random_uuid(), 'developer_reply', 'sari@kantor.id', 'k-sending', 's', 'h', 't', $1, 'sending', NULL),
		       (gen_random_uuid(), 'cancelled', 'sari@kantor.id', 'k-sent', 's', 'h', 't', $1, 'sent', now()),
		       (gen_random_uuid(), 'notification', 'a@x.test', 'k-notif', 's', 'h', 't', $1, 'queued', NULL)`, d.ID)
	require.NoError(t, err)

	require.Equal(t, 204, e.do("DELETE", "/api/items/"+d.ID.String(), "", e.c).Code)

	got := map[string]string{}
	rows, err := e.pool.Query(ctx, `SELECT kind, status, coalesce(last_error, '') FROM email_outbox WHERE item_id=$1`, d.ID)
	require.NoError(t, err)
	defer rows.Close()
	for rows.Next() {
		var kind, status, lastErr string
		require.NoError(t, rows.Scan(&kind, &status, &lastErr))
		got[kind] = status + "|" + lastErr
	}
	require.NoError(t, rows.Err())
	assert.Equal(t, map[string]string{
		"awaiting_confirmation": "failed|dibatalkan: task dihapus",
		"developer_reply":       "failed|dibatalkan: task dihapus",
		"cancelled":             "sent|",
		"notification":          "queued|",
	}, got)
}

type historyRow struct {
	From   *uuid.UUID
	To     uuid.UUID
	ToName string
	Actor  *uuid.UUID
	Source string
}

func (e *env) history(itemID uuid.UUID) []historyRow {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(), `
		SELECT from_status_id, to_status_id, to_status_name, actor_user_id, source
		FROM item_status_history WHERE item_id = $1 ORDER BY at, id`, itemID)
	require.NoError(e.t, err)
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (historyRow, error) {
		var h historyRow
		err := r.Scan(&h.From, &h.To, &h.ToName, &h.Actor, &h.Source)
		return h, err
	})
	require.NoError(e.t, err)
	return out
}

func ptr[T any](v T) *T { return &v }

func TestMoveWritesStatusHistory(t *testing.T) {
	e := newEnv(t)
	mover := e.user("m@x.test", "Mira", "member")
	mc := e.login("m@x.test")
	it := e.create(`{"title":"x"}`)
	todo, prog := e.status("unstarted"), e.status("started")

	b, _ := json.Marshal(map[string]any{"status_id": prog})
	rec := e.do("POST", "/api/items/"+it.ID.String()+"/move", string(b), mc)
	require.Equal(t, 200, rec.Code, rec.Body.String())

	assert.Equal(t, []historyRow{
		{From: nil, To: todo, ToName: "To Do", Actor: &e.uid, Source: "create"},
		{From: &todo, To: prog, ToName: "In Progress", Actor: &mover, Source: "move"},
	}, e.history(it.ID))
	var histAt, actAt time.Time
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT max(at) FROM item_status_history WHERE item_id=$1`, it.ID).Scan(&histAt))
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT created_at FROM activities WHERE item_id=$1 AND kind='status_changed'`, it.ID).Scan(&actAt))
	assert.True(t, histAt.Equal(actAt), "written in the status_changed transaction")

	// A rejected move writes nothing.
	n := len(e.history(it.ID))
	rec, _ = e.move(it.ID, e.status("awaiting_confirmation"), nil)
	require.Equal(t, 422, rec.Code)
	assert.Len(t, e.history(it.ID), n)
}

func TestRequesterAndSystemMovesWriteSource(t *testing.T) {
	e := newEnv(t)
	awaiting, done := e.status("awaiting_confirmation"), e.status("done")

	d := e.awaiting("")
	cid := d.Requester.Confirmation.ID
	_, err := e.direct(workflow.MoveInput{ItemID: d.ID, ToStatusID: done, Actor: requester, ExpectConfirmationID: &cid})
	require.NoError(t, err)
	h := e.history(d.ID)
	require.Len(t, h, 3)
	assert.Equal(t, historyRow{From: ptr(e.status("unstarted")), To: awaiting, ToName: "Menunggu Konfirmasi", Actor: &e.uid, Source: "move"}, h[1],
		"a member Done lands in awaiting")
	assert.Equal(t, historyRow{From: &awaiting, To: done, ToName: "Done", Actor: nil, Source: "requester"}, h[2])

	s := e.awaiting("")
	scid := s.Requester.Confirmation.ID
	_, err = e.direct(workflow.MoveInput{ItemID: s.ID, ToStatusID: done, Actor: system, ExpectConfirmationID: &scid})
	require.NoError(t, err)
	h = e.history(s.ID)
	require.Len(t, h, 3)
	assert.Equal(t, historyRow{From: &awaiting, To: done, ToName: "Done", Actor: nil, Source: "auto_close"}, h[2])

	// A requester reject is a requester transition too.
	r := e.awaiting("")
	rcid := r.Requester.Confirmation.ID
	_, err = e.direct(workflow.MoveInput{ItemID: r.ID, ToStatusID: e.status("unstarted"), Actor: requester, ExpectConfirmationID: &rcid})
	require.NoError(t, err)
	h = e.history(r.ID)
	require.Len(t, h, 3)
	assert.Equal(t, "requester", h[2].Source)
	assert.Equal(t, e.status("unstarted"), h[2].To)
}

func TestReorderWritesNoHistory(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"x"}`)
	key, err := rank.After(it.SortKey)
	require.NoError(t, err)
	got := e.mustMove(it.ID, it.StatusID, map[string]any{"sort_key": key})
	assert.Equal(t, it.Version+1, got.Version, "the reorder happened")
	e.mustMove(it.ID, it.StatusID, nil)
	h := e.history(it.ID)
	require.Len(t, h, 1)
	assert.Equal(t, "create", h[0].Source)
}

func TestResendRefusesRedactedFailedRow(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	ob := e.outbox(d.ID)[0]
	_, err := e.pool.Exec(context.Background(),
		`UPDATE email_outbox SET status='failed', attempts=8, last_error='x', html=$2, text=$2 WHERE id=$1`, ob.ID, mail.RedactedBody)
	require.NoError(t, err)
	rec := e.do("POST", "/api/items/"+d.ID.String()+"/requester/resend", "", e.c)
	require.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Equal(t, "nothing_to_resend", errCode(t, rec))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM email_outbox WHERE id=$1 AND status='failed'`, ob.ID))
}

// The redaction can land between the plain read of last_email and the lock:
// the body must be re-checked under the lock.
func TestResendRefusesRowRedactedWhileWaitingForLock(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	ob := e.outbox(d.ID)[0]
	ctx := context.Background()
	_, err := e.pool.Exec(ctx, `UPDATE email_outbox SET status='failed', attempts=8, last_error='x' WHERE id=$1`, ob.ID)
	require.NoError(t, err)

	holder, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	_, err = holder.Exec(ctx, `SELECT id FROM email_outbox WHERE id=$1 FOR UPDATE`, ob.ID)
	require.NoError(t, err)
	var holderPID int
	require.NoError(t, holder.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holderPID))

	done := make(chan int, 1)
	go func() {
		done <- e.do("POST", "/api/items/"+d.ID.String()+"/requester/resend", "", e.c).Code
	}()
	require.Eventually(t, func() bool {
		// Only a session of this test database that the holder blocks counts
		// (pg_locks is cluster-wide and transactionid locks carry no database).
		return e.count(`SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND pid <> pg_backend_pid() AND $1::int = ANY(pg_blocking_pids(pid))`, holderPID) > 0
	}, 5*time.Second, 20*time.Millisecond, "resend should be waiting on the holder's row lock")
	_, err = holder.Exec(ctx, `UPDATE email_outbox SET html=$2, text=$2 WHERE id=$1`, ob.ID, mail.RedactedBody)
	require.NoError(t, err)
	require.NoError(t, holder.Commit(ctx))

	require.Equal(t, 409, <-done)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM email_outbox WHERE id=$1 AND status='failed'`, ob.ID))
}

// seedItems inserts n plain tasks into status st straight in SQL (fast
// fixtures for the bulk tests) and returns their ids.
func (e *env) seedItems(n int, st uuid.UUID) []uuid.UUID {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(), `
		WITH s AS (UPDATE projects SET item_seq = item_seq + $2 WHERE id = $1 RETURNING item_seq)
		INSERT INTO work_items (id, project_id, number, type, title, status_id, sort_key, created_by)
		SELECT gen_random_uuid(), $1, s.item_seq - $2 + g, 'task', 'Seed ' || g, $3, 'm' || lpad(g::text, 6, '0'), $4
		FROM s, generate_series(1, $2::int) g
		RETURNING id`, e.p.ID, n, st, e.uid)
	require.NoError(e.t, err)
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	require.NoError(e.t, err)
	require.Len(e.t, ids, n)
	return ids
}

func (e *env) exec(q string, args ...any) {
	e.t.Helper()
	_, err := e.pool.Exec(context.Background(), q, args...)
	require.NoError(e.t, err)
}

func (e *env) lastSeq() int64 {
	e.t.Helper()
	evs := e.events()
	if len(evs) == 0 {
		return 0
	}
	return evs[len(evs)-1].Seq
}

func (e *env) eventsSince(seq int64) []events.Event {
	e.t.Helper()
	evs, err := events.LoadSince(context.Background(), e.pool, e.p.ID, seq, 100000)
	require.NoError(e.t, err)
	return evs
}

func (e *env) reassign(from, to uuid.UUID) int {
	e.t.Helper()
	admin := items.Actor{UserID: &e.uid, Label: "Admin", Kind: "member"}
	var moved int
	require.NoError(e.t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE`, e.p.ID); err != nil {
			return err
		}
		var err error
		moved, err = e.wf.ReassignStatus(ctx, tx, from, to, admin)
		return err
	}))
	return moved
}

func TestReassignBulkThreshold(t *testing.T) {
	e := newEnv(t)
	review, started := e.status("review"), e.status("started")
	ids := e.seedItems(items.BulkThreshold, review)
	seq := e.lastSeq()

	require.Equal(t, 100, e.reassign(review, started))
	evs := e.eventsSince(seq)
	assert.Len(t, ofType(evs, "item.updated"), 100)
	assert.Len(t, ofType(evs, "activity.created"), 100)
	assert.Empty(t, ofType(evs, "project.resync"))
	assert.Equal(t, 100, e.count(`SELECT count(*) FROM work_items WHERE id = ANY($1) AND status_id=$2 AND version=2`, ids, started))

	backlog := e.status("backlog")
	ids = e.seedItems(items.BulkThreshold+1, backlog)
	seq = e.lastSeq()
	require.Equal(t, 101, e.reassign(backlog, review))
	evs = e.eventsSince(seq)
	require.Len(t, evs, 1, "one project.resync and nothing per item")
	assert.Equal(t, "project.resync", evs[0].Type)
	assert.JSONEq(t, `{"reason":"status_deleted","items":101}`, string(evs[0].Payload))
	assert.Equal(t, &e.uid, evs[0].ActorUserID)
	assert.Equal(t, 101, e.count(`SELECT count(*) FROM work_items WHERE id = ANY($1) AND status_id=$2 AND version=2`, ids, review))
	assert.Equal(t, 101, e.count(`SELECT count(*) FROM item_status_history WHERE item_id = ANY($1) AND source='reassign'`, ids))
	assert.Equal(t, 101, e.count(`SELECT count(*) FROM activities WHERE item_id = ANY($1) AND kind='status_changed' AND data->>'reason'='status_deleted'`, ids))
}

func TestReassignRefusesBadTargets(t *testing.T) {
	e := newEnv(t)
	done := e.status("done")
	ids := e.seedItems(2, done)
	admin := items.Actor{UserID: &e.uid, Label: "Admin", Kind: "member"}
	other := e.do("POST", "/api/projects", `{"name":"Lain","key":"OTH"}`, e.c)
	require.Equal(t, 201, other.Code, other.Body.String())
	var op project
	require.NoError(t, json.Unmarshal(other.Body.Bytes(), &op))
	var foreignDone uuid.UUID
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT id FROM statuses WHERE project_id=$1 AND category='done'`, op.ID).Scan(&foreignDone))
	for name, to := range map[string]uuid.UUID{
		"itself": done, "another category": e.status("started"), "another project": foreignDone, "missing": uuid.Must(uuid.NewV7()),
	} {
		err := db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
			_, err := e.wf.ReassignStatus(ctx, tx, done, to, admin)
			return err
		})
		assert.Error(t, err, name)
	}
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM work_items WHERE id = ANY($1) AND status_id=$2 AND version=1`, ids, done))
}

func TestReassign2000ItemsTiming(t *testing.T) {
	e := newEnv(t)
	review := e.status("review")
	ids := e.seedItems(2000, review)
	e.exec(`UPDATE work_items SET deleted_at = now() WHERE id = ANY($1)`, ids[:100])
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id = ANY($1)`, ids[100:300])

	start := time.Now()
	rec := e.do("DELETE", "/api/statuses/"+review.String()+"?move_to="+e.status("started").String(), "", e.c)
	took := time.Since(start)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	t.Logf("DELETE /api/statuses/{id} reassigning 2000 items took %s", took)
	// A smoke bound, not a benchmark: generous so a loaded CI host (the
	// shared test Postgres runs every package at once) does not flake; the
	// log line is the measurement.
	assert.Less(t, took, 30*time.Second)
	assert.Equal(t, 2000, e.count(`SELECT count(*) FROM work_items WHERE id = ANY($1) AND status_id=$2`, ids, e.status("started")))
	assert.Equal(t, 2000, e.count(`SELECT count(*) FROM item_status_history WHERE item_id = ANY($1) AND source='reassign'`, ids))
	assert.Equal(t, 1900, e.count(`SELECT count(*) FROM activities WHERE item_id = ANY($1) AND kind='status_changed'`, ids))
	// The reassign moves status only: archived items stay archived, deleted
	// ones deleted.
	assert.Equal(t, 200, e.count(`SELECT count(*) FROM work_items WHERE id = ANY($1) AND archived_at IS NOT NULL`, ids[100:300]))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM work_items WHERE id = ANY($1) AND archived_at IS NOT NULL`, ids[300:]))
	assert.Equal(t, 100, e.count(`SELECT count(*) FROM work_items WHERE id = ANY($1) AND deleted_at IS NOT NULL`, ids[:100]))
}

// TestValidReassignTarget: the same category, or two open ones (ruling F7);
// awaiting_confirmation, done and cancelled only into themselves.
func TestValidReassignTarget(t *testing.T) {
	cats := []string{"backlog", "unstarted", "started", "review", "awaiting_confirmation", "done", "cancelled"}
	open := map[string]bool{"backlog": true, "unstarted": true, "started": true, "review": true}
	for _, from := range cats {
		for _, to := range cats {
			want := from == to || (open[from] && open[to])
			assert.Equal(t, want, workflow.ValidReassignTarget(from, to), "%s -> %s", from, to)
		}
	}
	assert.False(t, workflow.ValidReassignTarget("started", "bogus"))
	assert.False(t, workflow.ValidReassignTarget("bogus", "started"))
	assert.True(t, workflow.ValidReassignTarget("bogus", "bogus"), "same category is always allowed (the caller validates categories)")
}

func TestDeleteOneOfTwoDoneStatuses(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	raw := rawToken(t, e.outbox(d.ID)[0].Text)
	rec := e.do("POST", "/api/projects/"+e.p.ID.String()+"/statuses", `{"name":"Selesai Lama","category":"done","color":"#22c55e"}`, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var created struct {
		Status struct{ ID uuid.UUID } `json:"status"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &created))
	old := created.Status.ID
	closed := e.create(`{"title":"Sudah"}`)
	e.mustMove(closed.ID, e.status("done"), nil)

	rec = e.do("DELETE", "/api/statuses/"+e.status("done").String()+"?move_to="+old.String(), "", e.c)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	assert.Equal(t, old, e.load(closed.ID).StatusID)
	assert.Equal(t, old, e.status("done"), "the only done status left")

	b, _ := json.Marshal(map[string]any{"confirmation_id": d.Requester.Confirmation.ID})
	rec = e.do("POST", "/api/r/"+raw+"/confirm", string(b), nil)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, old, e.load(d.ID).StatusID, "the requester confirm lands in Selesai Lama")
	assert.Equal(t, "confirmed", e.confirmations(d.ID)[0].Status)
}

func TestOldTabMoveIntoDeletedStatus(t *testing.T) {
	e := newEnv(t)
	rec := e.do("POST", "/api/projects/"+e.p.ID.String()+"/statuses", `{"name":"QA","category":"review","color":"#8b5cf6"}`, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var created struct {
		Status struct{ ID uuid.UUID } `json:"status"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &created))
	it := e.create(`{"title":"x"}`)
	rec = e.do("DELETE", "/api/statuses/"+created.Status.ID.String(), "", e.c)
	require.Equal(t, 204, rec.Code, rec.Body.String())

	rec, _ = e.move(it.ID, created.Status.ID, nil)
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_status", errCode(t, rec))
	assert.Equal(t, it.Version, e.load(it.ID).Version)
}

func TestMoveToCategoryResolvesUnderLock(t *testing.T) {
	e := newEnv(t)
	d := e.awaiting("")
	cid := d.Requester.Confirmation.ID
	_, err := e.direct(workflow.MoveInput{ItemID: d.ID, ToCategory: "bogus", Actor: system, ExpectConfirmationID: &cid})
	require.Error(t, err)
	got, err := e.direct(workflow.MoveInput{ItemID: d.ID, ToCategory: "done", Actor: system, ExpectConfirmationID: &cid})
	require.NoError(t, err)
	assert.Equal(t, e.status("done"), got.StatusID)
	assert.Equal(t, "expired", e.confirmations(d.ID)[0].Status)
}
