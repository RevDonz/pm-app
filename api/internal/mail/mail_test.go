package mail_test

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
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

func TestWorkerOnStatusErrorRollsBackOutcome(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := enqueue(t, pool, "invite:1")
	fake := &testutil.FakeSender{}
	sl := &statusLog{err: errors.New("hook failed")}
	_, err := mail.NewWorker(pool, fake, sl.fn).RunOnce(context.Background())
	require.NoError(t, err)
	// Outcome rolled back: still leased as sending, not sent.
	r := getRow(t, pool, id)
	require.Equal(t, "sending", r.Status)
	require.Equal(t, 0, r.Attempts)
	require.Greater(t, r.DelaySecs, 200.0)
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
