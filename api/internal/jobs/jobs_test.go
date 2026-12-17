package jobs_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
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

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
	"pmapp/internal/jobs"
	"pmapp/internal/mail"
	"pmapp/internal/server"
	"pmapp/internal/storage"
	"pmapp/internal/testutil"
	"pmapp/internal/workflow"
)

const baseURL = "http://localhost:8780"

type env struct {
	t         *testing.T
	pool      *pgxpool.Pool
	h         http.Handler
	wf        *workflow.Service
	c         *http.Cookie
	projectID uuid.UUID
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	wf := workflow.New(mail.NewRenderer("pm-app", baseURL), baseURL, nil)
	e := &env{t: t, pool: pool, wf: wf}
	e.h = server.New(server.Deps{
		Pool: pool, BaseURL: baseURL, Workflow: wf,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	require.NoError(t, db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
		_, err := auth.CreateUser(ctx, tx, auth.NewUser{Email: "a@x.test", Name: "Admin", Password: "rahasia123", Role: "admin"})
		return err
	}))
	rec := e.do("POST", "/api/auth/login", `{"email":"a@x.test","password":"rahasia123"}`, nil)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	for _, c := range rec.Result().Cookies() {
		if c.Name == "pm_session" {
			e.c = c
		}
	}
	require.NotNil(t, e.c)
	rec = e.do("POST", "/api/projects", `{"name":"Billing","key":"BIL"}`, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var p struct{ ID uuid.UUID }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
	e.projectID = p.ID
	return e
}

func (e *env) do(method, path, body string, c *http.Cookie) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e *env) status(category string) uuid.UUID {
	e.t.Helper()
	st, err := dbq.New(e.pool).StatusByCategory(context.Background(), dbq.StatusByCategoryParams{ProjectID: e.projectID, Category: category})
	require.NoError(e.t, err)
	return st.ID
}

// awaiting creates an item with a requester and moves it to the awaiting
// column; it returns the item and its pending confirmation id.
func (e *env) awaiting() (items.DTO, uuid.UUID) {
	e.t.Helper()
	rec := e.do("POST", "/api/projects/"+e.projectID.String()+"/items", `{"title":"Cetak laporan","requester_email":"p@x.test"}`, e.c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	rec = e.do("POST", "/api/items/"+d.ID.String()+"/move", `{"status_id":"`+e.status("done").String()+`"}`, e.c)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var cid uuid.UUID
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT id FROM confirmations WHERE item_id=$1 AND status='pending'`, d.ID).Scan(&cid))
	return d, cid
}

func (e *env) age(confirmationID uuid.UUID, expiresIn time.Duration) {
	e.t.Helper()
	_, err := e.pool.Exec(context.Background(),
		`UPDATE confirmations SET expires_at = now() + $2::interval, created_at = now() + $2::interval - interval '7 days' WHERE id=$1`,
		confirmationID, expiresIn.String())
	require.NoError(e.t, err)
}

func (e *env) count(q string, args ...any) int {
	e.t.Helper()
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

func (e *env) itemCategory(id uuid.UUID) string {
	e.t.Helper()
	var c string
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT s.category FROM work_items i JOIN statuses s ON s.id=i.status_id WHERE i.id=$1`, id).Scan(&c))
	return c
}

func (e *env) confStatus(id uuid.UUID) string {
	e.t.Helper()
	var s string
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT status FROM confirmations WHERE id=$1`, id).Scan(&s))
	return s
}

func TestExpireDueClosesAfter7Days(t *testing.T) {
	e := newEnv(t)
	d, cid := e.awaiting()
	e.age(cid, -time.Minute) // created 7d+1m ago

	n, err := jobs.ExpireDue(context.Background(), e.pool, e.wf, time.Now())
	require.NoError(t, err)
	require.Equal(t, 1, n)
	require.Equal(t, "done", e.itemCategory(d.ID))
	require.Equal(t, "expired", e.confStatus(cid))

	var label *string
	var raw []byte
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT actor_label, data FROM activities WHERE item_id=$1 AND kind='confirmation_expired'`, d.ID).Scan(&label, &raw))
	require.Equal(t, "Sistem", *label)
	var data map[string]any
	require.NoError(t, json.Unmarshal(raw, &data))
	require.Equal(t, "ditutup otomatis, tidak ada respons pemohon", data["reason"])

	// A second run has nothing left to do.
	n, err = jobs.ExpireDue(context.Background(), e.pool, e.wf, time.Now())
	require.NoError(t, err)
	require.Equal(t, 0, n)
}

func TestExpireDueIgnoresFresh(t *testing.T) {
	e := newEnv(t)
	d, cid := e.awaiting()
	e.age(cid, time.Hour)

	n, err := jobs.ExpireDue(context.Background(), e.pool, e.wf, time.Now())
	require.NoError(t, err)
	require.Equal(t, 0, n)
	require.Equal(t, "awaiting_confirmation", e.itemCategory(d.ID))
	require.Equal(t, "pending", e.confStatus(cid))
}

func TestExpireDueSkipsDeletedItem(t *testing.T) {
	e := newEnv(t)
	d, cid := e.awaiting()
	e.age(cid, -time.Minute)
	// Soft-delete directly, leaving the confirmation pending: the job's own
	// guard must hold even if delete's cancel were missing.
	_, err := e.pool.Exec(context.Background(), `UPDATE work_items SET deleted_at=now() WHERE id=$1`, d.ID)
	require.NoError(t, err)

	n, err := jobs.ExpireDue(context.Background(), e.pool, e.wf, time.Now())
	require.NoError(t, err)
	require.Equal(t, 0, n)
	require.Equal(t, "pending", e.confStatus(cid))
	require.Equal(t, 0, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='confirmation_expired'`, d.ID))
}

func TestExpireDueSkipsItemMovedOutOfAwaiting(t *testing.T) {
	e := newEnv(t)
	d, cid := e.awaiting()
	e.age(cid, -time.Minute)
	_, err := e.pool.Exec(context.Background(), `UPDATE work_items SET status_id=$2 WHERE id=$1`, d.ID, e.status("started"))
	require.NoError(t, err)

	n, err := jobs.ExpireDue(context.Background(), e.pool, e.wf, time.Now())
	require.NoError(t, err)
	require.Equal(t, 0, n)
	require.Equal(t, "started", e.itemCategory(d.ID))
	require.Equal(t, "pending", e.confStatus(cid))
}

func TestExpireJobConcurrentRunnersSingleEffect(t *testing.T) {
	e := newEnv(t)
	d, cid := e.awaiting()
	e.age(cid, -time.Minute)
	evBefore := e.count(`SELECT count(*) FROM project_events WHERE type='item.updated' AND entity_id IS NOT NULL`)

	var wg sync.WaitGroup
	var total atomic.Int64
	errs := make(chan error, 8)
	start := make(chan struct{})
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			n, err := jobs.ExpireDue(context.Background(), e.pool, e.wf, time.Now())
			total.Add(int64(n))
			errs <- err
		}()
	}
	close(start)
	wg.Wait()
	close(errs)
	for err := range errs {
		require.NoError(t, err)
	}

	require.EqualValues(t, 1, total.Load(), "exactly one runner makes the transition")
	require.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='confirmation_expired'`, d.ID))
	require.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='status_changed' AND data->'to'->>'category'='done'`, d.ID))
	require.Equal(t, evBefore+1, e.count(`SELECT count(*) FROM project_events WHERE type='item.updated' AND entity_id IS NOT NULL`))
	require.Equal(t, "expired", e.confStatus(cid))
	require.Equal(t, "done", e.itemCategory(d.ID))
}

// advisoryHeld counts sessions holding the advisory lock key (keys here fit
// in 32 bits, so classid is 0 and objid is the key).
func (e *env) advisoryHeld(key int64) int {
	e.t.Helper()
	return e.count(`SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND classid=0 AND objid=$1::oid AND objsubid=1
		AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`, key)
}

func TestRunnerSkipsTickWhileLockHeld(t *testing.T) {
	e := newEnv(t)
	var ran atomic.Int32
	job := jobs.Job{Name: "probe", LockID: 987001, Run: func(context.Context) error { ran.Add(1); return nil }}
	r := jobs.NewRunner(e.pool, []jobs.Job{job})

	// Another "container" holds the session-level lock.
	other, err := e.pool.Acquire(context.Background())
	require.NoError(t, err)
	var got bool
	require.NoError(t, other.QueryRow(context.Background(), `SELECT pg_try_advisory_lock($1)`, job.LockID).Scan(&got))
	require.True(t, got)

	jobs.Tick(r, context.Background(), job)
	require.EqualValues(t, 0, ran.Load(), "tick must be skipped while the lock is held elsewhere")

	_, err = other.Exec(context.Background(), `SELECT pg_advisory_unlock($1)`, job.LockID)
	require.NoError(t, err)
	other.Release()

	jobs.Tick(r, context.Background(), job)
	require.EqualValues(t, 1, ran.Load())
	// Session locks are re-entrant and the pool reuses the idle connection, so
	// check pg_locks: nothing may hold the key after the tick.
	require.Equal(t, 0, e.advisoryHeld(job.LockID), "advisory lock leaked after tick")
	jobs.Tick(r, context.Background(), job)
	require.EqualValues(t, 2, ran.Load())
}

func TestRunnerRecoversFromPanicAndError(t *testing.T) {
	e := newEnv(t)
	var ran atomic.Int32
	panicky := jobs.Job{Name: "panicky", LockID: 987002, Run: func(context.Context) error { ran.Add(1); panic("boom") }}
	failing := jobs.Job{Name: "failing", LockID: 987003, Run: func(context.Context) error { ran.Add(1); return context.DeadlineExceeded }}
	r := jobs.NewRunner(e.pool, []jobs.Job{panicky, failing})
	require.NotPanics(t, func() {
		jobs.Tick(r, context.Background(), panicky)
		jobs.Tick(r, context.Background(), panicky) // lock was released despite the panic
		jobs.Tick(r, context.Background(), failing)
	})
	require.EqualValues(t, 3, ran.Load())
	require.Equal(t, 0, e.advisoryHeld(panicky.LockID), "lock leaked after panic")
	require.Equal(t, 0, e.advisoryHeld(failing.LockID), "lock leaked after error")
}

func TestRunnerRunsJobsOnStartAndOnInterval(t *testing.T) {
	e := newEnv(t)
	var ran atomic.Int32
	job := jobs.Job{Name: "fast", LockID: 987004, Interval: 30 * time.Millisecond, Run: func(context.Context) error { ran.Add(1); return nil }}
	r := jobs.NewRunner(e.pool, []jobs.Job{job})
	r.StartDelay = 5 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.Run(ctx); close(done) }()
	require.Eventually(t, func() bool { return ran.Load() >= 3 }, 3*time.Second, 10*time.Millisecond)
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not return after cancel")
	}
}

func TestDefaultJobsPruneCutoffIs30Days(t *testing.T) {
	e := newEnv(t)
	var cutoff atomic.Value
	prune := func(_ context.Context, _ *pgxpool.Pool, olderThan time.Time) (int64, error) {
		cutoff.Store(olderThan)
		return 0, nil
	}
	js := jobs.DefaultJobs(jobs.Deps{Pool: e.pool, Workflow: e.wf, Prune: prune})
	require.Len(t, js, 8)
	require.Equal(t, time.Minute, js[0].Interval)
	require.Equal(t, 6*time.Hour, js[1].Interval)
	locks := map[int64]string{}
	for _, j := range js {
		_, dup := locks[j.LockID]
		require.False(t, dup, "job %s reuses the lock of %s", j.Name, locks[j.LockID])
		locks[j.LockID] = j.Name
	}

	before := time.Now()
	require.NoError(t, js[1].Run(context.Background()))
	got := cutoff.Load().(time.Time)
	require.WithinDuration(t, before.Add(-30*24*time.Hour), got, 5*time.Second)
}

// TestExpireConcurrentRunnersBlockedOnItemLock forces the overlap: both runs
// are parked on the item lock when it is released, so both reach Move with the
// same due round and only the pending/ErrStale recheck keeps the effect single.
func TestExpireConcurrentRunnersBlockedOnItemLock(t *testing.T) {
	e := newEnv(t)
	d, cid := e.awaiting()
	e.age(cid, -time.Minute)
	updatedBefore := e.count(`SELECT count(*) FROM project_events WHERE type='item.updated'`)

	ctx := context.Background()
	holder, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	_, err = holder.Exec(ctx, `SELECT id FROM work_items WHERE id=$1 FOR UPDATE`, d.ID)
	require.NoError(t, err)

	var total atomic.Int64
	errs := make(chan error, 2)
	for range 2 {
		go func() {
			n, err := jobs.ExpireDue(ctx, e.pool, e.wf, time.Now())
			total.Add(int64(n))
			errs <- err
		}()
	}
	require.Eventually(t, func() bool {
		return e.count(`SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`) >= 2
	}, 10*time.Second, 20*time.Millisecond, "both runners must be blocked on locks")
	require.NoError(t, holder.Commit(ctx))
	for range 2 {
		require.NoError(t, <-errs)
	}

	require.EqualValues(t, 1, total.Load(), "exactly one transition")
	require.Equal(t, 1, e.count(`SELECT count(*) FROM activities WHERE item_id=$1 AND kind='confirmation_expired'`, d.ID))
	require.Equal(t, updatedBefore+1, e.count(`SELECT count(*) FROM project_events WHERE type='item.updated'`))
	require.Equal(t, "done", e.itemCategory(d.ID))
}

// The 6-hourly prune job also deletes sent outbox rows older than 12 months,
// keeping each item's latest requester email (it backs requester.last_email).
func TestPruneJobDeletesOldSentEmails(t *testing.T) {
	e := newEnv(t)
	d, _ := e.awaiting()
	// A second, older requester email for the same item, and an unrelated one.
	_, err := e.pool.Exec(context.Background(), `
		INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, item_id, status, sent_at, created_at)
		VALUES (gen_random_uuid(), 'awaiting_confirmation', 'p@x.test', 'older', 's', 'h', 't', $1, 'sent', now() - interval '400 days', now() - interval '400 days'),
		       (gen_random_uuid(), 'invite', 'q@x.test', 'invite-old', 's', 'h', 't', NULL, 'sent', now() - interval '370 days', now() - interval '370 days'),
		       (gen_random_uuid(), 'invite', 'r@x.test', 'invite-new', 's', 'h', 't', NULL, 'sent', now() - interval '360 days', now() - interval '360 days')`, d.ID)
	require.NoError(t, err)
	// The item's latest requester email was sent long ago too.
	_, err = e.pool.Exec(context.Background(),
		`UPDATE email_outbox SET status='sent', sent_at = now() - interval '380 days' WHERE item_id=$1 AND dedupe_key <> 'older'`, d.ID)
	require.NoError(t, err)

	noop := func(context.Context, *pgxpool.Pool, time.Time) (int64, error) { return 0, nil }
	require.NoError(t, jobs.DefaultJobs(jobs.Deps{Pool: e.pool, Workflow: e.wf, Prune: noop})[1].Run(context.Background()))

	require.Equal(t, 0, e.count(`SELECT count(*) FROM email_outbox WHERE dedupe_key IN ('older', 'invite-old')`))
	require.Equal(t, 1, e.count(`SELECT count(*) FROM email_outbox WHERE dedupe_key = 'invite-new'`))
	require.Equal(t, 1, e.count(`SELECT count(*) FROM email_outbox WHERE item_id=$1`, d.ID))
}

func TestPruneJobRedactsOldFailedEmails(t *testing.T) {
	e := newEnv(t)
	_, err := e.pool.Exec(context.Background(), `
		INSERT INTO email_outbox (id, kind, to_email, dedupe_key, subject, html, text, status, last_error, created_at)
		VALUES (gen_random_uuid(), 'invite', 'a@x.test', 'f-old', 's', 'h', 't', 'failed', 'smtp down', now() - interval '31 days'),
		       (gen_random_uuid(), 'notification', 'b@x.test', 'f-cancel', 's', 'h', 't', 'failed', 'dibatalkan: penerima nonaktif', now() - interval '31 days'),
		       (gen_random_uuid(), 'invite', 'c@x.test', 'f-new', 's', 'h', 't', 'failed', 'smtp down', now() - interval '29 days'),
		       (gen_random_uuid(), 'invite', 'd@x.test', 'q-old', 's', 'h', 't', 'queued', NULL, now() - interval '31 days')`)
	require.NoError(t, err)
	noop := func(context.Context, *pgxpool.Pool, time.Time) (int64, error) { return 0, nil }
	require.NoError(t, jobs.DefaultJobs(jobs.Deps{Pool: e.pool, Workflow: e.wf, Prune: noop})[1].Run(context.Background()))

	red := `html = $1 AND text = $1`
	require.Equal(t, 2, e.count(`SELECT count(*) FROM email_outbox WHERE dedupe_key IN ('f-old','f-cancel') AND `+red, mail.RedactedBody))
	require.Equal(t, 0, e.count(`SELECT count(*) FROM email_outbox WHERE dedupe_key IN ('f-new','q-old') AND `+red, mail.RedactedBody))
	require.Equal(t, 1, e.count(`SELECT count(*) FROM email_outbox WHERE dedupe_key='f-old' AND last_error='smtp down'`))
	require.Equal(t, 1, e.count(`SELECT count(*) FROM email_outbox WHERE dedupe_key='f-cancel' AND last_error='dibatalkan: penerima nonaktif'`))
}

func TestDefaultJobsRegisterUnsnooze(t *testing.T) {
	e := newEnv(t)
	var found []jobs.Job
	for _, j := range jobs.DefaultJobs(jobs.Deps{Pool: e.pool, Workflow: e.wf}) {
		if j.Name == "unsnooze-intake" {
			found = append(found, j)
		}
	}
	require.Len(t, found, 1)
	require.Equal(t, int64(0x706d_0004), found[0].LockID)
	require.Equal(t, 10*time.Minute, found[0].Interval)
	require.NoError(t, found[0].Run(context.Background()), "runs with nothing to do")
}

func TestDefaultJobsRegisterAutoArchive(t *testing.T) {
	e := newEnv(t)
	var found []jobs.Job
	for _, j := range jobs.DefaultJobs(jobs.Deps{Pool: e.pool, Workflow: e.wf}) {
		if j.Name == "auto-archive" {
			found = append(found, j)
		}
	}
	require.Len(t, found, 1)
	require.Equal(t, int64(0x706d_0003), found[0].LockID)
	require.Equal(t, time.Hour, found[0].Interval)
	require.NoError(t, found[0].Run(context.Background()), "runs with nothing to do")
}

func (e *env) statusID(name string) uuid.UUID {
	e.t.Helper()
	var id uuid.UUID
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT id FROM statuses WHERE project_id=$1 AND name=$2`, e.projectID, name).Scan(&id))
	return id
}

func (e *env) itemStatus(id uuid.UUID) uuid.UUID {
	e.t.Helper()
	var st uuid.UUID
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT status_id FROM work_items WHERE id=$1`, id).Scan(&st))
	return st
}

// Spec §5.1 / Backend-review M1: the expiry resolves its done status under
// the project lock, so a Done deleted while the job waits for the lock is
// never used.
func TestExpiryUsesDoneResolvedUnderLock(t *testing.T) {
	e := newEnv(t)
	rec := e.do("POST", "/api/projects/"+e.projectID.String()+"/statuses", `{"name":"Selesai Lama","category":"done","color":"#22c55e"}`, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	old := e.statusID("Selesai Lama")
	d, cid := e.awaiting()
	e.age(cid, -time.Minute)

	// A status delete holds the project lock while the job looks for Done.
	ctx := context.Background()
	holder, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = holder.Rollback(ctx) }()
	_, err = holder.Exec(ctx, `SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE`, e.projectID)
	require.NoError(t, err)
	_, err = holder.Exec(ctx, `DELETE FROM statuses WHERE id=$1`, e.statusID("Done"))
	require.NoError(t, err)
	type result struct {
		n   int
		err error
	}
	out := make(chan result, 1)
	go func() {
		n, err := jobs.ExpireDue(ctx, e.pool, e.wf, time.Now())
		out <- result{n, err}
	}()
	require.Eventually(t, func() bool {
		return e.count(`SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`) >= 1
	}, 10*time.Second, 20*time.Millisecond, "the job must wait on the project lock")
	require.NoError(t, holder.Commit(ctx))
	res := <-out
	require.NoError(t, res.err)
	require.Equal(t, 1, res.n)
	assert.Equal(t, old, e.itemStatus(d.ID))
	assert.Equal(t, "expired", e.confStatus(cid))

	// After a status delete through the API: "Selesai Lama" goes, its items
	// move to "Selesai Baru", and the next expiry lands there too.
	rec = e.do("POST", "/api/projects/"+e.projectID.String()+"/statuses", `{"name":"Selesai Baru","category":"done","color":"#22c55e"}`, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	newer := e.statusID("Selesai Baru")
	d2, cid2 := e.awaiting()
	e.age(cid2, -time.Minute)
	rec = e.do("DELETE", "/api/statuses/"+old.String()+"?move_to="+newer.String(), "", e.c)
	require.Equal(t, 204, rec.Code, rec.Body.String())
	assert.Equal(t, newer, e.itemStatus(d.ID))
	n, err := jobs.ExpireDue(ctx, e.pool, e.wf, time.Now())
	require.NoError(t, err)
	require.Equal(t, 1, n)
	assert.Equal(t, newer, e.itemStatus(d2.ID))
}

func TestDefaultJobsRegisterSweep(t *testing.T) {
	e := newEnv(t)
	find := func(js []jobs.Job) *jobs.Job {
		for i := range js {
			if js[i].Name == "attachment-sweep" {
				return &js[i]
			}
		}
		return nil
	}
	assert.Nil(t, find(jobs.DefaultJobs(jobs.Deps{Pool: e.pool, Workflow: e.wf})), "no store: no sweep")
	ds, err := storage.NewDiskStore(t.TempDir())
	require.NoError(t, err)
	j := find(jobs.DefaultJobs(jobs.Deps{Pool: e.pool, Workflow: e.wf, Store: ds}))
	require.NotNil(t, j)
	assert.Equal(t, int64(0x706d_0005), j.LockID)
	assert.Equal(t, 6*time.Hour, j.Interval)
	require.NoError(t, j.Run(context.Background()), "an empty store sweeps cleanly")
}

// X-4: new jobs go after the existing ones and before the optional sweep.
func TestDefaultJobsTokenHousekeeping(t *testing.T) {
	e := newEnv(t)
	ds, err := storage.NewDiskStore(t.TempDir())
	require.NoError(t, err)
	js := jobs.DefaultJobs(jobs.Deps{Pool: e.pool, Workflow: e.wf, Store: ds})
	require.Len(t, js, 9)
	assert.Equal(t, "attachment-sweep", js[8].Name)
	j := js[5]
	assert.Equal(t, "token-housekeeping", j.Name)
	assert.Equal(t, 24*time.Hour, j.Interval)
	assert.EqualValues(t, 0x706d_0009, j.LockID)
	ids := map[int64]string{}
	for _, j := range js {
		assert.Empty(t, ids[j.LockID], "lock id of %s is unique", j.Name)
		ids[j.LockID] = j.Name
	}

	owner := uuid.Must(uuid.NewV7())
	_, err = e.pool.Exec(context.Background(), `INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
		VALUES ($1, 'tok@x.test', 'Tok', 'tokhk', 'h', 'member', '#000')`, owner)
	require.NoError(t, err)
	testutil.InsertAPIToken(t, e.pool, owner, testutil.TokenOpts{ExpiresAt: time.Now().Add(-31 * 24 * time.Hour)})
	testutil.InsertAPIToken(t, e.pool, owner, testutil.TokenOpts{})
	require.NoError(t, j.Run(context.Background()))
	var n int
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT count(*) FROM api_tokens`).Scan(&n))
	assert.Equal(t, 1, n)
}

// X-4: after the existing jobs and before the optional sweep.
func TestDefaultJobsWebhookHousekeeping(t *testing.T) {
	e := newEnv(t)
	js := jobs.DefaultJobs(jobs.Deps{Pool: e.pool, Workflow: e.wf})
	j := js[6]
	assert.Equal(t, "webhook-housekeeping", j.Name)
	assert.Equal(t, 10*time.Minute, j.Interval)
	assert.EqualValues(t, 0x706d_0008, j.LockID)

	// It records what a prune by a Fase 2 image left behind.
	_, err := e.pool.Exec(context.Background(), `WITH p AS (UPDATE projects SET event_seq = 9 WHERE NOT is_system RETURNING id, created_by),
		d AS (DELETE FROM project_events)
		INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		SELECT gen_random_uuid(), id, created_by, 'https://x.example.com', 's', 'active', 4 FROM p LIMIT 1`)
	require.NoError(t, err)
	require.NoError(t, j.Run(context.Background()))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM webhooks WHERE gap_from_seq = 5 AND gap_to_seq = 9 AND gap_reason = 'pruned' AND last_seq = 9`))
}

// Fase 3 jobs go after the existing ones and before the optional attachment
// sweep (X-4, P22), so the indexes the tests above use stay put and the
// sweep stays last.
func TestDefaultJobsOrderKeepsIndexes(t *testing.T) {
	e := newEnv(t)
	names := func(js []jobs.Job) []string {
		var out []string
		for _, j := range js {
			out = append(out, j.Name)
		}
		return out
	}
	js := jobs.DefaultJobs(jobs.Deps{Pool: e.pool, Workflow: e.wf})
	require.Equal(t, []string{"expire-confirmations", "prune-events", "unsnooze-intake", "auto-archive", "page-housekeeping", "token-housekeeping", "webhook-housekeeping", "audit-retention"}, names(js))
	ph := js[4]
	assert.Equal(t, int64(0x706d_0006), ph.LockID)
	assert.Equal(t, 6*time.Hour, ph.Interval)
	require.NoError(t, ph.Run(context.Background()), "runs with nothing to do")

	ds, err := storage.NewDiskStore(t.TempDir())
	require.NoError(t, err)
	js = jobs.DefaultJobs(jobs.Deps{Pool: e.pool, Workflow: e.wf, Store: ds})
	require.Equal(t, []string{"expire-confirmations", "prune-events", "unsnooze-intake", "auto-archive", "page-housekeeping", "token-housekeeping", "webhook-housekeeping", "audit-retention", "attachment-sweep"}, names(js))
	locks := map[int64]bool{}
	for _, j := range js {
		assert.False(t, locks[j.LockID], "lock %x reused", j.LockID)
		locks[j.LockID] = true
	}
}
