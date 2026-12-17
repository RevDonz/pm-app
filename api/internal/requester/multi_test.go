package requester_test

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/items"
	"pmapp/internal/jobs"
	"pmapp/internal/mail"
	"pmapp/internal/workflow"
)

// The round of a task with several requesters: every one confirms, any
// rejection ends it, the shared conversation, and the list edits mid-round.

const (
	sari = "sari@kantor.id"
	budi = "budi@kantor.id"
	dewi = "dewi@kantor.id"
)

type mview struct {
	StatusCategory string `json:"status_category"`
	Confirmation   *struct {
		ID           uuid.UUID `json:"id"`
		Status       string    `json:"status"`
		Confirmed    int       `json:"confirmed"`
		Total        int       `json:"total"`
		YouConfirmed bool      `json:"you_confirmed"`
	} `json:"confirmation"`
	Thread []struct {
		Kind       string `json:"kind"`
		Mine       bool   `json:"mine"`
		AuthorName string `json:"author_name"`
		BodyText   string `json:"body_text"`
	} `json:"thread"`
	CanReply bool `json:"can_reply"`
}

func (e *env) mview(raw string) mview {
	e.t.Helper()
	rec := e.get(raw)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var v mview
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &v))
	return v
}

func reqList(emails ...string) string {
	out := "["
	for i, em := range emails {
		if i > 0 {
			out += ","
		}
		out += fmt.Sprintf(`{"name":%q,"email":%q}`, em[:len(em)-len("@kantor.id")], em)
	}
	return out + "]"
}

// tokenOf is the link of the latest requester email to address.
func (e *env) tokenOf(itemID uuid.UUID, address string) string {
	e.t.Helper()
	var text string
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT text FROM email_outbox WHERE item_id=$1 AND to_email=$2 AND kind IN ('awaiting_confirmation','developer_reply')
		 ORDER BY created_at DESC, id DESC LIMIT 1`, itemID, address).Scan(&text))
	m := linkRe.FindStringSubmatch(text)
	require.NotNil(e.t, m, "no link for %s", address)
	return m[1]
}

func (e *env) mails(itemID uuid.UUID, kind string) map[string]int {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(), `SELECT to_email::text FROM email_outbox WHERE item_id=$1 AND kind=$2`, itemID, kind)
	require.NoError(e.t, err)
	defer rows.Close()
	out := map[string]int{}
	for rows.Next() {
		var to string
		require.NoError(e.t, rows.Scan(&to))
		out[to]++
	}
	return out
}

// awaitingMulti creates a task with the given requesters and moves it to Done
// (routed to Menunggu Konfirmasi).
func (e *env) awaitingMulti(emails ...string) items.DTO {
	e.t.Helper()
	it := e.create(`{"title":"Laporan bulanan","requesters":` + reqList(emails...) + `}`)
	d := e.move(it.ID, e.status("done"), map[string]any{"completion_note": "Sudah diperbaiki"})
	require.Equal(e.t, "awaiting_confirmation", e.category(d.ID))
	return d
}

func (e *env) patch(id uuid.UUID, body string) (int, items.DTO, string) {
	e.t.Helper()
	rec := e.do("PATCH", "/api/items/"+id.String(), body, e.c)
	var d items.DTO
	if rec.Code == 200 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
		return rec.Code, d, ""
	}
	return rec.Code, d, errCode(e.t, rec)
}

func (e *env) confirm(raw string, cid uuid.UUID) mview {
	e.t.Helper()
	rec := e.post(raw, "confirm", map[string]any{"confirmation_id": cid})
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var v mview
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &v))
	return v
}

func (e *env) item(id uuid.UUID) items.DTO {
	e.t.Helper()
	rec := e.do("GET", "/api/items/"+id.String(), "", e.c)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var w struct {
		Item items.DTO `json:"item"`
	}
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &w))
	return w.Item
}

func (e *env) kinds(id uuid.UUID) []string {
	rows, err := e.pool.Query(context.Background(), `SELECT kind FROM activities WHERE item_id=$1 ORDER BY created_at, id`, id)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []string
	for rows.Next() {
		var k string
		require.NoError(e.t, rows.Scan(&k))
		out = append(out, k)
	}
	return out
}

func TestMultiAllMustConfirm(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi)
	assert.Equal(t, map[string]int{sari: 1, budi: 1}, e.mails(d.ID, "awaiting_confirmation"), "each requester gets their own email")
	a, b := e.tokenOf(d.ID, sari), e.tokenOf(d.ID, budi)
	require.NotEqual(t, a, b, "own link each")
	cid := d.Requester.Confirmation.ID
	assert.Equal(t, 2, d.Requester.Confirmation.Total)

	v := e.confirm(a, cid)
	assert.Equal(t, "awaiting_confirmation", v.StatusCategory, "one of two is not enough")
	assert.True(t, v.Confirmation.YouConfirmed)
	assert.Equal(t, 1, v.Confirmation.Confirmed)
	assert.Equal(t, "pending", v.Confirmation.Status)
	assert.Equal(t, "awaiting_confirmation", e.category(d.ID))
	again := e.confirm(a, cid) // double click: nothing more
	assert.Equal(t, 1, again.Confirmation.Confirmed)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM confirmation_acks WHERE confirmation_id=$1`, cid))

	got := e.item(d.ID)
	assert.True(t, got.Requesters[0].Confirmed)
	assert.False(t, got.Requesters[1].Confirmed)
	assert.Equal(t, 1, got.Requester.Confirmation.Confirmed)
	assert.False(t, e.mview(b).Confirmation.YouConfirmed)

	// Someone who already confirmed cannot reject afterwards.
	rec := e.post(a, "reject", map[string]any{"confirmation_id": cid, "comment": "salah"})
	assert.Equal(t, 200, rec.Code)
	assert.Equal(t, "awaiting_confirmation", e.category(d.ID))

	v = e.confirm(b, cid)
	assert.Equal(t, "done", v.StatusCategory)
	assert.Equal(t, "confirmed", v.Confirmation.Status)
	assert.Equal(t, 2, v.Confirmation.Confirmed)
	assert.Equal(t, "done", e.mview(a).StatusCategory, "the other link shows the outcome")
	assert.Contains(t, e.kinds(d.ID), "confirmation_acknowledged")
	assert.Contains(t, e.kinds(d.ID), "confirmation_confirmed")
}

func TestMultiOneRejectionEndsTheRound(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi, dewi)
	cid := d.Requester.Confirmation.ID
	e.confirm(e.tokenOf(d.ID, sari), cid)

	rec := e.post(e.tokenOf(d.ID, budi), "reject", map[string]any{"confirmation_id": cid, "comment": "Belum sesuai"})
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "unstarted", e.category(d.ID), "no assignee: back to To Do")
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM confirmations WHERE id=$1 AND status='rejected'`, cid))

	// The third requester arrives late: the round is over, nothing moves.
	v := e.mview(e.tokenOf(d.ID, dewi))
	assert.Equal(t, "rejected", v.Confirmation.Status)
	assert.Equal(t, "unstarted", v.StatusCategory)
	e.confirm(e.tokenOf(d.ID, dewi), cid)
	assert.Equal(t, "unstarted", e.category(d.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM comments WHERE item_id=$1 AND kind='requester' AND requester_name='budi' AND body_text='Belum sesuai'`, d.ID))
}

func TestMultiRejectGoesToInProgressWithAssignee(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi)
	e.exec(`INSERT INTO work_item_assignees (item_id, user_id) VALUES ($1,$2)`, d.ID, e.uid)
	rec := e.post(e.tokenOf(d.ID, sari), "reject", map[string]any{"confirmation_id": d.Requester.Confirmation.ID, "comment": "Belum"})
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "started", e.category(d.ID))
}

func TestMultiExpiryClosesWithMissingAnswers(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi, dewi)
	e.confirm(e.tokenOf(d.ID, sari), d.Requester.Confirmation.ID)
	wf := workflow.New(mail.NewRenderer("pm-app", baseURL), baseURL, nil)
	n, err := jobs.ExpireDue(context.Background(), e.pool, wf, time.Now().Add(8*24*time.Hour))
	require.NoError(t, err)
	assert.Equal(t, 1, n)
	assert.Equal(t, "done", e.category(d.ID))
	var raw []byte
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT data FROM activities WHERE item_id=$1 AND kind='confirmation_expired'`, d.ID).Scan(&raw))
	var data map[string]any
	require.NoError(t, json.Unmarshal(raw, &data))
	assert.Contains(t, data["reason"], "belum semua pemohon menjawab")
	assert.EqualValues(t, 1, data["confirmed"])
	assert.EqualValues(t, 3, data["total"])
}

func TestMultiAddRequesterMidRound(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi)
	cid := d.Requester.Confirmation.ID
	e.confirm(e.tokenOf(d.ID, sari), cid)

	code, got, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, budi, dewi)+`}`)
	require.Equal(t, 200, code)
	assert.Len(t, got.Requesters, 3)
	assert.Equal(t, map[string]int{sari: 1, budi: 1, dewi: 1}, e.mails(d.ID, "awaiting_confirmation"), "only the newcomer is mailed")
	assert.Equal(t, 3, got.Requester.Confirmation.Total)
	assert.Equal(t, cid, got.Requester.Confirmation.ID, "same round")

	e.confirm(e.tokenOf(d.ID, budi), cid)
	assert.Equal(t, "awaiting_confirmation", e.category(d.ID), "the newcomer is needed")
	v := e.confirm(e.tokenOf(d.ID, dewi), cid)
	assert.Equal(t, "done", v.StatusCategory)
	assert.Contains(t, e.kinds(d.ID), "requester_added")
}

func TestMultiRemoveRequesterMidRound(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi, dewi)
	cid := d.Requester.Confirmation.ID
	e.confirm(e.tokenOf(d.ID, sari), cid)
	e.confirm(e.tokenOf(d.ID, dewi), cid)
	oldLink := e.tokenOf(d.ID, budi)

	// The last one still unanswered leaves: the round resolves, the task is done.
	code, got, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, dewi)+`}`)
	require.Equal(t, 200, code)
	assert.Equal(t, "done", e.category(d.ID))
	assert.Len(t, got.Requesters, 2)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM confirmations WHERE id=$1 AND status='confirmed'`, cid))
	assert.Equal(t, 404, e.get(oldLink).Code, "the removed person's link is revoked")
	assert.Contains(t, e.kinds(d.ID), "requester_removed")
}

func TestMultiRemoveOneKeepsRoundWhenOthersWait(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi, dewi)
	cid := d.Requester.Confirmation.ID
	e.confirm(e.tokenOf(d.ID, sari), cid)
	code, _, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, budi)+`}`)
	require.Equal(t, 200, code)
	assert.Equal(t, "awaiting_confirmation", e.category(d.ID))
	assert.Equal(t, 2, e.item(d.ID).Requester.Confirmation.Total)
	// A removed person's earlier answer is dropped with them, and does not come back.
	code, _, _ = e.patch(d.ID, `{"requesters":`+reqList(budi)+`}`)
	require.Equal(t, 200, code)
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM confirmation_acks WHERE confirmation_id=$1`, cid))
	assert.Equal(t, "awaiting_confirmation", e.category(d.ID))
	assert.Equal(t, 1, e.item(d.ID).Requester.Confirmation.Total)
	assert.Equal(t, budi, e.item(d.ID).Requester.Email)
}

func TestMultiCannotRemoveLastWhileAwaiting(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi)
	code, _, ec := e.patch(d.ID, `{"requesters":[]}`)
	assert.Equal(t, 422, code)
	assert.Equal(t, "requester_required", ec)
	code, _, ec = e.patch(d.ID, `{"requester_email":""}`)
	assert.Equal(t, 200, code, "the old field clears only the first requester")
	assert.Equal(t, "", ec)
	code, _, ec = e.patch(d.ID, `{"requester_email":""}`)
	assert.Equal(t, 422, code)
	assert.Equal(t, "requester_required", ec)
}

func TestMultiReplacingEveryoneStartsANewRound(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari)
	code, got, _ := e.patch(d.ID, `{"requester_email":"baru@kantor.id"}`)
	require.Equal(t, 200, code)
	assert.Equal(t, 2, int(got.Requester.Confirmation.Round), "nobody of the old list is left: a new round")
	assert.Equal(t, "baru@kantor.id", got.Requester.Email)
	assert.Equal(t, 1, e.mails(d.ID, "awaiting_confirmation")["baru@kantor.id"])
	assert.Equal(t, 404, e.get(e.tokenOf(d.ID, sari)).Code, "the old address' link is revoked")
}

func TestMultiSharedConversation(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi)
	a, b := e.tokenOf(d.ID, sari), e.tokenOf(d.ID, budi)
	comment := func(text string) {
		body := fmt.Sprintf(`{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":%q}]}]},"to_requester":true}`, text)
		rec := e.do("POST", "/api/items/"+d.ID.String()+"/comments", body, e.c)
		require.Equal(t, 201, rec.Code, rec.Body.String())
	}
	comment("Mohon dicek")
	mails := e.mails(d.ID, "developer_reply")
	assert.Equal(t, map[string]int{sari: 1, budi: 1}, mails, "a reply reaches everybody")
	assert.NotEqual(t, e.tokenOf(d.ID, sari), a, "a fresh link each")
	rec := e.post(b, "reply", map[string]any{"comment": "Siap, saya cek"})
	require.Equal(t, 200, rec.Code, rec.Body.String())
	e.exec(`UPDATE comments SET created_at = created_at + interval '1 second' WHERE kind='requester'`)

	va := e.mview(e.tokenOf(d.ID, sari))
	require.Len(t, va.Thread, 2)
	assert.Equal(t, "Tim developer", va.Thread[0].AuthorName)
	assert.Equal(t, "budi", va.Thread[1].AuthorName, "a requester sees the other one's comment, by name")
	assert.False(t, va.Thread[1].Mine)
	vb := e.mview(b)
	assert.True(t, vb.Thread[1].Mine)
	assert.Len(t, e.item(d.ID).Requesters, 2)
}

func TestMultiReplyThrottleSkipsOneRecipient(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi)
	for i := range workflow.MaxRequesterMailPerRecipient {
		e.exec(`INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, status) VALUES ($1,'developer_reply',$2,$3,'s','h','t','sent')`,
			uuid.New(), budi, fmt.Sprintf("old:%d", i))
	}
	body := `{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Halo"}]}]},"to_requester":true}`
	rec := e.do("POST", "/api/items/"+d.ID.String()+"/comments", body, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"requester_email_status":"skipped"`)
	assert.Equal(t, map[string]int{sari: 1}, e.mails(d.ID, "developer_reply"), "only Budi is skipped")
}

func TestMultiCancelledReachesEveryone(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"Batal","requesters":` + reqList(sari, budi) + `}`)
	e.move(it.ID, e.status("cancelled"), nil)
	assert.Equal(t, map[string]int{sari: 1, budi: 1}, e.mails(it.ID, "cancelled"))
}

func TestMultiLimitsAndValidation(t *testing.T) {
	e := newEnv(t)
	var many []string
	for i := range 11 {
		many = append(many, fmt.Sprintf("p%d@kantor.id", i))
	}
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/items", `{"title":"x","requesters":`+reqList(many...)+`}`, e.c)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "too_many_requesters", errCode(t, rec))
	ten := e.create(`{"title":"x","requesters":` + reqList(many[:10]...) + `}`)
	assert.Len(t, ten.Requesters, 10)
	code, _, ec := e.patch(ten.ID, `{"requesters":`+reqList(many...)+`}`)
	assert.Equal(t, 422, code)
	assert.Equal(t, "too_many_requesters", ec)

	one := e.create(`{"title":"y"}`)
	code, _, ec = e.patch(one.ID, `{"requesters":[{"name":"A","email":"a@kantor.id"},{"name":"B","email":"A@Kantor.id"}]}`)
	assert.Equal(t, 422, code)
	assert.Equal(t, "duplicate_requester", ec)
	code, _, ec = e.patch(one.ID, `{"requesters":[{"name":"A","email":"bukan-email"}]}`)
	assert.Equal(t, 422, code)
	assert.Equal(t, "invalid_requester_email", ec)
	code, _, ec = e.patch(one.ID, `{"requesters":`+reqList(sari)+`,"requester_email":"x@kantor.id"}`)
	assert.Equal(t, 422, code)
	assert.Equal(t, "requester_conflict", ec)
}

func TestMultiOldFieldsMirrorFirstRequester(t *testing.T) {
	e := newEnv(t)
	it := e.create(`{"title":"x","requester_name":"Sari","requester_email":"Sari@Kantor.id"}`)
	require.Len(t, it.Requesters, 1)
	assert.Equal(t, sari, it.Requesters[0].Email)
	code, got, _ := e.patch(it.ID, `{"requesters":`+reqList(budi, sari)+`}`)
	require.Equal(t, 200, code)
	assert.Equal(t, budi, got.Requester.Email, "requester is the first of the list")
	var mirrored string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT requester_email::text FROM work_items WHERE id=$1`, it.ID).Scan(&mirrored))
	assert.Equal(t, budi, mirrored, "work_items keeps mirroring the first requester for the previous image")
	code, got, _ = e.patch(it.ID, `{"requester_email":"baru@kantor.id"}`)
	require.Equal(t, 200, code)
	assert.Equal(t, []string{"baru@kantor.id", sari}, []string{got.Requesters[0].Email, got.Requesters[1].Email})
}

func TestMultiTokenAndIntakeRules(t *testing.T) {
	e := newEnv(t)
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/items", `{"title":"x","intake":true,"requesters":`+reqList(sari, budi)+`}`, e.c)
	assert.Equal(t, 422, rec.Code)
	assert.Equal(t, "intake_single_requester", errCode(t, rec))
	in := e.do("POST", "/api/projects/"+e.pid.String()+"/items", `{"title":"x","intake":true,"requesters":`+reqList(sari)+`}`, e.c)
	require.Equal(t, 201, in.Code, in.Body.String())
	var d items.DTO
	require.NoError(t, json.Unmarshal(in.Body.Bytes(), &d))
	code, _, ec := e.patch(d.ID, `{"requesters":`+reqList(sari, budi)+`}`)
	assert.Equal(t, 422, code)
	assert.Equal(t, "intake_single_requester", ec)
}

func TestMultiRemoveThenAddAgainGetsAWorkingLink(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi)
	cid := d.Requester.Confirmation.ID
	old := e.tokenOf(d.ID, budi)
	code, _, _ := e.patch(d.ID, `{"requesters":`+reqList(sari)+`}`)
	require.Equal(t, 200, code)
	assert.Equal(t, 404, e.get(old).Code)
	code, _, _ = e.patch(d.ID, `{"requesters":`+reqList(sari, budi)+`}`)
	require.Equal(t, 200, code)
	fresh := e.tokenOf(d.ID, budi)
	assert.NotEqual(t, old, fresh, "a new mail with a new link")
	assert.Equal(t, 2, e.mails(d.ID, "awaiting_confirmation")[budi])
	assert.Equal(t, 200, e.get(fresh).Code)
	e.confirm(e.tokenOf(d.ID, sari), cid)
	assert.Equal(t, "done", e.confirm(fresh, cid).StatusCategory)
}
