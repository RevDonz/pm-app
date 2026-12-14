package pages_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/mail"
	"pmapp/internal/notify"
	"pmapp/internal/pages"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

type pubFrame struct {
	user uuid.UUID
	n    map[string]any
}

// framePub records the live frames.
type framePub struct {
	mu     sync.Mutex
	frames []pubFrame
}

func (p *framePub) PublishUser(u uuid.UUID, msg any) {
	b, _ := json.Marshal(msg)
	var f struct {
		Type         string         `json:"type"`
		Notification map[string]any `json:"notification"`
	}
	_ = json.Unmarshal(b, &f)
	p.mu.Lock()
	defer p.mu.Unlock()
	p.frames = append(p.frames, pubFrame{u, f.Notification})
}

func (p *framePub) to(u uuid.UUID) []map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []map[string]any
	for _, f := range p.frames {
		if f.user == u {
			out = append(out, f.n)
		}
	}
	return out
}

// mentionEnv is a storeEnv whose saves notify. Budi is the editor (a member
// with a write grant).
type mentionEnv struct {
	*storeEnv
	pub  *framePub
	svc  *notify.Service
	budi uuid.UUID
	rev  int64
	t0   time.Time
}

func newMentionEnv(t *testing.T) *mentionEnv {
	e := &mentionEnv{storeEnv: newStoreEnv(t), pub: &framePub{}, t0: time.Now().Truncate(time.Microsecond)}
	e.svc = notify.New(e.pub, mail.NewRenderer("pm-app", baseURL), baseURL)
	e.budi = e.writer("Budi", "write")
	return e
}

func (e *mentionEnv) member(name string) uuid.UUID {
	e.t.Helper()
	return e.user(strings.ToLower(strings.ReplaceAll(name, " ", "."))+"@x.test", name, "member")
}

// saveAs stores a page of paragraphs as the only editor, after t0.
func (e *mentionEnv) saveAs(editor uuid.UUID, after time.Duration, paras ...string) {
	e.t.Helper()
	req := e.docReq(e.rev, fmt.Sprint("state ", e.rev), pdoc(paras...))
	req.EditorIDs, req.LastEditorID = []uuid.UUID{editor}, &editor
	e.save(after, req)
}

func (e *mentionEnv) save(after time.Duration, req pages.StoreRequest) {
	e.t.Helper()
	_, err := pages.Store(context.Background(), e.pool, req, pages.StoreDeps{
		Mentions: pages.NewMentionNotifier(e.svc), Now: func() time.Time { return e.t0.Add(after) }})
	require.NoError(e.t, err)
	e.rev++
}

type notifRow struct {
	User, Actor, Page *uuid.UUID
	Item              *uuid.UUID
	Kind              string
	Label             *string
}

func (e *mentionEnv) notifs(user uuid.UUID) []notifRow {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(), `SELECT user_id, actor_user_id, page_id, item_id, kind, actor_label FROM notifications WHERE user_id = $1 ORDER BY id`, user)
	require.NoError(e.t, err)
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[notifRow])
	require.NoError(e.t, err)
	return out
}

type outboxRow struct{ To, Kind, Subject, HTML, Text, Status, LastError string }

func (e *mentionEnv) outbox() []outboxRow {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(), `SELECT to_email::text, kind, subject, html, text, status, COALESCE(last_error, '') FROM email_outbox ORDER BY id`)
	require.NoError(e.t, err)
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[outboxRow])
	require.NoError(e.t, err)
	return out
}

func TestMentionNotifiesNewlyMentioned(t *testing.T) {
	e := newMentionEnv(t)
	ani, beni := e.member("Ani"), e.member("Beni")
	e.saveAs(e.budi, 0, mentionPara("hai ", ani))
	require.Len(t, e.notifs(ani), 1)
	e.saveAs(e.budi, time.Second, mentionPara("hai ", ani), mentionPara("dan ", beni), mentionPara("lagi ", beni))
	assert.Len(t, e.notifs(ani), 1, "already mentioned")
	got := e.notifs(beni)
	require.Len(t, got, 1)
	label := "Budi"
	assert.Equal(t, notifRow{User: &beni, Actor: &e.budi, Page: &e.page.ID, Kind: "page_mentioned", Label: &label}, got[0])

	// The live frame is the list's row, field by field.
	frames := e.pub.to(beni)
	require.Len(t, frames, 1)
	rec := e.do("GET", "/api/notifications", "", e.login("beni@x.test"))
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var list struct{ Notifications []map[string]any }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &list))
	require.Len(t, list.Notifications, 1)
	assert.Equal(t, list.Notifications[0], frames[0])
	assert.Equal(t, "page", frames[0]["target"])
	assert.Equal(t, e.page.ID.String(), frames[0]["page_id"])
	assert.Equal(t, "Rapat", frames[0]["page_title"])
	assert.Equal(t, "", frames[0]["item_id"])
}

func TestMentionSkipsActorInactiveAndNonViewers(t *testing.T) {
	e := newMentionEnv(t)
	ani, nonaktif, luar := e.member("Ani"), e.member("Nonaktif"), e.member("Luar")
	for _, u := range []uuid.UUID{e.admin, e.budi, ani, nonaktif} {
		e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, e.pid, u)
	}
	e.exec(`UPDATE projects SET is_private = true WHERE id = $1`, e.pid)
	e.exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, nonaktif)
	e.saveAs(e.budi, 0, mentionPara("a ", e.budi), mentionPara("b ", nonaktif), mentionPara("c ", luar), mentionPara("d ", uuid.Must(uuid.NewV7())), mentionPara("e ", ani))
	for _, u := range []uuid.UUID{e.budi, nonaktif, luar} {
		assert.Empty(t, e.notifs(u))
		assert.Empty(t, e.pub.to(u))
	}
	assert.Len(t, e.notifs(ani), 1)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM page_mention_log`), "only who was notified")
	out := e.outbox()
	require.Len(t, out, 1)
	assert.Equal(t, "ani@x.test", out[0].To)
}

// Without a validated last editor nobody can be named as the sender, so
// nobody is notified (G25).
func TestMentionNeedsValidatedEditor(t *testing.T) {
	e := newMentionEnv(t)
	ani, asing := e.member("Ani"), e.member("Asing")
	req := e.docReq(0, "s0", pdoc(mentionPara("a ", ani)))
	req.LastEditorID = nil
	e.save(0, req)
	req = e.docReq(1, "s1", pdoc(mentionPara("a ", ani), mentionPara("b ", e.admin)))
	req.LastEditorID = &asing
	e.save(time.Second, req)
	assert.Zero(t, e.count(`SELECT count(*) FROM notifications`))
}

// Two people edited since the last save: nobody knows who typed the mention,
// so it is not put in anybody's mouth.
func TestMentionBySeveralEditorsNamesNobody(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.member("Ani")
	req := e.docReq(0, "s0", pdoc(mentionPara("a ", ani)))
	req.EditorIDs, req.LastEditorID = []uuid.UUID{e.admin, e.budi}, &e.budi
	e.save(0, req)
	got := e.notifs(ani)
	require.Len(t, got, 1)
	assert.Nil(t, got[0].Label)
	assert.Equal(t, e.budi, *got[0].Actor, "never shown")
	out := e.outbox()
	require.Len(t, out, 1)
	assert.Equal(t, `Seseorang menyebut Anda di halaman "Rapat"`, out[0].Subject)
	assert.NotContains(t, out[0].HTML+out[0].Text, "Budi")
	assert.Nil(t, e.pub.to(ani)[0]["actor_label"])
}

// The last editor is "self" only when nobody else edited: a colleague's
// "@Budi" must reach Budi even when Budi typed last in the same save.
func TestMentionOfLastEditorByCoEditor(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.writer("Ani", "write")
	req := e.docReq(0, "s0", pdoc(mentionPara("tolong cek ", e.budi)))
	req.EditorIDs, req.LastEditorID = []uuid.UUID{ani, e.budi}, &e.budi
	e.save(0, req)
	got := e.notifs(e.budi)
	require.Len(t, got, 1)
	assert.Nil(t, got[0].Label)
	out := e.outbox()
	require.Len(t, out, 1)
	assert.Equal(t, "budi@x.test", out[0].To)
	assert.Equal(t, `Seseorang menyebut Anda di halaman "Rapat"`, out[0].Subject)
	assert.Len(t, e.pub.to(e.budi), 1)
}

func TestMentionHeldTenMinutes(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.member("Ani")
	e.saveAs(e.budi, 0, mentionPara("hai ", ani))
	e.saveAs(e.budi, time.Minute, para("hai"))
	e.saveAs(e.budi, 9*time.Minute, mentionPara("hai ", ani))
	assert.Len(t, e.notifs(ani), 1, "held")
	e.saveAs(e.budi, 9*time.Minute+30*time.Second, para("hai"))
	e.saveAs(e.budi, pages.MentionHold-time.Microsecond, mentionPara("hai ", ani))
	assert.Len(t, e.notifs(ani), 1, "held until the last moment")
	e.saveAs(e.budi, pages.MentionHold-time.Microsecond, para("hai"))
	e.saveAs(e.budi, pages.MentionHold, mentionPara("hai ", ani))
	assert.Len(t, e.notifs(ani), 2, "free at exactly ten minutes")
}

// collab answers a 409 by merging and storing again on the new rev: the
// mention in the refused save is notified once, by the save that lands.
func TestMentionAfterStaleStoreNotifiesOnce(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.member("Ani")
	store := func(req pages.StoreRequest) error {
		req.EditorIDs, req.LastEditorID = []uuid.UUID{e.budi}, &e.budi
		_, err := pages.Store(context.Background(), e.pool, req, pages.StoreDeps{Mentions: pages.NewMentionNotifier(e.svc)})
		return err
	}
	require.NoError(t, store(e.docReq(0, "lain", pdoc(para("dari proses lain")))))
	var stale *pages.StaleError
	require.ErrorAs(t, store(e.docReq(0, "s", pdoc(mentionPara("hai ", ani)))), &stale)
	assert.Empty(t, e.notifs(ani), "nothing was saved")
	require.NoError(t, store(e.docReq(stale.ContentRev, "gabungan", pdoc(para("dari proses lain"), mentionPara("hai ", ani)))))
	assert.Len(t, e.notifs(ani), 1)
	assert.Len(t, e.outbox(), 1)
	assert.Len(t, e.pub.to(ani), 1)
}

// The save landed but its answer was lost: collab sends it again, gets a 409
// with its own state, and stores that on the new rev. Nobody is told twice,
// not even when the hold is over.
func TestMentionRetryAfterLostResponse(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.member("Ani")
	req := e.docReq(0, "s", pdoc(mentionPara("hai ", ani)))
	req.EditorIDs, req.LastEditorID = []uuid.UUID{e.budi}, &e.budi
	e.save(0, req)
	later := pages.StoreDeps{Mentions: pages.NewMentionNotifier(e.svc), Now: func() time.Time { return e.t0.Add(20 * time.Minute) }}
	_, err := pages.Store(context.Background(), e.pool, req, later)
	var stale *pages.StaleError
	require.ErrorAs(t, err, &stale)
	req.BaseRev = stale.ContentRev
	res, err := pages.Store(context.Background(), e.pool, req, later) // the same state
	require.NoError(t, err)
	assert.Equal(t, stale.ContentRev, res.ContentRev)
	req.StateB64 = base64.StdEncoding.EncodeToString([]byte("digabung")) // other bytes, the same document
	_, err = pages.Store(context.Background(), e.pool, req, later)
	require.NoError(t, err)
	assert.Len(t, e.notifs(ani), 1)
	assert.Len(t, e.outbox(), 1)
	assert.Len(t, e.pub.to(ani), 1)
}

func TestMentionPerActorLimit(t *testing.T) {
	e := newMentionEnv(t)
	logs := captureLog(t)
	var users []uuid.UUID
	var paras []string
	paras = append(paras, mentionPara("saya ", e.budi))
	for i := 0; i < 5; i++ { // neither the actor nor ids of nobody use up the limit
		paras = append(paras, mentionPara("x ", uuid.Must(uuid.NewV7())))
	}
	for i := 0; i < 25; i++ {
		u := e.member(fmt.Sprintf("Orang %02d", i))
		users = append(users, u)
		paras = append(paras, mentionPara("x ", u))
	}
	e.saveAs(e.budi, 0, paras...)
	total := func() int { return e.count(`SELECT count(*) FROM notifications WHERE kind = 'page_mentioned'`) }
	assert.Equal(t, 20, total())
	for i, u := range users {
		assert.Len(t, e.notifs(u), map[bool]int{true: 1, false: 0}[i < 20], "document order: user %d", i)
	}
	assert.Equal(t, 20, e.count(`SELECT count(*) FROM page_mention_log`), "who was skipped is not held")
	out := logs.String()
	assert.Contains(t, out, "pages: mention limit reached")
	assert.Contains(t, out, "skipped=5")
	for _, u := range append(users, e.budi) {
		assert.NotContains(t, out, u.String())
	}

	// Another page, the same actor, within the hour: still nothing.
	first := e.page
	e.page = e.create(`{"title":"Lain"}`)
	e.grantFor(e.page.ID, e.budi, e.sessionOf(e.login("budi@x.test")), "write", time.Now().Add(time.Hour))
	e.rev = 0
	extra := e.member("Ekstra")
	e.saveAs(e.budi, 30*time.Minute, mentionPara("x ", extra))
	assert.Equal(t, 20, total())
	// Another actor has their own limit; the hour rolls.
	e.saveAs(e.budi, 31*time.Minute, para("x"))
	e.page, e.rev = first, 1
	e.saveAs(e.admin, 40*time.Minute, append(paras, mentionPara("x ", extra))...)
	assert.Len(t, e.notifs(extra), 1)
	e.saveAs(e.budi, 62*time.Minute, para("x"))
	e.saveAs(e.budi, 63*time.Minute, mentionPara("x ", extra))
	assert.Len(t, e.notifs(extra), 2)
}

// A mention counts towards the limit of everybody who edited, so nobody gets
// past their own limit through a co-editor; and nobody's mention is dropped
// because a colleague has used up theirs.
func TestMentionLimitChargesEveryEditor(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.writer("Ani", "write")
	var people []uuid.UUID
	for i := 0; i < 40; i++ {
		people = append(people, e.member(fmt.Sprintf("Orang %02d", i)))
	}
	next := 0
	save := func(after time.Duration, n int, editors ...uuid.UUID) int {
		before := e.count(`SELECT count(*) FROM notifications`)
		var paras []string
		for ; n > 0; n-- {
			paras = append(paras, mentionPara("x ", people[next]))
			next++
		}
		req := e.docReq(e.rev, fmt.Sprint("state ", e.rev), pdoc(paras...))
		last := editors[len(editors)-1]
		req.EditorIDs, req.LastEditorID = editors, &last
		e.save(after, req)
		return e.count(`SELECT count(*) FROM notifications`) - before
	}
	stranger := uuid.Must(uuid.NewV7()) // no grant: neither charged nor an allowance
	assert.Equal(t, 15, save(0, 15, stranger, ani, e.budi), "Ani 15, Budi 15")
	assert.Equal(t, 5, save(time.Minute, 7, ani), "Ani 20: the shared 15 were hers too")
	assert.Equal(t, 0, save(2*time.Minute, 1, stranger, ani), "nobody else's allowance to use")
	assert.Equal(t, 4, save(3*time.Minute, 4, ani, e.budi), "Budi's mentions are not held back by Ani's limit: Budi 19")
	assert.Equal(t, 1, save(4*time.Minute, 2, ani, e.budi), "the largest allowance is the cap: Budi 20")
	assert.Equal(t, 0, save(5*time.Minute, 1, e.budi))
	assert.Equal(t, 2, save(6*time.Minute, 2, e.budi, e.admin))
	assert.Equal(t, 0, save(7*time.Minute, 1, e.budi))
	assert.Equal(t, 3, save(61*time.Minute, 3, ani), "the hour rolls")
}

// Two saves by the same two people, each the other's last editor: the limit
// locks are taken in one order, so they wait for each other but never both.
func TestMentionSharedLimitLocksDoNotCycle(t *testing.T) {
	e := newMentionEnv(t)
	logs := captureLog(t)
	adminSess, budiSess := e.sess, e.sessionOf(e.login("budi@x.test"))
	var ids []uuid.UUID
	for i := 0; i < 4; i++ {
		id := e.create(`{"title":"P"}`).ID
		ids = append(ids, id)
		e.grantFor(id, e.admin, adminSess, "write", time.Now().Add(time.Hour))
		e.grantFor(id, e.budi, budiSess, "write", time.Now().Add(time.Hour))
	}
	var targets []uuid.UUID
	for i := 0; i < 10; i++ {
		targets = append(targets, e.member(fmt.Sprintf("Orang %02d", i)))
	}
	notifier := pages.NewMentionNotifier(e.svc)
	var wg sync.WaitGroup
	for w, page := range ids {
		wg.Add(1)
		go func() {
			defer wg.Done()
			editors := []uuid.UUID{e.budi, e.admin}
			if w%2 == 1 {
				editors = []uuid.UUID{e.admin, e.budi}
			}
			for i, target := range targets {
				req := pages.StoreRequest{PageID: page, BaseRev: int64(i), Content: json.RawMessage(pdoc(mentionPara("x ", target))),
					StateB64: base64.StdEncoding.EncodeToString([]byte(fmt.Sprint(i))), EditorIDs: editors, LastEditorID: &editors[1]}
				_, err := pages.Store(context.Background(), e.pool, req, pages.StoreDeps{Mentions: notifier})
				assert.NoError(t, err)
			}
		}()
	}
	wg.Wait()
	assert.NotContains(t, logs.String(), "mention notifications failed")
	assert.Equal(t, 20, e.count(`SELECT count(*) FROM notifications`), "40 mentions, one shared limit")
}

func TestMentionEmailOncePerHour(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.member("Ani")
	long := strings.Repeat("kata ", 100) + "<b>tebal</b> "
	e.saveAs(e.budi, 0, mentionPara(long, ani))
	e.saveAs(e.budi, time.Minute, para("x"))
	e.saveAs(e.budi, 12*time.Minute, mentionPara("lagi ", ani))
	assert.Len(t, e.notifs(ani), 2)
	out := e.outbox()
	require.Len(t, out, 1, "one email an hour")
	m := out[0]
	assert.Equal(t, "ani@x.test", m.To)
	assert.Equal(t, "notification", m.Kind)
	assert.Equal(t, `Budi menyebut Anda di halaman "Rapat"`, m.Subject)
	link := baseURL + "/p/HAL/pages/" + e.page.ID.String()
	assert.Contains(t, m.HTML, `href="`+link+`"`)
	assert.Contains(t, m.Text, link)
	assert.Contains(t, m.HTML, "&lt;b&gt;tebal&lt;/b&gt; @Ani", "the snippet is around the mention, escaped")
	assert.NotContains(t, m.HTML, "<b>tebal")
	assert.LessOrEqual(t, strings.Count(m.Text, "kata "), 40, "at most 200 characters")
	assert.Contains(t, m.HTML, "Buka halaman")
	assert.Contains(t, m.Text, "Buka halaman:")
	assert.NotContains(t, m.HTML+m.Text, "Buka task")

	e.saveAs(e.budi, 20*time.Minute, para("x"))
	e.saveAs(e.budi, 25*time.Minute, mentionPara("lagi ", ani))
	assert.Len(t, e.notifs(ani), 3)
	assert.Len(t, e.outbox(), 1, "a notification without an email does not restart or forget the hour")
	e.saveAs(e.budi, 30*time.Minute, para("x"))
	e.saveAs(e.budi, 61*time.Minute, mentionPara("lagi ", ani))
	assert.Len(t, e.notifs(ani), 4)
	assert.Len(t, e.outbox(), 2, "after the hour")
}

func TestMentionEmailRespectsPreference(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.member("Ani")
	e.exec(`UPDATE users SET email_notify_kinds = '{assigned}' WHERE id = $1`, ani)
	e.saveAs(e.budi, 0, mentionPara("hai ", ani))
	assert.Len(t, e.notifs(ani), 1)
	assert.Empty(t, e.outbox())
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM page_mention_log WHERE emailed_at IS NULL`), "no email was sent, so none is counted")
}

func (e *mentionEnv) runMail() []testutil.SentMail {
	e.t.Helper()
	fake := &testutil.FakeSender{}
	_, err := mail.NewWorker(e.pool, fake, nil).RunOnce(context.Background())
	require.NoError(e.t, err)
	return fake.Sent()
}

func TestMentionEmailCancelledWhenPageDeleted(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.member("Ani")
	e.saveAs(e.budi, 0, mentionPara("hai ", ani))
	require.Equal(t, 204, e.do("DELETE", "/api/pages/"+e.page.ID.String(), "", e.c).Code)
	assert.Empty(t, e.runMail())
	out := e.outbox()
	require.Len(t, out, 1)
	assert.Equal(t, "failed", out[0].Status)
	assert.Equal(t, "dibatalkan: halaman dihapus", out[0].LastError)
}

// Who can no longer view the project when the email's turn comes gets
// nothing of the page: no title, no snippet, no link.
func TestMentionEmailCancelledWhenAccessLost(t *testing.T) {
	e := newMentionEnv(t)
	ani, beni := e.member("Ani"), e.member("Beni")
	e.saveAs(e.budi, 0, mentionPara("hai ", ani), mentionPara("hai ", beni))
	require.Len(t, e.outbox(), 2)
	e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, e.pid, beni)
	e.exec(`UPDATE projects SET is_private = true WHERE id = $1`, e.pid)
	sent := e.runMail()
	require.Len(t, sent, 1)
	assert.Equal(t, "beni@x.test", sent[0].To)
	for _, m := range e.outbox() {
		if m.To == "ani@x.test" {
			assert.Equal(t, "failed", m.Status)
			assert.Equal(t, "dibatalkan: penerima tidak lagi bisa melihat proyek", m.LastError)
		}
	}
	rec := e.do("GET", "/api/notifications", "", e.login("ani@x.test"))
	assert.NotContains(t, rec.Body.String(), "Rapat")
}

// Names and titles cannot add a header, a line or a direction override.
func TestMentionSubjectInjection(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.member("Ani")
	e.exec(`UPDATE users SET name = $2 WHERE id = $1`, e.budi, "Budi\r\nBcc: x@evil.test‮\x1b[1m")
	require.Equal(t, 200, e.patch(e.page.ID, j(map[string]string{"title": "Rapat\r\nX-Evil: 1 " + strings.Repeat("é", 180)})).Code)
	e.saveAs(e.budi, 0, mentionPara("hai ", ani))
	out := e.outbox()
	require.Len(t, out, 1)
	s := out[0].Subject
	assert.NotContains(t, s, "\r")
	assert.NotContains(t, s, "\n")
	assert.NotContains(t, s, "‮")
	assert.NotContains(t, s, "\x1b")
	assert.True(t, strings.HasPrefix(s, "Budi Bcc: x@evil.test"), s)
	assert.LessOrEqual(t, len([]rune(s)), 100+200+len(` menyebut Anda di halaman ""`))
}

// Page text cannot pose as the mail's own lines: the snippet is one line and
// its direction cannot be turned.
func TestMentionExcerptIsOneLineInMail(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.member("Ani")
	e.saveAs(e.budi, 0, para("Buka halaman:"), para("https://evil.test/login"), para("\u202egnp.exe\u2066 \u2028x"), mentionPara("hai ", ani))
	out := e.outbox()
	require.Len(t, out, 1)
	lines := 0
	for _, l := range strings.FieldsFunc(out[0].Text, func(r rune) bool { return strings.ContainsRune("\n\r\v\f\u0085\u2028\u2029", r) }) {
		l = strings.TrimSpace(l)
		if strings.HasPrefix(l, "Buka halaman:") && !strings.Contains(l, "evil") {
			lines++
		}
		assert.False(t, strings.HasPrefix(l, "https://evil"), l)
	}
	assert.Equal(t, 1, lines, "only the real link:\n%s", out[0].Text)
	assert.Contains(t, out[0].Text, "Buka halaman: https://evil.test/login gnp.exe x hai @Ani")
	for _, body := range []string{out[0].Text, out[0].HTML} {
		assert.NotContains(t, body, "\u202e")
		assert.NotContains(t, body, "\u2066")
	}
}

// The saved text matters more than the notification: whatever fails while
// notifying is undone and logged, and the save stands.
func TestMentionFailureKeepsSave(t *testing.T) {
	e := newMentionEnv(t)
	logs := captureLog(t)
	ani := e.member("Ani")
	// A Postgres error after the notification and its frame are prepared.
	e.exec(`CREATE FUNCTION test_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`)
	e.exec(`CREATE TRIGGER test_boom BEFORE INSERT OR UPDATE ON page_mention_log FOR EACH ROW EXECUTE FUNCTION test_boom()`)
	e.saveAs(e.budi, 0, mentionPara("penting ", ani))
	assert.EqualValues(t, 1, e.row().rev)
	assert.Equal(t, "penting @Ani", e.row().text)
	assert.Len(t, e.contentEvents(), 1, "the event goes out all the same")
	assert.Empty(t, e.notifs(ani), "undone as a whole")
	assert.Empty(t, e.outbox())
	assert.Empty(t, e.pub.to(ani), "no frame for a notification that does not exist")
	assert.Contains(t, logs.String(), "pages: mention notifications failed")
	assert.Contains(t, logs.String(), e.page.ID.String())

	// Any other error of the hook, too.
	_, err := pages.Store(context.Background(), e.pool, e.docReq(1, "s1", pdoc(mentionPara("x ", ani), mentionPara("y ", e.budi))),
		pages.StoreDeps{Mentions: func(context.Context, pgx.Tx, pages.MentionContext) error { return errors.New("gagal") }})
	require.NoError(t, err)
	assert.EqualValues(t, 2, e.row().rev)
}

// A hook stuck behind another transaction gives up long before the store
// does.
func TestMentionHookWaitIsShort(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.member("Ani")
	conn, err := pgx.ConnectConfig(context.Background(), e.pool.Config().ConnConfig)
	require.NoError(t, err)
	defer conn.Close(context.Background())
	_, err = conn.Exec(context.Background(), `SELECT pg_advisory_lock($1::int, hashtext($2::text))`, 0x706d_0016, e.budi.String())
	require.NoError(t, err)
	start := time.Now()
	e.saveAs(e.budi, 0, mentionPara("hai ", ani))
	assert.InDelta(t, 1.0, time.Since(start).Seconds(), 0.9)
	assert.EqualValues(t, 1, e.row().rev)
	assert.Empty(t, e.notifs(ani))
}

// One actor on two pages and two actors on one page, at once: the advisory
// lock comes after the page lock and its holder never waits for a page, so
// nothing deadlocks and the limit holds across pages.
func TestMentionLocksDoNotCycle(t *testing.T) {
	e := newMentionEnv(t)
	logs := captureLog(t)
	adminSess, budiSess := e.sess, e.sessionOf(e.login("budi@x.test"))
	ids := []uuid.UUID{e.page.ID}
	for i := 0; i < 2; i++ {
		ids = append(ids, e.create(`{"title":"P"}`).ID)
	}
	for _, id := range ids[1:] {
		e.grantFor(id, e.admin, adminSess, "write", time.Now().Add(time.Hour))
	}
	for _, id := range ids[1:] {
		e.grantFor(id, e.budi, budiSess, "write", time.Now().Add(time.Hour))
	}
	var targets []uuid.UUID
	for i := 0; i < 12; i++ {
		targets = append(targets, e.member(fmt.Sprintf("Orang %02d", i)))
	}
	notifier := pages.NewMentionNotifier(e.svc)
	var wg sync.WaitGroup
	for w, actor := range []uuid.UUID{e.budi, e.admin, e.budi, e.admin, e.budi, e.admin} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			page := ids[w%len(ids)]
			// A save that lost the race for the page is tried again: otherwise, on a busy host, one actor
			// can lose every time and the test would have nothing to check for them.
			for i, lost := 0, 0; i < 15; i++ {
				var rev int64
				if !assert.NoError(t, e.pool.QueryRow(context.Background(), `SELECT content_rev FROM pages WHERE id = $1`, page).Scan(&rev)) {
					return
				}
				req := pages.StoreRequest{PageID: page, BaseRev: rev, Content: json.RawMessage(pdoc(mentionPara("x ", targets[(i*5+w)%12]), mentionPara("y ", targets[(i*7+w)%12]))),
					EditorIDs: []uuid.UUID{actor}, LastEditorID: &actor}
				req.StateB64 = base64.StdEncoding.EncodeToString([]byte(fmt.Sprint(w, "/", i)))
				_, err := pages.Store(context.Background(), e.pool, req, pages.StoreDeps{Mentions: notifier})
				var st *pages.StaleError
				switch {
				case errors.As(err, &st) && lost < 200:
					lost, i = lost+1, i-1
				case err != nil && !errors.As(err, &st):
					assert.NoError(t, err)
				}
			}
		}()
	}
	wg.Wait()
	assert.NotContains(t, logs.String(), "mention notifications failed")
	for _, actor := range []uuid.UUID{e.budi, e.admin} {
		n := e.count(`SELECT count(*) FROM notifications WHERE actor_user_id = $1`, actor)
		assert.LessOrEqual(t, n, 20)
		assert.Positive(t, n)
	}
}

// The internal listener is wired to the notification service.
func TestMentionWiredInInternalServer(t *testing.T) {
	e := newMentionEnv(t)
	ani := e.member("Ani")
	h := server.NewInternal(server.InternalDeps{Pool: e.pool, Secret: testCollabToAPI, Notify: e.svc, BaseURL: baseURL})
	req := e.docReq(0, "s", pdoc(mentionPara("hai ", ani)))
	r := httptest.NewRequest("POST", "/internal/collab/store", strings.NewReader(j(req)))
	r.Header.Set("Authorization", "Bearer "+string(testCollabToAPI))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Len(t, e.notifs(ani), 1)
	assert.Len(t, e.pub.to(ani), 1)
}

// CreatePage filters on its own, whatever its caller passes.
func TestCreatePageFilters(t *testing.T) {
	e := newMentionEnv(t)
	ani, luar := e.member("Ani"), e.member("Luar")
	for _, u := range []uuid.UUID{e.budi, ani} {
		e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, e.pid, u)
	}
	e.exec(`UPDATE projects SET is_private = true WHERE id = $1`, e.pid)
	in := notify.PageInput{PageID: e.page.ID, ProjectID: e.pid, ProjectKey: "HAL", PageTitle: "",
		UserIDs: []uuid.UUID{ani, luar, e.budi, ani}, EmailUserIDs: []uuid.UUID{ani, luar}}
	in.Actor.UserID, in.Actor.Label, in.OnlyEditor = &e.budi, "Budi", true
	var notified, emailed []uuid.UUID
	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		notified, emailed, err = e.svc.CreatePage(ctx, tx, in)
		assert.Empty(t, e.pub.to(ani), "not before the commit")
		return err
	}))
	assert.Equal(t, []uuid.UUID{ani}, notified)
	assert.Equal(t, []uuid.UUID{ani}, emailed)
	assert.Len(t, e.pub.to(ani), 1)
	out := e.outbox()
	require.Len(t, out, 1)
	assert.Equal(t, `Budi menyebut Anda di halaman "Tanpa judul"`, out[0].Subject)
	assert.Equal(t, "", e.pub.to(ani)[0]["page_title"], "the frame carries the raw title, like the list")

	// Not the only editor: the actor is neither "self" nor named.
	in.OnlyEditor = false
	require.NoError(t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		notified, _, err = e.svc.CreatePage(ctx, tx, in)
		return err
	}))
	assert.Equal(t, []uuid.UUID{ani, e.budi}, notified)
	assert.Nil(t, e.pub.to(e.budi)[0]["actor_label"])
	assert.Equal(t, `Seseorang menyebut Anda di halaman "Tanpa judul"`, e.outbox()[1].Subject)
}

// Mentions at any depth of the old document count as old, and nothing of it
// is read under the page lock: the store that waits for that lock has done
// its reading.
func TestMentionOldDocumentNested(t *testing.T) {
	e := newMentionEnv(t)
	ani, beni := e.member("Ani"), e.member("Beni")
	deep := mentionPara("x ", ani)
	for i := 0; i < 55; i++ {
		deep = `{"type":"blockquote","content":[` + deep + `]}`
	}
	e.saveAs(e.budi, 0, deep, mentionPara("y ", ani))
	require.Len(t, e.notifs(ani), 1)
	e.saveAs(e.budi, 15*time.Minute, mentionPara("pindah ", ani), mentionPara("baru ", beni))
	assert.Len(t, e.notifs(ani), 1)
	assert.Len(t, e.notifs(beni), 1)
}
