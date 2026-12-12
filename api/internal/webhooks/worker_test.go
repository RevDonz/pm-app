package webhooks_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/server"
	"pmapp/internal/storage"
	"pmapp/internal/testutil/apienv"
	"pmapp/internal/webhooks"
)

// patience bounds every wait for something that must happen: the host is
// shared, so only its absence is a failure, not a slow run.
const patience = 30 * time.Second

// clock is the worker's Now. It stands still unless a test moves it.
type clock struct {
	mu sync.Mutex
	t  time.Time
}

func newClock() *clock { return &clock{t: time.Now().Truncate(time.Microsecond)} }

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) Set(t time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = t
}

// hit is one request a receiver got.
type hit struct {
	path, event, delivery, signature string
	seq                              int64 // 0: null
	body                             []byte
	at                               time.Time
}

// receiver is an httptest server that records its requests. reply, if set,
// answers the n-th one (from 0); it may block.
type receiver struct {
	*httptest.Server
	mu    sync.Mutex
	hits  []hit
	reply func(n int, h hit) int
}

func newReceiver(t *testing.T, reply func(n int, h hit) int) *receiver {
	t.Helper()
	r := &receiver{reply: reply}
	quit := make(chan struct{})
	r.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		var env struct{ Seq *int64 }
		_ = json.Unmarshal(body, &env)
		h := hit{path: req.URL.Path, event: req.Header.Get("X-PM-Event"), delivery: req.Header.Get("X-PM-Delivery"),
			signature: req.Header.Get("X-PM-Signature"), body: body, at: time.Now()}
		if env.Seq != nil {
			h.seq = *env.Seq
		}
		r.mu.Lock()
		n := len(r.hits)
		r.hits = append(r.hits, h)
		r.mu.Unlock()
		status := http.StatusOK
		if r.reply != nil {
			answer := make(chan int, 1)
			go func() { answer <- r.reply(n, h) }()
			select {
			case status = <-answer:
			case <-quit: // the test is over, perhaps with a gate still shut
			}
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, "ISI-RESPONS")
	}))
	t.Cleanup(func() { close(quit); r.Close() })
	return r
}

func (r *receiver) got() []hit {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.hits)
}

func (r *receiver) wait(t *testing.T, n int) []hit {
	t.Helper()
	eventually(t, func() bool { return len(r.got()) >= n }, "%d requests", n)
	return r.got()
}

func eventually(t *testing.T, ok func() bool, msg string, args ...any) {
	t.Helper()
	require.Eventually(t, ok, patience, 10*time.Millisecond, append([]any{msg}, args...)...)
}

func always(status int) func(int, hit) int { return func(int, hit) int { return status } }

// gate blocks a receiver's answers until opened.
type gate struct {
	c    chan struct{}
	once sync.Once
}

func newGate(t *testing.T) *gate {
	g := &gate{c: make(chan struct{})}
	t.Cleanup(g.open)
	return g
}
func (g *gate) open() { g.once.Do(func() { close(g.c) }) }
func (g *gate) wait() { <-g.c }

// workerEnv is a hookEnv whose api publishes events to the notifier and
// whose guard reaches loopback.
type workerEnv struct {
	*hookEnv
	guard *webhooks.Guard
	w     *webhooks.Worker
}

// newWorkerEnv makes the env and a worker that is not running yet, with the
// default schedule but quick polls.
func newWorkerEnv(t *testing.T, mod func(c *webhooks.WorkerConfig)) *workerEnv {
	t.Helper()
	e := &workerEnv{hookEnv: newHookEnv(t), guard: webhooks.NewGuard(nil, true)}
	cfg := webhooks.DefaultWorkerConfig()
	cfg.Poll, cfg.LeaderRetry = 100*time.Millisecond, 200*time.Millisecond
	if mod != nil {
		mod(&cfg)
	}
	e.w = webhooks.NewWorker(e.Pool, e.guard, e.notifier, apienv.BaseURL, cfg)

	ctx, cancel := context.WithCancel(context.Background())
	d := events.NewDispatcher(e.Pool, events.MultiPublisher{e.notifier})
	require.NoError(t, d.Start(ctx))
	var wg sync.WaitGroup
	wg.Go(func() { d.Run(ctx) })
	wg.Go(func() { e.notifier.Run(ctx) })
	t.Cleanup(func() { cancel(); wg.Wait() })

	store, err := storage.NewDiskStore(t.TempDir())
	require.NoError(t, err)
	e.H = server.New(server.Deps{Pool: e.Pool, Store: store, BaseURL: apienv.BaseURL, Workflow: e.WF, Dispatcher: d,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
		WebhookGuard:   e.guard, WebhookNotifier: e.notifier, WebhookWorker: e.w})
	return e
}

// run starts w and returns how to stop it and wait for its end.
func run(t *testing.T, w *webhooks.Worker) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	ended := make(chan struct{})
	go func() { defer close(ended); w.Run(ctx) }()
	stop = func() { cancel(); <-ended }
	t.Cleanup(stop)
	return stop
}

// to creates a webhook to url over the API.
func (e *workerEnv) to(url string) one { e.T.Helper(); return e.toIn(e.P.ID, url) }

func (e *workerEnv) toIn(projectID uuid.UUID, url string) (out one) {
	e.T.Helper()
	e.ok(http.StatusCreated, "POST", "/api/projects/"+projectID.String()+"/webhooks", `{"url":"`+url+`"}`, e.C, &out)
	return out
}

// emitN commits n events that are always forwarded and returns their seqs.
func (e *workerEnv) emitN(projectID uuid.UUID, n int) (seqs []int64) {
	e.T.Helper()
	for range n {
		require.NoError(e.T, db.WithTx(e.T.Context(), e.Pool, func(ctx context.Context, tx pgx.Tx) error {
			seq, err := events.Emit(ctx, tx, events.Event{ProjectID: projectID, Type: events.LabelDeleted,
				Payload: json.RawMessage(`{"id":"` + uuid.NewString() + `"}`)})
			seqs = append(seqs, seq)
			return err
		}))
	}
	return seqs
}

// row is the stored state of a webhook.
type row struct {
	State                               string
	Reason, LastError, GapReason        *string
	LastSeq, Version                    int64
	Attempt                             int32
	LastStatus, Avg                     *int32
	Next, FailingSince, LastDeliveredAt pgtype.Timestamptz
	GapFrom, GapTo                      *int64
	GapNotified                         bool
	PrevSecret                          *string
}

func (e *workerEnv) row(id uuid.UUID) (r row) {
	e.T.Helper()
	require.NoError(e.T, e.Pool.QueryRow(context.Background(), `SELECT state, paused_reason, last_error, gap_reason, last_seq, version, attempt,
		last_status, avg_duration_ms, next_attempt_at, failing_since, last_delivered_at, gap_from_seq, gap_to_seq, gap_notified, prev_secret
		FROM webhooks WHERE id = $1`, id).Scan(&r.State, &r.Reason, &r.LastError, &r.GapReason, &r.LastSeq, &r.Version, &r.Attempt,
		&r.LastStatus, &r.Avg, &r.Next, &r.FailingSince, &r.LastDeliveredAt, &r.GapFrom, &r.GapTo, &r.GapNotified, &r.PrevSecret))
	return r
}

func (e *workerEnv) waitRow(id uuid.UUID, ok func(r row) bool, msg string) row {
	e.T.Helper()
	eventually(e.T, func() bool { return ok(e.row(id)) }, msg)
	return e.row(id)
}

// leaderPID is the database session that holds the leader lock; 0 for none.
func (e *workerEnv) leaderPID() (pid int) {
	e.T.Helper()
	require.NoError(e.T, e.Pool.QueryRow(context.Background(), `SELECT COALESCE(max(pid), 0) FROM pg_locks
		WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
		  AND classid = 0 AND objid = $1`, int64(webhooks.LockLeader)).Scan(&pid))
	return pid
}

// idle gives a worker time for several polls, to see that nothing happens.
func idle() { time.Sleep(700 * time.Millisecond) }

func seqsOf(hits []hit) (out []int64) {
	for _, h := range hits {
		out = append(out, h.seq)
	}
	return out
}

// verify checks an X-PM-Signature as a receiver would.
func verify(t *testing.T, h hit, secret string) (at time.Time) {
	t.Helper()
	ts, sigs, ok := strings.Cut(strings.TrimPrefix(h.signature, "t="), ",")
	require.True(t, ok, h.signature)
	unix, err := strconv.ParseInt(ts, 10, 64)
	require.NoError(t, err)
	m := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(m, "%s.%s", ts, h.body)
	want := "v1=" + hex.EncodeToString(m.Sum(nil))
	assert.Contains(t, strings.Split(sigs, ","), want)
	return time.Unix(unix, 0)
}

func TestDeliveredWithinFiveSeconds(t *testing.T) {
	e := newWorkerEnv(t, func(c *webhooks.WorkerConfig) { *c = webhooks.DefaultWorkerConfig() })
	rec := newReceiver(t, nil)
	it := e.Create("Task")
	w := e.to(rec.URL + "/hook")
	run(t, e.w)
	eventually(t, func() bool { return e.leaderPID() != 0 }, "a leader")

	runs := 1
	if os.Getenv("PM_WEBHOOK_BENCH") == "1" {
		runs = 50
	}
	var took []time.Duration
	for i := range runs {
		before := len(rec.got())
		e.ok(http.StatusOK, "PATCH", "/api/items/"+it.ID.String(), fmt.Sprintf(`{"title":"Judul %d"}`, i), e.C, nil)
		committed := time.Now()
		h := rec.wait(t, before+1)[before]
		took = append(took, h.at.Sub(committed))
		assert.LessOrEqual(t, took[i], 5*time.Second)

		upd := apienv.OfType(e.Events(), events.ItemUpdated)
		ev := upd[len(upd)-1]
		assert.Equal(t, "item.updated", h.event)
		assert.Equal(t, webhooks.DeliveryID(w.Webhook.ID, ev), h.delivery)
		assert.Equal(t, ev.Seq, h.seq)
		verify(t, h, w.Secret)
	}
	slices.Sort(took)
	p50, p95 := took[len(took)/2], took[len(took)*95/100]
	t.Logf("commit to POST over %d run(s): p50 %s, p95 %s", runs, p50, p95)
	if runs > 1 {
		assert.LessOrEqual(t, p95, 2*time.Second)
	}

	r := e.waitRow(w.Webhook.ID, func(r row) bool { return r.LastSeq == e.seq() }, "the cursor at the end")
	assert.EqualValues(t, 200, *r.LastStatus)
	assert.True(t, r.LastDeliveredAt.Valid)
	assert.NotNil(t, r.Avg)
	dto := e.get(w.Webhook.ID)
	assert.Zero(t, dto.Pending)
	assert.Equal(t, runs, e.Count(`SELECT count(*) FROM webhook_deliveries WHERE status = 200 AND attempt = 1 AND error IS NULL AND error_kind IS NULL`))
}

func TestRetryAfter500(t *testing.T) {
	clk := newClock()
	e := newWorkerEnv(t, func(c *webhooks.WorkerConfig) { c.Now = clk.Now })
	rec := newReceiver(t, func(n int, _ hit) int {
		if n < 2 {
			return http.StatusInternalServerError
		}
		return http.StatusOK
	})
	w := e.to(rec.URL)
	id, from := w.Webhook.ID, w.Webhook.LastSeq
	seqs := e.emitN(e.P.ID, 2)
	run(t, e.w)

	// The delays are read off the stored schedule and the clock is moved there.
	for i, want := range []struct{ min, max time.Duration }{{8 * time.Second, 12 * time.Second}, {24 * time.Second, 36 * time.Second}} {
		r := e.waitRow(id, func(r row) bool { return r.Attempt == int32(i+1) }, "a failed attempt")
		delay := r.Next.Time.Sub(clk.Now())
		assert.GreaterOrEqual(t, delay, want.min)
		assert.LessOrEqual(t, delay, want.max)
		assert.Equal(t, from, r.LastSeq, "the cursor waits")
		assert.Equal(t, "HTTP 500", *r.LastError)
		assert.True(t, e.get(id).Retrying)
		clk.Set(r.Next.Time.Add(-time.Second))
		idle()
		require.Len(t, rec.got(), i+1, "not before its time")
		clk.Set(r.Next.Time)
	}
	hits := rec.wait(t, 4)
	assert.Equal(t, []int64{seqs[0], seqs[0], seqs[0], seqs[1]}, seqsOf(hits), "the next event waits for this one")
	assert.Equal(t, hits[0].delivery, hits[1].delivery)
	assert.Equal(t, hits[0].delivery, hits[2].delivery)
	assert.Equal(t, hits[0].body, hits[2].body)
	t0, t1, t2 := verify(t, hits[0], w.Secret), verify(t, hits[1], w.Secret), verify(t, hits[2], w.Secret)
	assert.True(t, t0.Before(t1) && t1.Before(t2), "each attempt is signed anew")
	r := e.waitRow(id, func(r row) bool { return r.LastSeq == seqs[1] }, "both delivered")
	assert.Zero(t, r.Attempt)
	assert.False(t, r.Next.Valid)
	assert.False(t, r.FailingSince.Valid)
	assert.Nil(t, r.LastError)
	var dl struct{ Deliveries []webhooks.DeliveryDTO }
	e.ok(http.StatusOK, "GET", path(id, "/deliveries"), "", e.C, &dl)
	var log []string
	for _, d := range slices.Backward(dl.Deliveries) {
		log = append(log, fmt.Sprintf("%d/%d/%d", *d.Seq-seqs[0], d.Attempt, *d.Status))
	}
	assert.ElementsMatch(t, []string{"0/1/500", "0/2/500", "0/3/200", "1/1/200"}, log)
}

func TestNextAttemptSchedule(t *testing.T) {
	cfg, now := webhooks.DefaultWorkerConfig(), time.Now()
	for i, d := range []time.Duration{10 * time.Second, 30 * time.Second, 2 * time.Minute, 10 * time.Minute, 30 * time.Minute, time.Hour, 2 * time.Hour, 2 * time.Hour} {
		at := func(r float64) time.Duration {
			return webhooks.NextAttempt(i+1, now, cfg, func() float64 { return r }).Sub(now)
		}
		assert.InDelta(t, float64(d)*0.8, float64(at(0)), 10)
		assert.Equal(t, d, at(0.5))
		assert.InDelta(t, float64(d)*1.2, float64(at(1)), 10)
	}
	assert.Equal(t, 2*time.Hour, webhooks.NextAttempt(1<<30, now, cfg, func() float64 { return 0.5 }).Sub(now))
}

func TestGoneEndsPaused(t *testing.T) {
	clk := newClock()
	e := newWorkerEnv(t, func(c *webhooks.WorkerConfig) { c.Now = clk.Now })
	rec := newReceiver(t, always(http.StatusGone))
	w := e.to(rec.URL).Webhook
	e.emitN(e.P.ID, 2)
	run(t, e.w)
	r := e.waitRow(w.ID, func(r row) bool { return r.State != "active" }, "stopped")
	assert.Equal(t, "paused", r.State)
	assert.Equal(t, "gone", *r.Reason)
	assert.Equal(t, w.LastSeq, r.LastSeq)
	assert.False(t, r.Next.Valid)
	assert.Equal(t, "HTTP 410", *r.LastError)
	clk.Set(clk.Now().Add(3 * time.Hour))
	idle()
	assert.Len(t, rec.got(), 1)
}

func TestFailingAfter24h(t *testing.T) {
	clk := newClock()
	e := newWorkerEnv(t, func(c *webhooks.WorkerConfig) { c.Now = clk.Now })
	rec := newReceiver(t, always(http.StatusServiceUnavailable))
	w := e.to(rec.URL).Webhook
	e.emitN(e.P.ID, 1)
	run(t, e.w)
	first := e.waitRow(w.ID, func(r row) bool { return r.Attempt == 1 }, "1st attempt")
	require.True(t, first.FailingSince.Valid)

	clk.Set(first.FailingSince.Time.Add(24*time.Hour - time.Second))
	r := e.waitRow(w.ID, func(r row) bool { return r.Attempt == 2 }, "2nd attempt")
	assert.Equal(t, "active", r.State, "not a second early")
	assert.Equal(t, first.FailingSince, r.FailingSince, "set once")

	clk.Set(r.Next.Time)
	r = e.waitRow(w.ID, func(r row) bool { return r.Attempt == 3 }, "3rd attempt")
	assert.Equal(t, "failing", r.State)
	assert.Equal(t, w.LastSeq, r.LastSeq)
	assert.False(t, r.Next.Valid)
	clk.Set(clk.Now().Add(24 * time.Hour))
	idle()
	assert.Len(t, rec.got(), 3)
}

func TestOwnerLostStopsDelivery(t *testing.T) {
	e := newWorkerEnv(t, nil)
	rec := newReceiver(t, nil)
	priv := e.Project(e.C, "PRV", true)
	hook := func(project, owner uuid.UUID, p string) uuid.UUID {
		id := e.rawHook(owner, "active")
		e.Exec(`UPDATE webhooks SET url = $2, project_id = $3, last_seq = (SELECT event_seq FROM projects WHERE id = $3) WHERE id = $1`, id, rec.URL+p, project)
		return id
	}
	budi, cara, dedi := e.User("budi@x.test", "Budi", "admin"), e.User("cara@x.test", "Cara", "admin"), e.User("dedi@x.test", "Dedi", "member")
	e.ok(http.StatusNoContent, "POST", "/api/projects/"+priv.ID.String()+"/members", fmt.Sprintf(`{"user_id":%q}`, budi), e.C, nil)
	removed := hook(priv.ID, budi, "/removed")
	deactivated := hook(e.P.ID, cara, "/deactivated") // a public project: only the account decides
	demoted := hook(e.P.ID, dedi, "/demoted")         // no longer an admin, still sees it (G59)
	run(t, e.w)
	e.emitN(priv.ID, 1)
	e.emitN(e.P.ID, 1)
	rec.wait(t, 3)

	e.ok(http.StatusNoContent, "DELETE", "/api/projects/"+priv.ID.String()+"/members/"+budi.String(), "", e.C, nil)
	e.Exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, cara)
	before := e.row(removed).LastSeq
	e.emitN(priv.ID, 1)
	e.emitN(e.P.ID, 1)
	assert.Equal(t, before, e.waitRow(removed, func(r row) bool { return r.State == "owner_lost" }, "owner_lost").LastSeq)
	e.waitRow(deactivated, func(r row) bool { return r.State == "owner_lost" }, "owner_lost")
	rec.wait(t, 4)
	idle()
	sent := map[string]int{}
	for _, h := range rec.got() {
		sent[h.path]++
	}
	assert.Equal(t, map[string]int{"/removed": 1, "/deactivated": 1, "/demoted": 2}, sent)
	assert.Equal(t, "active", e.row(demoted).State)
	// Access that comes back does not start it again.
	e.Exec(`UPDATE users SET deactivated_at = NULL WHERE id = $1`, cara)
	idle()
	assert.Equal(t, "owner_lost", e.row(deactivated).State)
}

// Receivers that answer slowly and a fast one, of the same project and of
// others: the last slot, of a project and of all, is never a slow one's, so
// the fast ones never wait for them.
func TestFairnessFastReceiverNotStarved(t *testing.T) {
	e := newWorkerEnv(t, func(c *webhooks.WorkerConfig) { *c = webhooks.DefaultWorkerConfig() })
	release := newGate(t)
	slow := newReceiver(t, func(int, hit) int {
		select {
		case <-release.c:
		case <-time.After(9 * time.Second):
		}
		return http.StatusOK
	})
	fast := newReceiver(t, nil)
	var all []uuid.UUID
	for i, p := range []apienv.Project{e.P, e.P, e.P, e.Project(e.C, "DUA", false), e.Project(e.C, "TIGA", false), e.Project(e.C, "EMPAT", false)} {
		id := e.toIn(p.ID, slow.URL+"/"+strconv.Itoa(i)).Webhook.ID // known as slow, and first in the queue
		e.Exec(`UPDATE webhooks SET avg_duration_ms = 9000 WHERE id = $1`, id)
		all = append(all, p.ID)
	}
	id := e.to(fast.URL).Webhook.ID
	e.Exec(`UPDATE webhooks SET last_round_at = now(), avg_duration_ms = 20 WHERE id = $1`, id)
	run(t, e.w)
	eventually(t, func() bool { return e.leaderPID() != 0 }, "a leader")

	for _, p := range all[2:] { // e.P last: the others have taken their slots
		if p != e.P.ID {
			e.emitN(p, 1)
		}
	}
	e.emitN(e.P.ID, 1)
	committed := time.Now()
	h := fast.wait(t, 1)[0]
	assert.LessOrEqual(t, h.at.Sub(committed), 5*time.Second)
	slow.wait(t, 3)
	// And again while the slow ones are still busy, or waiting.
	e.ok(http.StatusCreated, "POST", "/api/projects/"+e.P.ID.String()+"/items", `{"title":"Lagi"}`, e.C, nil)
	committed = time.Now()
	h = fast.wait(t, 2)[1]
	assert.LessOrEqual(t, h.at.Sub(committed), 5*time.Second)
	assert.LessOrEqual(t, len(slow.got()), 3)
	// No connection is held while they wait for an answer: only the leader's.
	eventually(t, func() bool { return e.Pool.Stat().AcquiredConns() == 1 }, "one connection in use")
}

// Receivers that were fast and died together are slow until one answers: when
// they are retried they leave a slot for the others.
func TestRetriesLeaveASlot(t *testing.T) {
	clk := newClock()
	e := newWorkerEnv(t, func(c *webhooks.WorkerConfig) { c.Now = clk.Now })
	const timeout = 5 * time.Second
	webhooks.SetTimeouts(e.guard, time.Second, timeout)
	release := newGate(t)
	dead := newReceiver(t, func(int, hit) int { release.wait(); return http.StatusOK })
	healthy := newReceiver(t, nil)
	var ids []uuid.UUID
	var projects []uuid.UUID
	for i := range 4 {
		p := e.Project(e.C, "MATI"+strconv.Itoa(i), false).ID
		id := e.toIn(p, dead.URL).Webhook.ID
		e.Exec(`UPDATE webhooks SET avg_duration_ms = 20 WHERE id = $1`, id)
		ids, projects = append(ids, id), append(projects, p)
	}
	ok := e.to(healthy.URL).Webhook.ID
	for _, p := range projects {
		e.emitN(p, 1)
	}
	run(t, e.w)
	due := clk.Now()
	for _, id := range ids {
		if r := e.waitRow(id, func(r row) bool { return r.Attempt == 1 }, "timed out"); r.Next.Time.After(due) {
			due = r.Next.Time
		}
		assert.Less(t, *e.row(id).Avg, int32(6000))
		e.Exec(`UPDATE webhooks SET avg_duration_ms = 250, last_round_at = NULL WHERE id = $1`, id) // one timeout in twenty
	}
	e.Exec(`UPDATE webhooks SET last_round_at = $2 WHERE id = $1`, ok, due) // last in the queue
	require.Len(t, dead.got(), 4)

	clk.Set(due)
	dead.wait(t, 7)
	e.emitN(e.P.ID, 1)
	committed := time.Now()
	h := healthy.wait(t, 1)[0]
	assert.Less(t, h.at.Sub(committed), timeout-time.Second, "waited for a retry to time out")
}

// One project cannot hold every slot, however fast its receivers look.
func TestProjectTakesTwoSlots(t *testing.T) {
	e := newWorkerEnv(t, nil)
	release := newGate(t)
	busy := newReceiver(t, func(int, hit) int { release.wait(); return http.StatusOK })
	other := newReceiver(t, nil)
	for i := range 5 {
		e.to(busy.URL + "/" + strconv.Itoa(i))
	}
	p2 := e.Project(e.C, "DUA", false)
	e.toIn(p2.ID, other.URL)
	run(t, e.w)
	e.emitN(e.P.ID, 1)
	busy.wait(t, 2)
	idle()
	assert.Len(t, busy.got(), 2)
	e.emitN(p2.ID, 1)
	other.wait(t, 1)
	assert.Len(t, busy.got(), 2)
	release.open()
	busy.wait(t, 5)
}

// A webhook of unknown speed may take the fast slot, but gives it back as
// soon as it proved slow instead of using up its round.
func TestNewSlowWebhookGivesSlotBack(t *testing.T) {
	e := newWorkerEnv(t, func(c *webhooks.WorkerConfig) { c.Slots = 1 })
	rec := newReceiver(t, func(_ int, h hit) int {
		if h.path == "/slow" {
			time.Sleep(1100 * time.Millisecond)
		}
		return http.StatusOK
	})
	slow := e.to(rec.URL + "/slow").Webhook.ID
	e.to(rec.URL + "/fast")
	e.emitN(e.P.ID, 5)
	run(t, e.w)
	hits := rec.wait(t, 2)
	assert.Equal(t, "/slow", hits[0].path)
	assert.Equal(t, "/fast", hits[1].path)
	assert.GreaterOrEqual(t, *e.row(slow).Avg, int32(1000))
}

func TestRoundCapped(t *testing.T) {
	e := newWorkerEnv(t, func(c *webhooks.WorkerConfig) { c.Slots = 1 })
	rec := newReceiver(t, nil)
	p2 := e.Project(e.C, "DUA", false)
	e.to(rec.URL + "/1")
	var w2 one
	e.ok(http.StatusCreated, "POST", "/api/projects/"+p2.ID.String()+"/webhooks", `{"url":"`+rec.URL+`/2"}`, e.C, &w2)
	e.emitN(e.P.ID, 50)
	e.emitN(p2.ID, 1)
	run(t, e.w)
	hits := rec.wait(t, 51)
	i := slices.IndexFunc(hits, func(h hit) bool { return h.path == "/2" })
	assert.Equal(t, 20, i, "after the 20th of the other")

	// And by time, however few events that is.
	e2 := newWorkerEnv(t, func(c *webhooks.WorkerConfig) { c.Slots, c.RoundTime = 1, 250*time.Millisecond })
	rec2 := newReceiver(t, func(int, hit) int { time.Sleep(100 * time.Millisecond); return http.StatusOK })
	e2.to(rec2.URL + "/1")
	e2.to(rec2.URL + "/2")
	e2.emitN(e2.P.ID, 12)
	run(t, e2.w)
	hits = rec2.wait(t, 8)
	i = slices.IndexFunc(hits, func(h hit) bool { return h.path == "/2" })
	assert.Positive(t, i)
	assert.LessOrEqual(t, i, 3)
}

func TestOrderPreservedPerWebhook(t *testing.T) {
	e := newWorkerEnv(t, nil)
	rec := newReceiver(t, nil)
	w := e.to(rec.URL).Webhook
	run(t, e.w)
	var wg sync.WaitGroup
	for range 3 {
		wg.Go(func() { e.emitN(e.P.ID, 10) })
	}
	wg.Wait()
	rec.wait(t, 30)
	e.waitRow(w.ID, func(r row) bool { return r.LastSeq == e.seq() }, "all delivered")
	seqs := seqsOf(rec.got())
	require.Len(t, seqs, 30)
	for i := 1; i < len(seqs); i++ {
		assert.Greater(t, seqs[i], seqs[i-1])
	}
}

func TestLeaderFailover(t *testing.T) {
	e := newWorkerEnv(t, nil)
	hold := newGate(t)
	rec := newReceiver(t, func(n int, _ hit) int {
		if n == 0 {
			hold.wait()
		}
		return http.StatusOK
	})
	w := e.to(rec.URL).Webhook
	cfg := webhooks.DefaultWorkerConfig()
	cfg.Poll, cfg.LeaderRetry = 100*time.Millisecond, 500*time.Millisecond
	other := webhooks.NewWorker(e.Pool, e.guard, nil, apienv.BaseURL, cfg)
	run(t, e.w)
	eventually(t, func() bool { return e.leaderPID() != 0 }, "a leader")
	run(t, other)
	pid := e.leaderPID()

	// The leader dies in the middle of a POST: its receiver may see that
	// event twice, under one id.
	seqs := e.emitN(e.P.ID, 5)
	rec.wait(t, 1)
	e.Exec(`SELECT pg_terminate_backend($1)`, pid)
	killed := time.Now()
	eventually(t, func() bool { p := e.leaderPID(); return p != 0 && p != pid }, "another leader")
	took := time.Since(killed)
	t.Logf("another leader after %s", took)
	assert.LessOrEqual(t, took, cfg.LeaderRetry+cfg.RoundTime+5*time.Second)
	hold.open()
	e.waitRow(w.ID, func(r row) bool { return r.LastSeq == seqs[4] }, "all delivered")
	ids := map[int64]string{}
	for _, h := range rec.got() {
		if id, ok := ids[h.seq]; ok {
			assert.Equal(t, id, h.delivery, "seq %d", h.seq)
		}
		ids[h.seq] = h.delivery
	}
	assert.Len(t, ids, 5)
	assert.LessOrEqual(t, len(rec.got()), 6)
}

func TestStaleCursorStepsDown(t *testing.T) {
	logs := captureLogs(t)
	e := newWorkerEnv(t, nil)
	hold := newGate(t)
	rec := newReceiver(t, func(n int, _ hit) int {
		if n == 0 {
			hold.wait()
		}
		return http.StatusOK
	})
	w := e.to(rec.URL).Webhook
	seqs := e.emitN(e.P.ID, 5)
	run(t, e.w)
	rec.wait(t, 1)
	// Another worker, which believes it leads, delivered up to the third.
	e.Exec(`UPDATE webhooks SET last_seq = $2 WHERE id = $1`, w.ID, seqs[2])
	hold.open()
	e.waitRow(w.ID, func(r row) bool { return r.LastSeq == seqs[4] }, "the rest")
	assert.Equal(t, []int64{seqs[0], seqs[3], seqs[4]}, seqsOf(rec.got()))
	assert.Contains(t, logs.String(), "stepping down")
	assert.Equal(t, 2, strings.Count(logs.String(), "webhook worker: leading"))
}

// What an admin does during a POST wins over its result, and is no lost
// leadership.
func TestAdminChangeDuringPost(t *testing.T) {
	setup := func(t *testing.T, status int) (e *workerEnv, rec *receiver, hold *gate, w webhooks.WebhookDTO, seqs []int64) {
		e = newWorkerEnv(t, nil)
		hold = newGate(t)
		rec = newReceiver(t, func(n int, _ hit) int {
			if n == 0 {
				hold.wait()
				return status
			}
			return http.StatusOK
		})
		w = e.to(rec.URL + "/lama").Webhook
		seqs = e.emitN(e.P.ID, 3)
		run(t, e.w)
		rec.wait(t, 1)
		return
	}
	same := func(e *workerEnv, pid int) { assert.Equal(e.T, pid, e.leaderPID(), "still the leader") }
	logged := func(e *workerEnv, n int) {
		eventually(e.T, func() bool { return e.Count(`SELECT count(*) FROM webhook_deliveries`) >= n }, "the attempt in the log")
	}

	for _, status := range []int{http.StatusOK, http.StatusInternalServerError, http.StatusGone} {
		t.Run(fmt.Sprintf("paused, then %d", status), func(t *testing.T) {
			e, rec, hold, w, _ := setup(t, status)
			pid := e.leaderPID()
			e.ok(http.StatusOK, "PATCH", path(w.ID, ""), `{"state":"paused"}`, e.C, nil)
			hold.open()
			logged(e, 1)
			idle()
			r := e.row(w.ID)
			assert.Equal(t, "paused", r.State)
			assert.Equal(t, "admin", *r.Reason)
			assert.Equal(t, w.LastSeq, r.LastSeq)
			assert.Zero(t, r.Attempt)
			assert.Len(t, rec.got(), 1)
			same(e, pid)
		})
	}
	t.Run("new URL", func(t *testing.T) {
		e, rec, hold, w, seqs := setup(t, http.StatusInternalServerError)
		pid := e.leaderPID()
		e.ok(http.StatusOK, "PATCH", path(w.ID, ""), `{"url":"`+rec.URL+`/baru"}`, e.C, nil)
		hold.open()
		logged(e, 1)
		r := e.row(w.ID)
		assert.Zero(t, r.Attempt, "the old address's failure is not the new one's")
		assert.False(t, r.Next.Valid)
		hits := rec.wait(t, 4)
		assert.Equal(t, seqs, seqsOf(hits[1:]), "all of them to the new URL")
		for _, h := range hits[1:] {
			assert.Equal(t, "/baru", h.path)
		}
		same(e, pid)
	})
	t.Run("resumed from now", func(t *testing.T) {
		e, rec, hold, w, seqs := setup(t, http.StatusOK)
		pid := e.leaderPID()
		e.ok(http.StatusOK, "POST", path(w.ID, "/resume"), `{"from":"now"}`, e.C, nil)
		hold.open()
		hits := rec.wait(t, 2)
		assert.Equal(t, "webhook.gap", hits[1].event)
		assert.Equal(t, seqs[2], e.waitRow(w.ID, func(r row) bool { return r.GapNotified }, "notified").LastSeq)
		idle()
		assert.Len(t, rec.got(), 2)
		same(e, pid)
	})
	t.Run("deleted", func(t *testing.T) {
		e, rec, hold, w, _ := setup(t, http.StatusOK)
		pid := e.leaderPID()
		e.ok(http.StatusNoContent, "DELETE", path(w.ID, ""), "", e.C, nil)
		hold.open()
		idle()
		assert.Len(t, rec.got(), 1)
		same(e, pid)
		assert.Zero(t, e.Count(`SELECT count(*) FROM webhook_deliveries`))
	})
	t.Run("deleted while the result waits", func(t *testing.T) {
		logs := captureLogs(t)
		e, _, hold, w, _ := setup(t, http.StatusOK)
		pid := e.leaderPID()
		// The statements of the DELETE endpoint, with the worker's write
		// arriving between them: neither may end in a deadlock.
		tx, err := e.Pool.Begin(t.Context())
		require.NoError(t, err)
		defer func() { _ = tx.Rollback(context.Background()) }()
		_, err = tx.Exec(t.Context(), `SELECT 1 FROM webhooks WHERE id = $1 FOR NO KEY UPDATE`, w.ID)
		require.NoError(t, err)
		hold.open()
		eventually(t, func() bool {
			return e.Count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`) == 1
		}, "the worker waits for the row")
		_, err = tx.Exec(t.Context(), `DELETE FROM webhooks WHERE id = $1`, w.ID)
		require.NoError(t, err)
		require.NoError(t, tx.Commit(t.Context()))
		idle()
		same(e, pid)
		assert.NotContains(t, logs.String(), "round failed")
	})
	// No change of the webhook itself: only the check before each POST sees it.
	t.Run("owner deactivated", func(t *testing.T) {
		e, rec, hold, w, seqs := setup(t, http.StatusOK)
		e.Exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, e.UID)
		hold.open()
		r := e.waitRow(w.ID, func(r row) bool { return r.State == "owner_lost" }, "owner_lost")
		assert.Equal(t, seqs[0], r.LastSeq)
		idle()
		assert.Len(t, rec.got(), 1)
	})
}

func TestGapSentBeforeNextEvent(t *testing.T) {
	clk := newClock()
	e := newWorkerEnv(t, func(c *webhooks.WorkerConfig) { c.Now = clk.Now })
	hold := newGate(t)
	rec := newReceiver(t, func(n int, _ hit) int {
		switch n {
		case 0:
			return http.StatusInternalServerError
		case 1:
			hold.wait()
		}
		return http.StatusOK
	})
	w := e.to(rec.URL).Webhook
	seqs := e.emitN(e.P.ID, 5)
	e.Exec(`DELETE FROM project_events WHERE project_id = $1 AND seq <= $2`, e.P.ID, seqs[2])
	run(t, e.w)

	r := e.waitRow(w.ID, func(r row) bool { return r.Attempt == 1 }, "a failed gap is retried like an event")
	assert.Equal(t, []any{w.LastSeq + 1, seqs[2], "pruned", false}, []any{*r.GapFrom, *r.GapTo, *r.GapReason, r.GapNotified})
	assert.Equal(t, seqs[2], r.LastSeq)
	clk.Set(r.Next.Time)
	rec.wait(t, 2)
	// More is lost while the receiver reads of the first part: that one is
	// not all it must hear about.
	e.Exec(`UPDATE webhooks SET gap_to_seq = $2, last_seq = $2, version = version + 1 WHERE id = $1`, w.ID, seqs[3])
	hold.open()
	hits := rec.wait(t, 4)
	for i, to := range []int64{seqs[2], seqs[2], seqs[3]} {
		assert.Equal(t, "webhook.gap", hits[i].event)
		assert.Equal(t, webhooks.GapDeliveryID(w.ID, to), hits[i].delivery)
		assert.Equal(t, to, hits[i].seq)
	}
	assert.Equal(t, hits[0].body, hits[1].body)
	assert.Contains(t, string(hits[2].body), fmt.Sprintf(`"data":{"from_seq":%d,"to_seq":%d,"reason":"pruned"}`, w.LastSeq+1, seqs[3]))
	assert.Equal(t, seqs[4], hits[3].seq)
	r = e.waitRow(w.ID, func(r row) bool { return r.LastSeq == seqs[4] }, "delivered")
	assert.Nil(t, r.GapFrom, "over with the first event after it")
	assert.Nil(t, r.GapReason)

	// Everything gone, nothing new: the gap alone is sent, and stays on show.
	e.emitN(e.P.ID, 2)
	e.Exec(`DELETE FROM project_events WHERE project_id = $1`, e.P.ID)
	r = e.waitRow(w.ID, func(r row) bool { return r.LastSeq == e.seq() && r.GapNotified }, "told")
	if r.GapTo != nil { // else the worker was faster than the DELETE
		assert.Equal(t, e.seq(), *r.GapTo)
	}
}

// Skipped events move the cursor without a request, also before a failure.
func TestSkippedEventsAdvanceCursor(t *testing.T) {
	e := newWorkerEnv(t, nil)
	var down sync.Map
	rec := newReceiver(t, func(int, hit) int {
		if _, ok := down.Load("x"); ok {
			return http.StatusBadGateway
		}
		return http.StatusOK
	})
	w := e.hook(`{"url":"` + rec.URL + `","event_types":["label.deleted"]}`).Webhook
	run(t, e.w)
	for range 45 { // more than two rounds
		e.emit(events.ViewCreated, `{}`)
	}
	e.waitRow(w.ID, func(r row) bool { return r.LastSeq == e.seq() }, "past the skipped ones")
	assert.Empty(t, rec.got())
	assert.Zero(t, e.Count(`SELECT count(*) FROM webhook_deliveries`))
	down.Store("x", true)
	require.NoError(t, db.WithTx(t.Context(), e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		for _, typ := range []string{events.ViewCreated, events.ViewCreated, events.LabelDeleted} {
			if _, err := events.Emit(ctx, tx, events.Event{ProjectID: e.P.ID, Type: typ, Payload: json.RawMessage(`{"id":"` + uuid.NewString() + `"}`)}); err != nil {
				return err
			}
		}
		return nil
	}))
	r := e.waitRow(w.ID, func(r row) bool { return r.Attempt == 1 }, "failed")
	assert.Equal(t, e.seq()-1, r.LastSeq)
}

// One event that cannot be read is passed, and shown; one webhook whose
// round panics or whose receiver is dead never stops the others.
func TestPoisonIsContained(t *testing.T) {
	logs := captureLogs(t)
	e := newWorkerEnv(t, nil)
	webhooks.SetRnd(e.w, func() float64 { panic("RAHASIA-PANIK") }) // asked only after a failure
	rec := newReceiver(t, nil)
	bad := newReceiver(t, always(http.StatusInternalServerError))
	w := e.to(rec.URL).Webhook
	broken := e.to(bad.URL).Webhook
	seqs := e.emitN(e.P.ID, 3)
	e.Exec(`UPDATE project_events SET payload = '{"id":"RAHASIA-ISI"}' WHERE project_id = $1 AND seq = $2`, e.P.ID, seqs[1])
	run(t, e.w)
	bad.wait(t, 1)
	rec.wait(t, 2)
	e.emitN(e.P.ID, 1)
	hits := rec.wait(t, 3)
	assert.Equal(t, []int64{seqs[0], seqs[2], seqs[2] + 1}, seqsOf(hits))
	assert.Equal(t, 1, strings.Count(logs.String(), "webhook worker: leading"), "never stopped")

	var dl struct{ Deliveries []webhooks.DeliveryDTO }
	e.ok(http.StatusOK, "GET", path(w.ID, "/deliveries"), "", e.C, &dl)
	i := slices.IndexFunc(dl.Deliveries, func(d webhooks.DeliveryDTO) bool { return *d.Seq == seqs[1] })
	require.GreaterOrEqual(t, i, 0)
	d := dl.Deliveries[i]
	assert.Zero(t, d.Attempt)
	assert.Nil(t, d.Status)
	assert.Nil(t, d.ErrorKind)
	assert.Equal(t, "Isi event tidak bisa dibaca; event dilewati.", *d.Error)

	// The round that panicked left the webhook as it was, and it is on hold.
	r := e.row(broken.ID)
	assert.Equal(t, "active", r.State)
	assert.Equal(t, broken.LastSeq, r.LastSeq)
	assert.Len(t, bad.got(), 1)
	assert.Contains(t, logs.String(), "webhook on hold")
	assert.NotContains(t, logs.String(), "RAHASIA")
}

// After a fault on our side a webhook sits out; what an admin changes ends
// that, and a fault that stays is shown to them.
func TestHoldAfterFault(t *testing.T) {
	setup := func(t *testing.T, min, max time.Duration) (e *workerEnv, rec *receiver, w webhooks.WebhookDTO, fixed *atomic.Bool) {
		e, fixed = newWorkerEnv(t, nil), &atomic.Bool{}
		webhooks.SetRnd(e.w, func() float64 { panic("x") }) // asked only after a failure
		webhooks.SetHold(e.w, min, max)
		rec = newReceiver(t, func(int, hit) int {
			if fixed.Load() {
				return http.StatusOK
			}
			return http.StatusInternalServerError
		})
		w = e.to(rec.URL).Webhook
		e.emitN(e.P.ID, 1)
		run(t, e.w)
		return
	}
	for name, change := range map[string]func(e *workerEnv, rec *receiver, id uuid.UUID){
		"resumed": func(e *workerEnv, _ *receiver, id uuid.UUID) {
			e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"cursor"}`, e.C, nil)
		},
		"new URL": func(e *workerEnv, rec *receiver, id uuid.UUID) {
			e.ok(http.StatusOK, "PATCH", path(id, ""), `{"url":"`+rec.URL+`/baru"}`, e.C, nil)
		},
	} {
		t.Run(name, func(t *testing.T) {
			e, rec, w, _ := setup(t, time.Hour, time.Hour)
			rec.wait(t, 1)
			idle()
			require.Len(t, rec.got(), 1, "on hold")
			change(e, rec, w.ID)
			rec.wait(t, 2)
			idle()
			assert.Len(t, rec.got(), 2, "and again on hold")
		})
	}
	t.Run("shown", func(t *testing.T) {
		e, rec, w, fixed := setup(t, 200*time.Millisecond, 800*time.Millisecond) // the 3rd hold is the longest
		const text = "Pengiriman tertunda karena gangguan di server."
		rec.wait(t, 2)
		assert.Nil(t, e.row(w.ID).LastError, "not at the first faults")
		r := e.waitRow(w.ID, func(r row) bool { return r.LastError != nil }, "shown")
		assert.Equal(t, text, *r.LastError)
		assert.Equal(t, "active", r.State)
		assert.Equal(t, w.LastSeq, r.LastSeq)
		assert.Zero(t, r.Attempt)
		assert.False(t, r.FailingSince.Valid)
		assert.EqualValues(t, 1, r.Version)
		assert.GreaterOrEqual(t, len(rec.got()), 3)
		assert.Equal(t, text, *e.get(w.ID).LastError)
		fixed.Store(true)
		r = e.waitRow(w.ID, func(r row) bool { return r.LastSeq == e.seq() }, "delivered")
		assert.Nil(t, r.LastError)
	})
	t.Run("shown, then only skipped events", func(t *testing.T) {
		e := newWorkerEnv(t, nil)
		w := e.hook(`{"url":"http://127.0.0.1:1","event_types":["label.deleted"]}`).Webhook
		e.Exec(`UPDATE webhooks SET last_error = 'Pengiriman tertunda karena gangguan di server.' WHERE id = $1`, w.ID)
		e.emit(events.ViewCreated, `{}`)
		run(t, e.w)
		assert.Nil(t, e.waitRow(w.ID, func(r row) bool { return r.LastSeq == e.seq() }, "past it").LastError)
	})
}

// A ping names the project to a URL its owner chose: not for one who lost
// access.
func TestPingRefusedWithoutOwner(t *testing.T) {
	e := newWorkerEnv(t, nil)
	rec := newReceiver(t, nil)
	priv := e.Project(e.C, "PRV", true)
	budi := e.User("budi@x.test", "Budi", "member") // no member of PRV
	hook := func(project uuid.UUID) uuid.UUID {
		id := e.toIn(project, rec.URL).Webhook.ID
		e.Exec(`UPDATE webhooks SET owner_user_id = $2 WHERE id = $1`, id, budi)
		return id
	}
	hidden, public := hook(priv.ID), hook(e.P.ID)
	run(t, e.w)
	refused := func(id uuid.UUID) {
		t.Helper()
		e.wantErr(e.Do("POST", path(id, "/ping"), "", e.C), http.StatusConflict, "webhook_owner_lost",
			"Pemilik webhook tidak lagi punya akses ke proyek ini. Ambil alih webhook untuk melanjutkan.")
	}
	refused(hidden)
	e.ok(http.StatusAccepted, "POST", path(public, "/ping"), "", e.C, nil)
	rec.wait(t, 1)
	e.Exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, budi)
	refused(public)
	// Lost between the request and the sending.
	_, ok := e.w.EnqueuePing(public)
	require.True(t, ok)
	idle()
	assert.Len(t, rec.got(), 1)
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM webhook_deliveries`))
}

func TestPingOutOfOrder(t *testing.T) {
	e := newWorkerEnv(t, nil)
	rec := newReceiver(t, func(_ int, h hit) int {
		if h.path == "/gone" {
			return http.StatusGone
		}
		return http.StatusOK
	})
	w := e.to(rec.URL + "/hook")
	id := w.Webhook.ID
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"state":"paused"}`, e.C, nil)
	e.emitN(e.P.ID, 2)
	before := e.row(id)
	run(t, e.w)

	// A process that does not lead answers its own pings too.
	var got struct {
		DeliveryID string `json:"delivery_id"`
	}
	for i := range 10 {
		e.ok(http.StatusAccepted, "POST", path(id, "/ping"), "", e.C, &got)
		assert.Regexp(t, `^`+id.String()+`\.ping\.[0-9a-f-]{36}$`, got.DeliveryID)
		h := rec.wait(t, i+1)[i]
		assert.Equal(t, got.DeliveryID, h.delivery)
		assert.Equal(t, "webhook.ping", h.event)
		assert.Contains(t, string(h.body), `"seq":null`)
		verify(t, h, w.Secret)
	}
	res := e.Do("POST", path(id, "/ping"), "", e.C)
	e.wantErr(res, http.StatusTooManyRequests, "rate_limited", "Terlalu banyak permintaan. Coba lagi sebentar lagi.")
	assert.NotEmpty(t, res.Header().Get("Retry-After"))
	// The budget is the one of URL changes.
	assert.Equal(t, http.StatusTooManyRequests, e.Do("PATCH", path(id, ""), `{"url":"`+rec.URL+`/lain"}`, e.C).Code)

	eventually(t, func() bool {
		return e.Count(`SELECT count(*) FROM webhook_deliveries WHERE event_type = 'webhook.ping' AND seq IS NULL AND status = 200`) == 10
	}, "the log")
	assert.Equal(t, before, e.row(id), "nothing else changed")
	assert.Len(t, rec.got(), 10)

	// Not even by a 410.
	gone := e.to(rec.URL + "/gone").Webhook.ID
	e.ok(http.StatusAccepted, "POST", path(gone, "/ping"), "", e.C, nil)
	eventually(t, func() bool { return e.Count(`SELECT count(*) FROM webhook_deliveries WHERE status = 410`) == 1 }, "the log")
	assert.Equal(t, "active", e.row(gone).State)
}

func TestPingQueueFull(t *testing.T) {
	e := newWorkerEnv(t, nil) // the worker does not run
	for range 64 {
		_, ok := e.w.EnqueuePing(uuid.New())
		require.True(t, ok)
	}
	_, ok := e.w.EnqueuePing(uuid.New())
	assert.False(t, ok)
	id := e.rawHook(e.UID, "active")
	assert.Equal(t, http.StatusTooManyRequests, e.Do("POST", path(id, "/ping"), "", e.C).Code)
	run(t, e.w) // drains: none of these webhooks exists
	eventually(t, func() bool { _, ok := e.w.EnqueuePing(uuid.New()); return ok }, "room again")
}

func TestShutdownBetweenPosts(t *testing.T) {
	e := newWorkerEnv(t, nil)
	hold := newGate(t)
	rec := newReceiver(t, func(n int, _ hit) int {
		if n == 1 {
			hold.wait()
		}
		return http.StatusOK
	})
	w := e.to(rec.URL).Webhook
	seqs := e.emitN(e.P.ID, 5)
	stop := run(t, e.w)
	rec.wait(t, 2)
	stopped := make(chan struct{})
	go func() { defer close(stopped); stop() }()
	select {
	case <-stopped:
		t.Fatal("stopped in the middle of a POST")
	case <-time.After(300 * time.Millisecond):
	}
	hold.open()
	select {
	case <-stopped:
	case <-time.After(patience):
		t.Fatal("did not stop")
	}
	assert.Equal(t, seqs[:2], seqsOf(rec.got()))
	assert.Equal(t, seqs[1], e.row(w.ID).LastSeq)
	assert.Zero(t, e.leaderPID(), "the lock is free for the next container")
	assert.Zero(t, e.Pool.Stat().AcquiredConns())
}

func TestExpiredPreviousSecret(t *testing.T) {
	clk := newClock()
	e := newWorkerEnv(t, func(c *webhooks.WorkerConfig) { c.Now = clk.Now })
	rec := newReceiver(t, nil)
	w := e.to(rec.URL)
	idle1 := e.rawHook(e.UID, "paused")
	e.Exec(`UPDATE webhooks SET prev_secret = 'lama', prev_secret_until = now() - interval '1 hour' WHERE id = $1`, idle1)
	var rot struct{ Secret string }
	e.ok(http.StatusOK, "POST", path(w.Webhook.ID, "/rotate-secret"), `{}`, e.C, &rot)
	stop := run(t, e.w)
	e.emitN(e.P.ID, 1)
	h := rec.wait(t, 1)[0]
	assert.Equal(t, 2, strings.Count(h.signature, "v1="))
	verify(t, h, rot.Secret)
	verify(t, h, w.Secret)
	eventually(t, func() bool { return e.row(idle1).PrevSecret == nil }, "cleared in any state")
	assert.NotNil(t, e.row(w.Webhook.ID).PrevSecret, "still valid")
	stop()

	clk.Set(clk.Now().Add(25 * time.Hour))
	w2 := webhooks.NewWorker(e.Pool, e.guard, nil, apienv.BaseURL, func() webhooks.WorkerConfig {
		c := webhooks.DefaultWorkerConfig()
		c.Poll, c.Now = 100*time.Millisecond, clk.Now
		return c
	}())
	run(t, w2)
	e.emitN(e.P.ID, 1)
	h = rec.wait(t, 2)[1]
	assert.Equal(t, 1, strings.Count(h.signature, "v1="))
	verify(t, h, rot.Secret)
	assert.Nil(t, e.row(w.Webhook.ID).PrevSecret)
}

// captureLogs collects the default logger's output, at every level.
func captureLogs(t *testing.T) *syncBuffer {
	b := &syncBuffer{}
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(b, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return b
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func TestLogsCarryHostNotURL(t *testing.T) {
	logs := captureLogs(t)
	e := newWorkerEnv(t, nil)
	rec := newReceiver(t, func(n int, _ hit) int { return []int{500, 302}[n%2] })
	dead := httptest.NewServer(http.NotFoundHandler())
	dead.Close()
	const secretPath = "/services/T000/SECRETPATH?token=abc"
	hooks := []one{e.to(rec.URL + secretPath), e.to(dead.URL + secretPath), e.to(rec.URL + secretPath)}
	e.Exec(`UPDATE webhooks SET url = 'http://10.1.2.3'||$2::text WHERE id = $1`, hooks[2].Webhook.ID, secretPath) // blocked
	e.emitN(e.P.ID, 1)
	run(t, e.w)
	out := strings.Builder{}
	for i, h := range hooks {
		e.waitRow(h.Webhook.ID, func(r row) bool { return r.Attempt == 1 }, "failed")
		dto := e.get(h.Webhook.ID)
		assert.Equal(t, []string{"HTTP 500", "Gagal tersambung", "Alamat tujuan diblokir."}[i], *dto.LastError)
		out.WriteString(*dto.LastError)
		e.ok(http.StatusAccepted, "POST", path(h.Webhook.ID, "/ping"), "", e.C, nil)
	}
	eventually(t, func() bool { return e.Count(`SELECT count(*) FROM webhook_deliveries`) == 6 }, "three failures, three pings")
	var stored string
	require.NoError(t, e.Pool.QueryRow(t.Context(), `SELECT string_agg(d::text, E'\n') FROM webhook_deliveries d`).Scan(&stored))
	assert.Equal(t, 2, e.Count(`SELECT count(*) FROM webhook_deliveries WHERE error_kind = 'blocked_address'`))
	out.WriteString(stored)
	out.WriteString(logs.String())
	assert.Contains(t, logs.String(), "host="+strings.TrimPrefix(rec.URL, "http://"))
	assert.Contains(t, logs.String(), fmt.Sprintf("seq=%d type=label.deleted", e.seq()))
	for _, bad := range []string{"SECRETPATH", "T000", "token=abc", "whsec_", "ISI-RESPONS"} {
		assert.NotContains(t, out.String(), bad)
	}
	for _, h := range hooks {
		assert.NotContains(t, out.String(), h.Secret)
	}
}
