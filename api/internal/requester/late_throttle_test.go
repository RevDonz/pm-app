package requester_test

import (
	"fmt"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/workflow"
)

// The throttle of the awaiting_confirmation email that joins a requester added
// to a round already pending (workflow.MaxLateAwaitingPerRecipient and
// MaxLateAwaitingPerActor), and the rule that a normal round is never skipped.

const (
	eka  = "eka@kantor.id"
	fani = "fani@kantor.id"
)

// seedAwaiting inserts n awaiting_confirmation rows to address, hoursAgo old;
// actor is the member recorded as having triggered them (nil: the system).
func (e *env) seedAwaiting(address string, n int, hoursAgo int, actor *uuid.UUID) {
	e.t.Helper()
	for range n {
		id := uuid.New()
		e.exec(`INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, status, actor_user_id, created_at)
			VALUES ($1,'awaiting_confirmation',$2,$3,'s','h','t','sent',$4, now() - make_interval(hours => $5))`,
			id, address, "seed:"+id.String(), actor, hoursAgo)
	}
}

func (e *env) skippedActivities(itemID uuid.UUID) int {
	return e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='requester_email_skipped'
		AND actor_user_id IS NULL AND actor_label='Sistem' AND data->>'email_kind'='awaiting_confirmation' AND data->>'reason'='daily_limit'`, itemID)
}

func TestLateJoinCapPerRecipientSkipsOnlyThatOne(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari)
	e.seedAwaiting(dewi, workflow.MaxLateAwaitingPerRecipient, 1, nil)

	code, got, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, dewi, eka)+`}`)
	require.Equal(t, 200, code, "a skipped email never breaks the edit")
	assert.Len(t, got.Requesters, 3, "the requester is added all the same")
	assert.Equal(t, map[string]int{sari: 1, eka: 1}, e.mails(d.ID, "awaiting_confirmation"), "Dewi is skipped, Eka is sent")
	assert.Equal(t, 1, e.skippedActivities(d.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='requester_email_skipped' AND data->>'requester'='dewi'`, d.ID))
	assert.Zero(t, e.count(`SELECT count(*) FROM requester_links WHERE item_id=$1 AND email=$2`, d.ID, dewi), "no link minted for a skipped mail")
	assert.Equal(t, 3, got.Requester.Confirmation.Total, "the round still needs Dewi")
}

func TestLateJoinCapPerActor(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari)
	for i := range workflow.MaxLateAwaitingPerActor - 1 {
		e.seedAwaiting(fmt.Sprintf("lain%d@kantor.id", i), 1, 1, &e.uid)
	}
	code, got, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, dewi, eka, fani)+`}`)
	require.Equal(t, 200, code)
	assert.Len(t, got.Requesters, 4)
	m := e.mails(d.ID, "awaiting_confirmation")
	assert.Equal(t, 1, m[sari])
	sent := m[dewi] + m[eka] + m[fani]
	assert.Equal(t, 1, sent, "one more fits under the member's cap, the others are skipped")
	assert.Equal(t, 2, e.skippedActivities(d.ID))
}

func TestLateJoinAddRemoveAddLoopIsCounted(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari)
	for i := range workflow.MaxLateAwaitingPerRecipient + 2 {
		code, _, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, dewi)+`}`)
		require.Equal(t, 200, code, "round %d", i)
		code, _, _ = e.patch(d.ID, `{"requesters":`+reqList(sari)+`}`)
		require.Equal(t, 200, code)
	}
	assert.Equal(t, workflow.MaxLateAwaitingPerRecipient, e.mails(d.ID, "awaiting_confirmation")[dewi], "the loop stops at the cap")
	assert.Equal(t, 2, e.skippedActivities(d.ID))
}

func TestNormalRoundIsNeverSkipped(t *testing.T) {
	e := newEnv(t)
	e.seedAwaiting(sari, workflow.MaxLateAwaitingPerRecipient+3, 1, nil)
	d := e.awaitingMulti(sari, budi)
	assert.Equal(t, map[string]int{sari: 1, budi: 1}, e.mails(d.ID, "awaiting_confirmation"), "everybody gets the round's email whatever the cap")
	assert.Zero(t, e.skippedActivities(d.ID))
	assert.Equal(t, 0, e.count(`SELECT count(*) FROM email_outbox WHERE item_id=$1 AND actor_user_id IS NOT NULL`, d.ID),
		"a normal round's email is not charged to a member's cap")
}

func TestLateJoinCapWindowExpires(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari)
	e.seedAwaiting(dewi, workflow.MaxLateAwaitingPerRecipient, 25, nil)
	code, _, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, dewi)+`}`)
	require.Equal(t, 200, code)
	assert.Equal(t, 1, e.mails(d.ID, "awaiting_confirmation")[dewi], "rows older than the window do not count")
	assert.Zero(t, e.skippedActivities(d.ID))
}

func TestSkippedRequesterCanBeResentAfterTheWindow(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari)
	e.seedAwaiting(dewi, workflow.MaxLateAwaitingPerRecipient, 1, nil)
	code, _, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, dewi)+`}`)
	require.Equal(t, 200, code)
	assert.Zero(t, e.mails(d.ID, "awaiting_confirmation")[dewi])

	// Still capped: resend is refused and nothing is queued.
	rec := e.do("POST", "/api/items/"+d.ID.String()+"/requester/resend", `{}`, e.c)
	assert.Equal(t, 429, rec.Code, rec.Body.String())
	assert.Equal(t, "mail_limit", errCode(t, rec))
	assert.Zero(t, e.mails(d.ID, "awaiting_confirmation")[dewi])

	e.exec(`UPDATE email_outbox SET created_at = now() - interval '25 hours' WHERE to_email=$1`, dewi)
	rec = e.do("POST", "/api/items/"+d.ID.String()+"/requester/resend", `{}`, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, 1, e.mails(d.ID, "awaiting_confirmation")[dewi], "the existing resend gives the skipped person a link")
	assert.Equal(t, 1, e.mails(d.ID, "awaiting_confirmation")[sari], "nobody else is mailed again")
	assert.Equal(t, 200, e.get(e.tokenOf(d.ID, dewi)).Code)
}

// needsLink is the server's flag of the requester at address in the item's DTO.
func (e *env) needsLink(itemID uuid.UUID, address string) bool {
	e.t.Helper()
	for _, r := range e.item(itemID).Requesters {
		if r.Email == address {
			return r.NeedsLink
		}
	}
	e.t.Fatalf("%s is not a requester of %s", address, itemID)
	return false
}

func (e *env) resend(itemID uuid.UUID) int {
	return e.do("POST", "/api/items/"+itemID.String()+"/requester/resend", `{}`, e.c).Code
}

func TestNeedsLinkAfterAddRemoveAddHitsTheCap(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari)
	for range workflow.MaxLateAwaitingPerRecipient {
		code, _, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, dewi)+`}`)
		require.Equal(t, 200, code)
		code, _, _ = e.patch(d.ID, `{"requesters":`+reqList(sari)+`}`)
		require.Equal(t, 200, code)
	}
	code, got, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, dewi)+`}`)
	require.Equal(t, 200, code)
	require.Equal(t, 1, e.skippedActivities(d.ID))
	var dewiEntry, sariEntry bool
	for _, r := range got.Requesters {
		if r.Email == dewi {
			dewiEntry = r.NeedsLink
			assert.NotNil(t, r.LastEmail, "older emails of this address are still on record")
		}
		if r.Email == sari {
			sariEntry = r.NeedsLink
		}
	}
	assert.True(t, dewiEntry, "no link for this round, whatever the older emails")
	assert.False(t, sariEntry)
	assert.Equal(t, 429, e.resend(d.ID), "still capped")
	e.exec(`UPDATE email_outbox SET created_at = now() - interval '25 hours' WHERE to_email=$1`, dewi)
	assert.Equal(t, 200, e.resend(d.ID))
	assert.False(t, e.needsLink(d.ID, dewi))
	assert.Equal(t, 200, e.get(e.tokenOf(d.ID, dewi)).Code)
	assert.Equal(t, 409, e.resend(d.ID), "nothing left to send")
}

func TestNeedsLinkWithEarlierCancelledOrReplyMail(t *testing.T) {
	for _, kind := range []string{"cancelled", "developer_reply"} {
		t.Run(kind, func(t *testing.T) {
			e := newEnv(t)
			d := e.awaitingMulti(sari)
			e.exec(`INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, status, item_id)
				VALUES ($1,$2,$3,$4,'s','h','t','sent',$5)`, uuid.New(), kind, dewi, "old:"+kind, d.ID)
			e.seedAwaiting(dewi, workflow.MaxLateAwaitingPerRecipient, 1, nil)
			code, _, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, dewi)+`}`)
			require.Equal(t, 200, code)
			assert.True(t, e.needsLink(d.ID, dewi))
			e.exec(`UPDATE email_outbox SET created_at = now() - interval '25 hours' WHERE to_email=$1`, dewi)
			require.Equal(t, 200, e.resend(d.ID))
			assert.False(t, e.needsLink(d.ID, dewi))
			assert.Equal(t, 200, e.get(e.tokenOf(d.ID, dewi)).Code)
		})
	}
}

func TestNeedsLinkFalseForNormalRoundAndConfirmed(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari, budi)
	assert.False(t, e.needsLink(d.ID, sari))
	assert.False(t, e.needsLink(d.ID, budi))
	assert.Equal(t, 409, e.resend(d.ID))
	code, _, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, budi, eka)+`}`)
	require.Equal(t, 200, code)
	assert.False(t, e.needsLink(d.ID, eka), "a late join that was mailed has its link")
	e.confirm(e.tokenOf(d.ID, sari), d.Requester.Confirmation.ID)
	assert.False(t, e.needsLink(d.ID, sari))
}

func TestNeedsLinkWhenOnlyAnOldRoundEmailAndLinkExist(t *testing.T) {
	e := newEnv(t)
	d := e.awaitingMulti(sari)
	e.seedAwaiting(dewi, workflow.MaxLateAwaitingPerRecipient, 1, nil)
	// An old round's email and link of Dewi on this very task, before the pending round began.
	e.exec(`INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, status, item_id, created_at)
		VALUES ($1,'awaiting_confirmation',$2,'old-round','s','h','t','sent',$3, now() - interval '3 days')`, uuid.New(), dewi, d.ID)
	e.exec(`INSERT INTO requester_links (id, item_id, email, token_hash, created_at) VALUES ($1,$2,$3,$4, now() - interval '3 days')`,
		uuid.New(), d.ID, dewi, []byte(uuid.NewString()))
	code, _, _ := e.patch(d.ID, `{"requesters":`+reqList(sari, dewi)+`}`)
	require.Equal(t, 200, code)
	assert.True(t, e.needsLink(d.ID, dewi))
}
