package mail_test

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/mail"
	"pmapp/internal/testutil"
)

type statusCall struct {
	id     uuid.UUID
	itemID *uuid.UUID
	status string
}

type statusLog struct {
	mu    sync.Mutex
	calls []statusCall
	err   error
}

func (s *statusLog) fn(_ context.Context, _ pgx.Tx, id uuid.UUID, itemID *uuid.UUID, status string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return s.err
	}
	s.calls = append(s.calls, statusCall{id, itemID, status})
	return nil
}

func (s *statusLog) statuses() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for _, c := range s.calls {
		out = append(out, c.status)
	}
	return out
}

func newRenderer() *mail.Renderer { return mail.NewRenderer("PM App", "http://localhost:8780") }

func enqueue(t *testing.T, pool *pgxpool.Pool, key string) uuid.UUID {
	t.Helper()
	ctx := context.Background()
	require.NoError(t, db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		return mail.Enqueue(ctx, tx, newRenderer(), mail.Message{
			Kind: "invite", To: "Dev@Example.com", DedupeKey: key,
			Data: mail.InviteData{Link: "http://localhost:8780/invite/abc"},
		})
	}))
	var id uuid.UUID
	require.NoError(t, pool.QueryRow(ctx, `SELECT id FROM email_outbox WHERE dedupe_key=$1`, key).Scan(&id))
	return id
}

type row struct {
	Status    string
	Attempts  int
	LastError *string
	SentAt    *time.Time
	DelaySecs float64
}

func getRow(t *testing.T, pool *pgxpool.Pool, id uuid.UUID) row {
	t.Helper()
	var r row
	require.NoError(t, pool.QueryRow(context.Background(),
		`SELECT status, attempts, last_error, sent_at, extract(epoch FROM next_attempt_at - now()) FROM email_outbox WHERE id=$1`, id).
		Scan(&r.Status, &r.Attempts, &r.LastError, &r.SentAt, &r.DelaySecs))
	return r
}

func makeDue(t *testing.T, pool *pgxpool.Pool, id uuid.UUID) {
	t.Helper()
	_, err := pool.Exec(context.Background(), `UPDATE email_outbox SET next_attempt_at = now() - interval '1 second' WHERE id=$1`, id)
	require.NoError(t, err)
}

func TestEnqueueDedupe(t *testing.T) {
	pool := testutil.NewTestDB(t)
	enqueue(t, pool, "invite:1")
	enqueue(t, pool, "invite:1")
	var n int
	require.NoError(t, pool.QueryRow(context.Background(), `SELECT count(*) FROM email_outbox`).Scan(&n))
	require.Equal(t, 1, n)
	var subject, to, html, text string
	require.NoError(t, pool.QueryRow(context.Background(), `SELECT subject, to_email, html, text FROM email_outbox`).Scan(&subject, &to, &html, &text))
	require.Equal(t, "Undangan bergabung ke PM App", subject)
	require.Contains(t, html, "http://localhost:8780/invite/abc")
	require.Contains(t, text, "http://localhost:8780/invite/abc")
}

func TestWorkerSendsAndMarksSent(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	fake := &testutil.FakeSender{}
	sl := &statusLog{}
	w := mail.NewWorker(pool, fake, sl.fn)

	n, err := w.RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 1, n)
	sent := fake.Sent()
	require.Len(t, sent, 1)
	require.Equal(t, "dev@example.com", strings.ToLower(sent[0].To))
	r := getRow(t, pool, id)
	require.Equal(t, "sent", r.Status)
	require.NotNil(t, r.SentAt)
	require.Equal(t, []string{"sent"}, sl.statuses())

	n, err = w.RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 0, n)
	require.Len(t, fake.Sent(), 1)
}

func TestWorkerRetriesWithBackoff(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	fake := &testutil.FakeSender{}
	fake.SetErr(errors.New("smtp down"))
	sl := &statusLog{}
	w := mail.NewWorker(pool, fake, sl.fn)

	n, err := w.RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 1, n)
	r := getRow(t, pool, id)
	require.Equal(t, "queued", r.Status)
	require.Equal(t, 1, r.Attempts)
	require.NotNil(t, r.LastError)
	require.Contains(t, *r.LastError, "smtp down")
	require.InDelta(t, 60, r.DelaySecs, 5)
	require.Equal(t, []string{"retrying"}, sl.statuses())

	// Not due yet: nothing is claimed.
	n, err = w.RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 0, n)

	// Second failure waits 2 minutes.
	makeDue(t, pool, id)
	_, err = w.RunOnce(context.Background())
	require.NoError(t, err)
	r = getRow(t, pool, id)
	require.Equal(t, 2, r.Attempts)
	require.InDelta(t, 120, r.DelaySecs, 5)
}

func TestWorkerFailsAfter8Attempts(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	fake := &testutil.FakeSender{}
	fake.SetErr(errors.New("boom"))
	sl := &statusLog{}
	w := mail.NewWorker(pool, fake, sl.fn)

	for i := 0; i < 8; i++ {
		makeDue(t, pool, id)
		n, err := w.RunOnce(context.Background())
		require.NoError(t, err)
		require.Equal(t, 1, n)
	}
	r := getRow(t, pool, id)
	require.Equal(t, "failed", r.Status)
	require.Equal(t, 8, r.Attempts)
	require.NotNil(t, r.LastError)
	require.Equal(t, append(make([]string, 0), "retrying", "retrying", "retrying", "retrying", "retrying", "retrying", "retrying", "failed"), sl.statuses())

	// Failed rows are never claimed again, even when due.
	makeDue(t, pool, id)
	n, err := w.RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 0, n)
}

func TestBackoffCappedAtOneHour(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	_, err := pool.Exec(context.Background(), `UPDATE email_outbox SET attempts = 6 WHERE id=$1`, id)
	require.NoError(t, err)
	fake := &testutil.FakeSender{}
	fake.SetErr(errors.New("boom"))
	_, err = mail.NewWorker(pool, fake, nil).RunOnce(context.Background())
	require.NoError(t, err)
	r := getRow(t, pool, id)
	require.Equal(t, 7, r.Attempts) // 1m*2^6 = 64m, capped
	require.InDelta(t, 3600, r.DelaySecs, 5)
}

func TestWorkerLeaseAndCrashRecovery(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	// Simulate a worker that claimed and crashed: status sending, lease expired.
	_, err := pool.Exec(context.Background(), `UPDATE email_outbox SET status='sending', next_attempt_at = now() - interval '1 second' WHERE id=$1`, id)
	require.NoError(t, err)
	fake := &testutil.FakeSender{}
	n, err := mail.NewWorker(pool, fake, nil).RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 1, n)
	require.Equal(t, "sent", getRow(t, pool, id).Status)

	// A live lease (sending, in the future) is not re-claimed.
	id2 := enqueue(t, pool, "invite:2")
	_, err = pool.Exec(context.Background(), `UPDATE email_outbox SET status='sending', next_attempt_at = now() + interval '4 minutes' WHERE id=$1`, id2)
	require.NoError(t, err)
	n, err = mail.NewWorker(pool, fake, nil).RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 0, n)
}

func TestWorkerFailingOnStatusStillRecordsOutcome(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	fake := &testutil.FakeSender{}
	sl := &statusLog{err: errors.New("hook failed")}
	w := mail.NewWorker(pool, fake, sl.fn)
	n, err := w.RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 1, n)
	r := getRow(t, pool, id)
	require.Equal(t, "sent", r.Status)
	require.Equal(t, 1, r.Attempts)
	require.Empty(t, sl.statuses())

	// Nothing is sent again, even once the lease would have expired.
	makeDue(t, pool, id)
	n, err = w.RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 0, n)
	require.Len(t, fake.Sent(), 1)
}

func TestLostLeaseTailRowIsNotSentTwice(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id1 := enqueue(t, pool, "a")
	id2 := enqueue(t, pool, "b")

	var calls atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})
	fake := &testutil.FakeSender{}
	fake.OnSend = func() {
		if calls.Add(1) == 1 { // runner A's first send blocks
			close(started)
			<-release
		}
	}
	ctx := context.Background()
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, err := mail.NewWorker(pool, fake, nil).RunOnce(ctx)
		require.NoError(t, err)
	}()
	<-started
	// A is stuck sending row 1 and still holds row 2 (claimed, unsent). Its
	// lease on row 2 runs out and runner B takes row 2 over.
	_, err := pool.Exec(ctx, `UPDATE email_outbox SET next_attempt_at = now() - interval '1 second' WHERE id=$1`, id2)
	require.NoError(t, err)
	n, err := mail.NewWorker(pool, fake, nil).RunOnce(ctx)
	require.NoError(t, err)
	require.Equal(t, 1, n)
	close(release)
	<-done

	require.Len(t, fake.Sent(), 2) // each row exactly once
	for _, id := range []uuid.UUID{id1, id2} {
		r := getRow(t, pool, id)
		require.Equal(t, "sent", r.Status)
		require.Equal(t, 1, r.Attempts)
	}
}

func TestLateOutcomeFromLostWorkerIsIgnored(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "a")
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32
	slow := &testutil.FakeSender{}
	slow.OnSend = func() {
		if calls.Add(1) == 1 {
			close(started)
			<-release
		}
	}
	slow.SetErr(errors.New("late failure"))
	ctx := context.Background()
	done := make(chan struct{})
	sl := &statusLog{}
	go func() {
		defer close(done)
		_, _ = mail.NewWorker(pool, slow, sl.fn).RunOnce(ctx)
	}()
	<-started
	// Lease expires mid-send; B re-claims and sends successfully.
	makeDue(t, pool, id)
	good := &testutil.FakeSender{}
	_, err := mail.NewWorker(pool, good, nil).RunOnce(ctx)
	require.NoError(t, err)
	require.Equal(t, "sent", getRow(t, pool, id).Status)
	close(release)
	<-done

	// A's late failure must not overwrite the sent row nor count an attempt.
	r := getRow(t, pool, id)
	require.Equal(t, "sent", r.Status)
	require.Equal(t, 1, r.Attempts)
	require.Empty(t, sl.statuses())
}

func TestConcurrentRunnersSendOnce(t *testing.T) {
	pool := testutil.NewTestDB(t)
	for _, k := range []string{"a", "b", "c", "d", "e"} {
		enqueue(t, pool, k)
	}
	fake := &testutil.FakeSender{}
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := mail.NewWorker(pool, fake, nil).RunOnce(context.Background())
			require.NoError(t, err)
		}()
	}
	wg.Wait()
	require.Len(t, fake.Sent(), 5)
}

func TestResend(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	fake := &testutil.FakeSender{}
	fake.SetErr(errors.New("boom"))
	w := mail.NewWorker(pool, fake, nil)
	for i := 0; i < 8; i++ {
		makeDue(t, pool, id)
		_, err := w.RunOnce(context.Background())
		require.NoError(t, err)
	}
	require.Equal(t, "failed", getRow(t, pool, id).Status)

	require.NoError(t, db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
		return mail.Resend(ctx, tx, id)
	}))
	r := getRow(t, pool, id)
	require.Equal(t, "queued", r.Status)
	require.Equal(t, 0, r.Attempts)
	require.Nil(t, r.LastError)

	fake.SetErr(nil)
	n, err := w.RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 1, n)
	require.Equal(t, "sent", getRow(t, pool, id).Status)

	require.ErrorIs(t, db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
		return mail.Resend(ctx, tx, uuid.New())
	}), mail.ErrNotFound)
}

// Spec §8.3: tokens are only ever stored hashed. Once a mail is delivered its
// body (which carries the raw link token) is replaced by a marker.
func TestSentEmailBodyIsRedacted(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	fake := &testutil.FakeSender{}
	_, err := mail.NewWorker(pool, fake, nil).RunOnce(context.Background())
	require.NoError(t, err)
	require.Len(t, fake.Sent(), 1)
	require.Contains(t, fake.Sent()[0].HTML, "/invite/abc")

	var subject, kind, to, status, html, text string
	require.NoError(t, pool.QueryRow(context.Background(),
		`SELECT subject, kind, to_email, status, html, text FROM email_outbox WHERE id=$1`, id).
		Scan(&subject, &kind, &to, &status, &html, &text))
	require.Equal(t, "sent", status)
	require.Equal(t, "Undangan bergabung ke PM App", subject)
	require.Equal(t, "invite", kind)
	require.Equal(t, "dev@example.com", strings.ToLower(to))
	require.NotContains(t, html, "abc")
	require.NotContains(t, text, "abc")
	require.Equal(t, mail.RedactedBody, html)
	require.Equal(t, mail.RedactedBody, text)
}

func TestResendOfFailedRowSendsFullBody(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	fake := &testutil.FakeSender{}
	fake.SetErr(errors.New("boom"))
	w := mail.NewWorker(pool, fake, nil)
	for i := 0; i < 8; i++ {
		makeDue(t, pool, id)
		_, err := w.RunOnce(context.Background())
		require.NoError(t, err)
	}
	require.Equal(t, "failed", getRow(t, pool, id).Status)
	var html string
	require.NoError(t, pool.QueryRow(context.Background(), `SELECT html FROM email_outbox WHERE id=$1`, id).Scan(&html))
	require.Contains(t, html, "/invite/abc", "a failed row keeps its body so it can be resent")

	require.NoError(t, db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
		return mail.Resend(ctx, tx, id)
	}))
	fake.SetErr(nil)
	_, err := w.RunOnce(context.Background())
	require.NoError(t, err)
	sent := fake.Sent()
	require.Len(t, sent, 1)
	require.Contains(t, sent[0].HTML, "http://localhost:8780/invite/abc")
	require.Contains(t, sent[0].Text, "http://localhost:8780/invite/abc")
}

func TestPruneSentDeletesOldSentRowsOnly(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	oldSent := enqueue(t, pool, "a")
	newSent := enqueue(t, pool, "b")
	oldFailed := enqueue(t, pool, "c")
	queued := enqueue(t, pool, "d")
	_, err := pool.Exec(ctx, `UPDATE email_outbox SET status='sent', sent_at = now() - interval '31 days' WHERE id=$1`, oldSent)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `UPDATE email_outbox SET status='sent', sent_at = now() - interval '29 days' WHERE id=$1`, newSent)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `UPDATE email_outbox SET status='failed', created_at = now() - interval '40 days' WHERE id=$1`, oldFailed)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `UPDATE email_outbox SET created_at = now() - interval '40 days' WHERE id=$1`, queued)
	require.NoError(t, err)

	n, err := mail.PruneSent(ctx, pool, time.Now().Add(-30*24*time.Hour))
	require.NoError(t, err)
	require.Equal(t, int64(1), n)
	var ids []uuid.UUID
	rows, err := pool.Query(ctx, `SELECT id FROM email_outbox ORDER BY id`)
	require.NoError(t, err)
	for rows.Next() {
		var id uuid.UUID
		require.NoError(t, rows.Scan(&id))
		ids = append(ids, id)
	}
	require.NoError(t, rows.Err())
	require.ElementsMatch(t, []uuid.UUID{newSent, oldFailed, queued}, ids)
}

func TestPruneFailedKeepsALatestRequesterEmail(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	old, young, queued := enqueue(t, pool, "a"), enqueue(t, pool, "b"), enqueue(t, pool, "c")
	_, err := pool.Exec(ctx, `UPDATE email_outbox SET status='failed', created_at = now() - interval '13 months' WHERE id=$1`, old)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `UPDATE email_outbox SET status='failed', created_at = now() - interval '2 months' WHERE id=$1`, young)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `UPDATE email_outbox SET created_at = now() - interval '13 months' WHERE id=$1`, queued)
	require.NoError(t, err)
	n, err := mail.PruneFailed(ctx, pool, time.Now().Add(-365*24*time.Hour))
	require.NoError(t, err)
	require.Equal(t, int64(1), n, "only the old failed row")
	var left int
	require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM email_outbox`).Scan(&left))
	require.Equal(t, 2, left)
}

// A shutdown (ctx cancelled) while a mail is being sent must still record the
// outcome: otherwise the row stays leased and is sent again after the lease.
func TestOutcomeRecordedWhenCtxCancelledDuringSend(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fake := &testutil.FakeSender{OnSend: cancel}
	sl := &statusLog{}
	_, _ = mail.NewWorker(pool, fake, sl.fn).RunOnce(ctx)
	require.Len(t, fake.Sent(), 1)
	r := getRow(t, pool, id)
	require.Equal(t, "sent", r.Status)
	require.Equal(t, []string{"sent"}, sl.statuses())
}

// notifFixture inserts a project, an item, a recipient, a notification and its
// queued notification email (dedupe_key notif:<id>), like notify.Service does.
type notifFixture struct {
	outboxID, userID, projectID uuid.UUID
}

func newNotifEmail(t *testing.T, pool *pgxpool.Pool, private, member bool) notifFixture {
	t.Helper()
	ctx := context.Background()
	f := notifFixture{outboxID: uuid.Must(uuid.NewV7()), userID: uuid.Must(uuid.NewV7()), projectID: uuid.Must(uuid.NewV7())}
	statusID, itemID, notifID := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	exec := func(q string, args ...any) {
		t.Helper()
		_, err := pool.Exec(ctx, q, args...)
		require.NoError(t, err)
	}
	exec(`INSERT INTO users (id,email,name,handle,password_hash,role,avatar_color) VALUES ($1,'u@x.test','U','u','x','member','#000')`, f.userID)
	exec(`INSERT INTO projects (id,key,name,is_private,created_by) VALUES ($1,'NTF','Notif',$2,$3)`, f.projectID, private, f.userID)
	if member {
		exec(`INSERT INTO project_members (project_id,user_id) VALUES ($1,$2)`, f.projectID, f.userID)
	}
	exec(`INSERT INTO statuses (id,project_id,name,category,position,color) VALUES ($1,$2,'To Do','unstarted',1,'#000')`, statusID, f.projectID)
	exec(`INSERT INTO work_items (id,project_id,number,type,title,status_id,sort_key,created_by) VALUES ($1,$2,1,'task','T',$3,'a',$4)`, itemID, f.projectID, statusID, f.userID)
	exec(`INSERT INTO notifications (id,user_id,item_id,kind) VALUES ($1,$2,$3,'assigned')`, notifID, f.userID, itemID)
	exec(`INSERT INTO email_outbox (id,kind,to_email,dedupe_key,subject,html,text,item_id) VALUES ($1,'notification','u@x.test',$2,'s','<p>h</p>','t',$3)`,
		f.outboxID, "notif:"+notifID.String(), itemID)
	return f
}

func requireCancelled(t *testing.T, pool *pgxpool.Pool, f notifFixture, fake *testutil.FakeSender, sl *statusLog, reason string) {
	t.Helper()
	n, err := mail.NewWorker(pool, fake, sl.fn).RunOnce(context.Background())
	require.NoError(t, err)
	require.Equal(t, 1, n)
	r := getRow(t, pool, f.outboxID)
	require.Equal(t, "failed", r.Status)
	require.NotNil(t, r.LastError)
	require.Equal(t, "dibatalkan: "+reason, *r.LastError)
	require.Equal(t, 0, r.Attempts)
	require.Empty(t, fake.Sent())
	require.Empty(t, sl.statuses())
	var tok *uuid.UUID
	require.NoError(t, pool.QueryRow(context.Background(), `SELECT claim_token FROM email_outbox WHERE id=$1`, f.outboxID).Scan(&tok))
	require.Nil(t, tok)
}

func TestWorkerCancelsNotificationEmailForDeactivatedRecipient(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, false, false)
	_, err := pool.Exec(context.Background(), `UPDATE users SET deactivated_at=now() WHERE id=$1`, f.userID)
	require.NoError(t, err)
	requireCancelled(t, pool, f, &testutil.FakeSender{}, &statusLog{}, "penerima nonaktif")
}

func TestWorkerCancelsNotificationEmailWhenRecipientLostAccess(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, true, true)
	_, err := pool.Exec(context.Background(), `DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, f.projectID, f.userID)
	require.NoError(t, err)
	requireCancelled(t, pool, f, &testutil.FakeSender{}, &statusLog{}, "penerima tidak lagi bisa melihat proyek")
}

func TestWorkerCancelsWhenKindTurnedOff(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, false, false) // the notification is of kind 'assigned'
	_, err := pool.Exec(context.Background(), `UPDATE users SET email_notify_kinds='{mentioned}' WHERE id=$1`, f.userID)
	require.NoError(t, err)
	requireCancelled(t, pool, f, &testutil.FakeSender{}, &statusLog{}, "jenis email dimatikan")
}

func TestWorkerSendsNotificationEmailWhenStillAllowed(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, true, true)
	fake := &testutil.FakeSender{}
	_, err := mail.NewWorker(pool, fake, nil).RunOnce(context.Background())
	require.NoError(t, err)
	require.Len(t, fake.Sent(), 1)
	require.Equal(t, "sent", getRow(t, pool, f.outboxID).Status)
}

func TestWorkerStillSendsRequesterEmails(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, true, false) // recipient has no access, but the row is not a notification
	_, err := pool.Exec(context.Background(),
		`UPDATE email_outbox SET kind='awaiting_confirmation', dedupe_key='conf:1' WHERE id=$1`, f.outboxID)
	require.NoError(t, err)
	_, err = pool.Exec(context.Background(), `UPDATE users SET deactivated_at=now(), email_notify_kinds='{}' WHERE id=$1`, f.userID)
	require.NoError(t, err)
	fake := &testutil.FakeSender{}
	_, err = mail.NewWorker(pool, fake, nil).RunOnce(context.Background())
	require.NoError(t, err)
	require.Len(t, fake.Sent(), 1)
	require.Equal(t, "sent", getRow(t, pool, f.outboxID).Status)
}

type blockingSender struct{}

func (blockingSender) Send(ctx context.Context, _, _, _, _ string) error {
	<-ctx.Done()
	return ctx.Err()
}

func TestWorkerSendTimeoutCountsAsAttempt(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	sl := &statusLog{}
	w := mail.NewWorker(pool, blockingSender{}, sl.fn).SetSendTimeout(100 * time.Millisecond)
	_, err := w.RunOnce(context.Background())
	require.NoError(t, err)
	r := getRow(t, pool, id)
	require.Equal(t, 1, r.Attempts)
	require.Equal(t, "queued", r.Status)
	require.Equal(t, []string{"retrying"}, sl.statuses())
}

func TestRedactFailedKeepsRecentAndQueued(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	_, err := pool.Exec(context.Background(), `UPDATE email_outbox SET status='failed', created_at=now()-interval '31 days' WHERE id=$1`, id)
	require.NoError(t, err)
	n, err := mail.RedactFailed(context.Background(), pool, time.Now().Add(-mail.FailedEmailRetention))
	require.NoError(t, err)
	require.EqualValues(t, 1, n)
	n, err = mail.RedactFailed(context.Background(), pool, time.Now().Add(-mail.FailedEmailRetention))
	require.NoError(t, err)
	require.EqualValues(t, 0, n, "already redacted rows are not rewritten")
}

func TestWorkerCancelsNotificationEmailForDeletedItem(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, false, false)
	_, err := pool.Exec(context.Background(), `UPDATE work_items SET deleted_at=now() WHERE project_id=$1`, f.projectID)
	require.NoError(t, err)
	requireCancelled(t, pool, f, &testutil.FakeSender{}, &statusLog{}, "task dihapus")
}

func TestWorkerCancelsNotificationEmailWhenNotificationGone(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, false, false)
	_, err := pool.Exec(context.Background(), `DELETE FROM notifications`)
	require.NoError(t, err)
	requireCancelled(t, pool, f, &testutil.FakeSender{}, &statusLog{}, "notifikasi tidak ada")
}

func TestWorkerSendsNotificationEmailWithUnparsableKey(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, false, false)
	_, err := pool.Exec(context.Background(), `UPDATE email_outbox SET dedupe_key='notif:bukan-uuid' WHERE id=$1`, f.outboxID)
	require.NoError(t, err)
	fake := &testutil.FakeSender{}
	_, err = mail.NewWorker(pool, fake, nil).RunOnce(context.Background())
	require.NoError(t, err)
	require.Len(t, fake.Sent(), 1)
}

// A failing re-check must neither send nor consume an attempt: the row stays
// leased (sending) and is retried after the lease expires.
func TestWorkerRecheckErrorLeavesRowLeased(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, false, false)
	_, err := pool.Exec(context.Background(), `DROP FUNCTION pm_can_view_project(uuid, uuid)`)
	require.NoError(t, err)
	fake := &testutil.FakeSender{}
	sl := &statusLog{}
	_, err = mail.NewWorker(pool, fake, sl.fn).RunOnce(context.Background())
	require.NoError(t, err)
	r := getRow(t, pool, f.outboxID)
	require.Equal(t, "sending", r.Status)
	require.Equal(t, 0, r.Attempts)
	require.Empty(t, fake.Sent())
	require.Empty(t, sl.statuses())
}

// withComment turns the fixture's notification into a 'commented' one that
// points at a fresh comment on the item and returns the comment id.
func withComment(t *testing.T, pool *pgxpool.Pool) uuid.UUID {
	t.Helper()
	ctx := context.Background()
	cid := uuid.Must(uuid.NewV7())
	_, err := pool.Exec(ctx, `INSERT INTO comments (id,item_id,kind,author_user_id,body_text) SELECT $1,id,'member',created_by,'rahasia' FROM work_items`, cid)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `UPDATE notifications SET kind='commented', data=jsonb_build_object('comment_id',$1::text)`, cid.String())
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `UPDATE users SET email_notify_kinds='{commented}'`)
	require.NoError(t, err)
	return cid
}

// The email body was rendered at enqueue: a comment deleted before the send
// (for example while SMTP retries back off) must not go out by email.
func TestWorkerCancelsNotificationEmailForDeletedComment(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, false, false)
	cid := withComment(t, pool)
	_, err := pool.Exec(context.Background(), `UPDATE comments SET deleted_at=now() WHERE id=$1`, cid)
	require.NoError(t, err)
	requireCancelled(t, pool, f, &testutil.FakeSender{}, &statusLog{}, "komentar dihapus")
}

func TestWorkerSendsNotificationEmailForLiveComment(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, false, false)
	withComment(t, pool)
	fake := &testutil.FakeSender{}
	_, err := mail.NewWorker(pool, fake, nil).RunOnce(context.Background())
	require.NoError(t, err)
	require.Len(t, fake.Sent(), 1)
	require.Equal(t, "sent", getRow(t, pool, f.outboxID).Status)
}

func TestWorkerIgnoresMalformedCommentID(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f := newNotifEmail(t, pool, false, false)
	withComment(t, pool)
	_, err := pool.Exec(context.Background(), `UPDATE notifications SET data='{"comment_id":"bukan-uuid"}'`)
	require.NoError(t, err)
	fake := &testutil.FakeSender{}
	_, err = mail.NewWorker(pool, fake, nil).RunOnce(context.Background())
	require.NoError(t, err)
	require.Len(t, fake.Sent(), 1)
	require.Equal(t, "sent", getRow(t, pool, f.outboxID).Status)
}

// newPageNotifEmail is newNotifEmail for a page_mentioned notification: a
// page, the notification targeting it and its queued email.
func newPageNotifEmail(t *testing.T, pool *pgxpool.Pool) (f notifFixture, pageID, notifID uuid.UUID) {
	t.Helper()
	ctx := context.Background()
	f = notifFixture{outboxID: uuid.Must(uuid.NewV7()), userID: uuid.Must(uuid.NewV7()), projectID: uuid.Must(uuid.NewV7())}
	pageID, notifID = uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	exec := func(q string, args ...any) {
		t.Helper()
		_, err := pool.Exec(ctx, q, args...)
		require.NoError(t, err)
	}
	exec(`INSERT INTO users (id,email,name,handle,password_hash,role,avatar_color,email_notify_kinds) VALUES ($1,'u@x.test','U','u','x','member','#000','{mentioned}')`, f.userID)
	exec(`INSERT INTO projects (id,key,name,created_by) VALUES ($1,'NTF','Notif',$2)`, f.projectID, f.userID)
	exec(`INSERT INTO pages (id,project_id,title,sort_key,created_by) VALUES ($1,$2,'Rapat','a0',$3)`, pageID, f.projectID, f.userID)
	exec(`INSERT INTO notifications (id,user_id,page_id,kind) VALUES ($1,$2,$3,'page_mentioned')`, notifID, f.userID, pageID)
	exec(`INSERT INTO email_outbox (id,kind,to_email,dedupe_key,subject,html,text) VALUES ($1,'notification','u@x.test',$2,'s','<p>h</p>','t')`,
		f.outboxID, "notif:"+notifID.String())
	return f, pageID, notifID
}

func emailBlock(t *testing.T, pool *pgxpool.Pool, notifID uuid.UUID) string {
	t.Helper()
	reason, err := dbq.New(pool).NotificationEmailBlock(context.Background(), notifID)
	require.NoError(t, err, "a page notification has a row (no inner join on work_items)")
	return reason
}

func TestEmailBlockPageDeleted(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f, pageID, notifID := newPageNotifEmail(t, pool)
	assert.Equal(t, "", emailBlock(t, pool, notifID))
	_, err := pool.Exec(context.Background(), `UPDATE pages SET deleted_at=now() WHERE id=$1`, pageID)
	require.NoError(t, err)
	assert.Equal(t, "halaman dihapus", emailBlock(t, pool, notifID))
	requireCancelled(t, pool, f, &testutil.FakeSender{}, &statusLog{}, "halaman dihapus")
}

func TestEmailBlockPageMentionPreference(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f, _, notifID := newPageNotifEmail(t, pool)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `UPDATE users SET email_notify_kinds='{}' WHERE id=$1`, f.userID)
	require.NoError(t, err)
	assert.Equal(t, "jenis email dimatikan", emailBlock(t, pool, notifID))
	_, err = pool.Exec(ctx, `UPDATE users SET email_notify_kinds='{mentioned}' WHERE id=$1`, f.userID)
	require.NoError(t, err)
	assert.Equal(t, "", emailBlock(t, pool, notifID), "page_mentioned follows the mentioned preference")

	// And the worker actually sends it.
	fake := &testutil.FakeSender{}
	_, err = mail.NewWorker(pool, fake, nil).RunOnce(ctx)
	require.NoError(t, err)
	require.Len(t, fake.Sent(), 1)
	require.Equal(t, "sent", getRow(t, pool, f.outboxID).Status)
}

func TestEmailBlockPageVisibility(t *testing.T) {
	pool := testutil.NewTestDB(t)
	f, _, notifID := newPageNotifEmail(t, pool)
	_, err := pool.Exec(context.Background(), `UPDATE projects SET is_private=true WHERE id=$1`, f.projectID)
	require.NoError(t, err)
	assert.Equal(t, "penerima tidak lagi bisa melihat proyek", emailBlock(t, pool, notifID))
}

func TestNotificationSubjectOverride(t *testing.T) {
	r := mail.NewRenderer("pm-app", "http://x")
	subject, _, _, err := r.Render("notification", mail.NotificationData{Key: "BIL-1", Title: "Judul", Summary: "Budi menugaskan Anda", Link: "http://x/n"})
	require.NoError(t, err)
	assert.Equal(t, "[BIL-1] Budi menugaskan Anda", subject, "empty Subject: unchanged")
	subject, _, _, err = r.Render("notification", mail.NotificationData{
		Key: "BIL", Title: "Rapat", Summary: "Budi menyebut Anda", Link: "http://x/p", Subject: `Budi menyebut Anda di halaman "Rapat"`,
	})
	require.NoError(t, err)
	assert.Equal(t, `Budi menyebut Anda di halaman "Rapat"`, subject)
	subject, _, _, err = r.Render("notification", mail.NotificationData{Key: "BIL", Summary: "s", Subject: "a\r\nBcc: x@y.z"})
	require.NoError(t, err)
	assert.NotContains(t, subject, "\n", "the override is one line too")
	assert.NotContains(t, subject, "\r")
	// An override that is only whitespace falls back to "[Key] Summary".
	subject, _, _, err = r.Render("notification", mail.NotificationData{Key: "BIL-1", Summary: "Budi menugaskan Anda", Subject: " \r\n\t "})
	require.NoError(t, err)
	assert.Equal(t, "[BIL-1] Budi menugaskan Anda", subject)
}
