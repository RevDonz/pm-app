package events_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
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
	"pmapp/internal/events"
	"pmapp/internal/testutil"
)

// --- fixtures ---------------------------------------------------------------

func newUser(t *testing.T, pool *pgxpool.Pool) uuid.UUID {
	t.Helper()
	id := uuid.Must(uuid.NewV7())
	h := strings.ReplaceAll(id.String(), "-", "")
	_, err := pool.Exec(context.Background(),
		`INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
		 VALUES ($1, $2, 'U', $3, 'x', 'member', '#fff')`, id, h+"@x.test", "u"+h)
	require.NoError(t, err)
	return id
}

var keyN struct {
	sync.Mutex
	n int
}

func newProject(t *testing.T, pool *pgxpool.Pool, owner uuid.UUID) uuid.UUID {
	t.Helper()
	keyN.Lock()
	keyN.n++
	key := fmt.Sprintf("P%d", keyN.n)
	keyN.Unlock()
	id := uuid.Must(uuid.NewV7())
	_, err := pool.Exec(context.Background(),
		`INSERT INTO projects (id, key, name, created_by) VALUES ($1, $2, 'Test', $3)`, id, key, owner)
	require.NoError(t, err)
	return id
}

func emit(t *testing.T, pool *pgxpool.Pool, e events.Event) int64 {
	t.Helper()
	var seq int64
	require.NoError(t, db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		seq, err = events.Emit(ctx, tx, e)
		return err
	}))
	return seq
}

func itemEvent(projectID uuid.UUID) events.Event {
	return events.Event{
		ProjectID: projectID,
		Type:      events.ItemUpdated,
		EntityID:  uuid.Must(uuid.NewV7()),
		Version:   1,
		Payload:   json.RawMessage(`{"title":"x"}`),
	}
}

// fakePub records everything it is given.
type fakePub struct {
	mu   sync.Mutex
	evs  []events.Event
	sigs chan struct{}
}

func newFakePub() *fakePub { return &fakePub{sigs: make(chan struct{}, 1024)} }

func (f *fakePub) PublishProject(_ uuid.UUID, e events.Event) {
	f.mu.Lock()
	f.evs = append(f.evs, e)
	f.mu.Unlock()
	select {
	case f.sigs <- struct{}{}:
	default: // waitCount re-checks the count anyway
	}
}

func (f *fakePub) PublishUser(uuid.UUID, any) {}

func (f *fakePub) seqs(projectID uuid.UUID) []int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []int64
	for _, e := range f.evs {
		if e.ProjectID == projectID {
			out = append(out, e.Seq)
		}
	}
	return out
}

func (f *fakePub) waitCount(t *testing.T, n int, timeout time.Duration) {
	t.Helper()
	deadline := time.After(timeout)
	for {
		f.mu.Lock()
		got := len(f.evs)
		f.mu.Unlock()
		if got >= n {
			return
		}
		select {
		case <-f.sigs:
		case <-deadline:
			t.Fatalf("published %d events, want %d", got, n)
		}
	}
}

func seqRange(from, to int64) []int64 {
	var out []int64
	for i := from; i <= to; i++ {
		out = append(out, i)
	}
	return out
}

// --- Emit -------------------------------------------------------------------

func TestEmitIncrementsSeqPerProject(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	p1, p2 := newProject(t, pool, u), newProject(t, pool, u)

	for want := int64(1); want <= 3; want++ {
		assert.Equal(t, want, emit(t, pool, itemEvent(p1)))
	}
	assert.Equal(t, int64(1), emit(t, pool, itemEvent(p2)), "other project starts at 1")

	var seq int64
	require.NoError(t, pool.QueryRow(context.Background(),
		`SELECT event_seq FROM projects WHERE id = $1`, p1).Scan(&seq))
	assert.Equal(t, int64(3), seq)
}

func TestEmitRolledBackLeavesNoGap(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	ctx := context.Background()

	boom := errors.New("boom")
	err := db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		seq, err := events.Emit(ctx, tx, itemEvent(p))
		require.NoError(t, err)
		assert.Equal(t, int64(1), seq)
		return boom
	})
	require.ErrorIs(t, err, boom)

	assert.Equal(t, int64(1), emit(t, pool, itemEvent(p)), "rolled-back seq is reused")
	evs, err := events.LoadSince(ctx, pool, p, 0, 100)
	require.NoError(t, err)
	require.Len(t, evs, 1)
	assert.Equal(t, int64(1), evs[0].Seq)
}

func TestEmitRoundTripsFields(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	p := newProject(t, pool, u)
	ctx := context.Background()

	full := events.Event{
		ProjectID:        p,
		Type:             events.CommentCreated,
		EntityID:         uuid.Must(uuid.NewV7()),
		Version:          7,
		ClientMutationID: uuid.Must(uuid.NewV7()).String(),
		ActorUserID:      &u,
		Payload:          json.RawMessage(`{"body": "hai"}`),
	}
	bare := events.Event{ProjectID: p, Type: events.ProjectResync}
	emit(t, pool, full)
	emit(t, pool, bare)

	evs, err := events.LoadSince(ctx, pool, p, 0, 10)
	require.NoError(t, err)
	require.Len(t, evs, 2)

	got := evs[0]
	assert.Equal(t, p, got.ProjectID)
	assert.Equal(t, int64(1), got.Seq)
	assert.Equal(t, full.Type, got.Type)
	assert.Equal(t, full.EntityID, got.EntityID)
	assert.Equal(t, full.Version, got.Version)
	assert.Equal(t, full.ClientMutationID, got.ClientMutationID)
	require.NotNil(t, got.ActorUserID)
	assert.Equal(t, u, *got.ActorUserID)
	assert.JSONEq(t, `{"body":"hai"}`, string(got.Payload))
	assert.WithinDuration(t, time.Now(), got.CreatedAt, time.Minute)

	got = evs[1]
	assert.Equal(t, int64(2), got.Seq)
	assert.Equal(t, events.ProjectResync, got.Type)
	assert.Equal(t, uuid.Nil, got.EntityID)
	assert.Zero(t, got.Version)
	assert.Empty(t, got.ClientMutationID)
	assert.Nil(t, got.ActorUserID)
	assert.JSONEq(t, `{}`, string(got.Payload), "empty payload is stored as {}")
}

func TestEmitUnknownProjectFails(t *testing.T) {
	pool := testutil.NewTestDB(t)
	err := db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
		_, err := events.Emit(ctx, tx, itemEvent(uuid.Must(uuid.NewV7())))
		return err
	})
	require.ErrorIs(t, err, events.ErrProjectNotFound)
}

func TestEmitRequiresType(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	err := db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
		_, err := events.Emit(ctx, tx, events.Event{ProjectID: p})
		return err
	})
	require.Error(t, err)
}

// --- LoadSince / MinRetainedSeq ----------------------------------------------

func TestLoadSinceOrderedAndLimited(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	p, other := newProject(t, pool, u), newProject(t, pool, u)
	ctx := context.Background()
	for i := 0; i < 5; i++ {
		emit(t, pool, itemEvent(p))
		emit(t, pool, itemEvent(other))
	}

	evs, err := events.LoadSince(ctx, pool, p, 1, 3)
	require.NoError(t, err)
	var got []int64
	for _, e := range evs {
		assert.Equal(t, p, e.ProjectID)
		got = append(got, e.Seq)
	}
	assert.Equal(t, []int64{2, 3, 4}, got)

	evs, err = events.LoadSince(ctx, pool, p, 5, 3)
	require.NoError(t, err)
	assert.Empty(t, evs)

	// Works inside a tx too.
	require.NoError(t, db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		evs, err := events.LoadSince(ctx, tx, p, 4, 10)
		require.NoError(t, err)
		require.Len(t, evs, 1)
		assert.Equal(t, int64(5), evs[0].Seq)
		return nil
	}))
}

func TestMinRetainedSeq(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	ctx := context.Background()

	got, err := events.MinRetainedSeq(ctx, pool, p)
	require.NoError(t, err)
	assert.Equal(t, int64(1), got, "no events yet: event_seq + 1")

	for i := 0; i < 4; i++ {
		emit(t, pool, itemEvent(p))
	}
	got, err = events.MinRetainedSeq(ctx, pool, p)
	require.NoError(t, err)
	assert.Equal(t, int64(1), got)

	ageEvents(t, pool, p, 1, 2)
	_, err = events.Prune(ctx, pool, time.Now().Add(-24*time.Hour))
	require.NoError(t, err)
	got, err = events.MinRetainedSeq(ctx, pool, p)
	require.NoError(t, err)
	assert.Equal(t, int64(3), got, "smallest retained seq")

	ageEvents(t, pool, p, 3, 4)
	_, err = events.Prune(ctx, pool, time.Now().Add(-24*time.Hour))
	require.NoError(t, err)
	got, err = events.MinRetainedSeq(ctx, pool, p)
	require.NoError(t, err)
	assert.Equal(t, int64(5), got, "all pruned: event_seq + 1")

	_, err = events.MinRetainedSeq(ctx, pool, uuid.Must(uuid.NewV7()))
	require.ErrorIs(t, err, events.ErrProjectNotFound)
}

// --- Prune ------------------------------------------------------------------

// ageEvents moves created_at of the given seqs 40 days into the past.
func ageEvents(t *testing.T, pool *pgxpool.Pool, projectID uuid.UUID, seqs ...int64) {
	t.Helper()
	_, err := pool.Exec(context.Background(),
		`UPDATE project_events SET created_at = now() - interval '40 days'
		 WHERE project_id = $1 AND seq = ANY($2)`, projectID, seqs)
	require.NoError(t, err)
}

func TestPruneKeepsRecent(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	p, q := newProject(t, pool, u), newProject(t, pool, u)
	ctx := context.Background()
	for i := 0; i < 5; i++ {
		emit(t, pool, itemEvent(p))
		emit(t, pool, itemEvent(q))
	}
	ageEvents(t, pool, p, 1, 2, 3)
	ageEvents(t, pool, q, 1)

	n, err := events.Prune(ctx, pool, time.Now().Add(-30*24*time.Hour))
	require.NoError(t, err)
	assert.Equal(t, int64(4), n)

	evs, err := events.LoadSince(ctx, pool, p, 0, 100)
	require.NoError(t, err)
	assert.Equal(t, []int64{4, 5}, seqsOf(evs))
	evs, err = events.LoadSince(ctx, pool, q, 0, 100)
	require.NoError(t, err)
	assert.Equal(t, []int64{2, 3, 4, 5}, seqsOf(evs))

	n, err = events.Prune(ctx, pool, time.Now().Add(-30*24*time.Hour))
	require.NoError(t, err)
	assert.Zero(t, n, "second run is a no-op")
}

// created_at is the tx start time, so it is not monotonic in seq. Prune must
// still delete a contiguous prefix: a retained range with a hole would let a
// client resume across a missing event without being told to resync.
func TestPruneDeletesContiguousPrefix(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	ctx := context.Background()
	for i := 0; i < 4; i++ {
		emit(t, pool, itemEvent(p))
	}
	ageEvents(t, pool, p, 2) // seq 1 is "recent", seq 2 is old

	n, err := events.Prune(ctx, pool, time.Now().Add(-30*24*time.Hour))
	require.NoError(t, err)
	assert.Equal(t, int64(2), n)
	evs, err := events.LoadSince(ctx, pool, p, 0, 100)
	require.NoError(t, err)
	assert.Equal(t, []int64{3, 4}, seqsOf(evs))
}

func TestPruneInBatches(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	ctx := context.Background()
	_, err := pool.Exec(ctx, `
		WITH bump AS (UPDATE projects SET event_seq = 12 WHERE id = $1)
		INSERT INTO project_events (project_id, seq, type, payload, created_at)
		SELECT $1, g, 'item.updated', '{}', now() - interval '40 days' FROM generate_series(1, 12) g`, p)
	require.NoError(t, err)

	restore := events.SetPruneBatchSize(5)
	defer restore()
	n, err := events.Prune(ctx, pool, time.Now().Add(-30*24*time.Hour))
	require.NoError(t, err)
	assert.Equal(t, int64(12), n)
	got, err := events.MinRetainedSeq(ctx, pool, p)
	require.NoError(t, err)
	assert.Equal(t, int64(13), got)
}

func seqsOf(evs []events.Event) []int64 {
	var out []int64
	for _, e := range evs {
		out = append(out, e.Seq)
	}
	return out
}

// --- Dispatcher ----------------------------------------------------------------

func runDispatcher(t *testing.T, d *events.Dispatcher) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		d.Run(ctx)
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("Run did not return after cancel")
		}
	})
	select {
	case <-d.Started():
	case <-time.After(5 * time.Second):
		t.Fatal("dispatcher did not start")
	}
}

func TestDispatcherPublishesAfterCommitOnly(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	ctx := context.Background()
	pub := newFakePub()
	d := events.NewDispatcher(pool, pub)
	require.NoError(t, d.PollOnce(ctx))

	tx, err := pool.Begin(ctx)
	require.NoError(t, err)
	defer func() { _ = tx.Rollback(ctx) }()
	_, err = events.Emit(ctx, tx, itemEvent(p))
	require.NoError(t, err)

	require.NoError(t, d.PollOnce(ctx))
	assert.Empty(t, pub.seqs(p), "uncommitted event must not be published")

	require.NoError(t, tx.Commit(ctx))
	require.NoError(t, d.PollOnce(ctx))
	assert.Equal(t, []int64{1}, pub.seqs(p))

	// Rolled back events are never published; nothing is re-sent.
	boom := errors.New("boom")
	require.ErrorIs(t, db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := events.Emit(ctx, tx, itemEvent(p)); err != nil {
			return err
		}
		return boom
	}), boom)
	require.NoError(t, d.PollOnce(ctx))
	assert.Equal(t, []int64{1}, pub.seqs(p))
}

func TestDispatcherStartsFromCurrentSeq(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	old := newProject(t, pool, u)
	for i := 0; i < 3; i++ {
		emit(t, pool, itemEvent(old))
	}
	pub := newFakePub()
	d := events.NewDispatcher(pool, pub)
	runDispatcher(t, d)

	fresh := newProject(t, pool, u) // created after start: starts at 0
	emit(t, pool, itemEvent(old))
	emit(t, pool, itemEvent(fresh))
	d.Notify()

	pub.waitCount(t, 2, 5*time.Second)
	assert.Equal(t, []int64{4}, pub.seqs(old), "history before start is not re-published")
	assert.Equal(t, []int64{1}, pub.seqs(fresh))
}

func TestDispatcherPagesBacklogInOrder(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	ctx := context.Background()
	restore := events.SetDispatchPageSize(3)
	defer restore()
	pub := newFakePub()
	d := events.NewDispatcher(pool, pub)
	require.NoError(t, d.PollOnce(ctx))

	for i := 0; i < 10; i++ {
		emit(t, pool, itemEvent(p))
	}
	require.NoError(t, d.PollOnce(ctx))
	assert.Equal(t, seqRange(1, 10), pub.seqs(p))
}

func TestDispatcherSafetyTickWithoutNotify(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	pub := newFakePub()
	runDispatcher(t, events.NewDispatcher(pool, pub))

	emit(t, pool, itemEvent(p)) // no Notify
	pub.waitCount(t, 1, 3*time.Second)
	assert.Equal(t, []int64{1}, pub.seqs(p))
}

func TestNotifyNeverBlocks(t *testing.T) {
	pool := testutil.NewTestDB(t)
	d := events.NewDispatcher(pool, newFakePub())
	done := make(chan struct{})
	go func() {
		for i := 0; i < 100; i++ {
			d.Notify() // no Run goroutine draining the channel
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Notify blocked")
	}
	var nilD *events.Dispatcher
	nilD.Notify() // nil-safe
}

func TestConcurrentEmitsCommitInSeqOrder(t *testing.T) {
	pool := testutil.NewTestDB(t)
	u := newUser(t, pool)
	p := newProject(t, pool, u)
	pub := newFakePub()
	d := events.NewDispatcher(pool, pub)
	runDispatcher(t, d) // runs concurrently with the writers below

	const writers = 20
	var wg sync.WaitGroup
	errs := make(chan error, writers)
	start := make(chan struct{})
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			errs <- db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
				_, err := events.EmitAndNotify(ctx, tx, d, itemEvent(p))
				if err != nil {
					return err
				}
				time.Sleep(time.Duration(rand.IntN(6)) * time.Millisecond)
				return nil
			})
		}()
	}
	close(start)
	wg.Wait()
	close(errs)
	for err := range errs {
		require.NoError(t, err)
	}

	pub.waitCount(t, writers, 5*time.Second)
	// Give the dispatcher another wake and tick to expose any duplicate send.
	d.Notify()
	time.Sleep(1200 * time.Millisecond)
	assert.Equal(t, seqRange(1, writers), pub.seqs(p), "exactly 1..20, in order, no duplicates")
}

// Start takes the start snapshot before Run: an event committed between Start
// and Run (while HTTP is already serving) must still be published.
func TestDispatcherStartSnapshotsBeforeRun(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	emit(t, pool, itemEvent(p)) // history before Start: never re-published
	pub := newFakePub()
	d := events.NewDispatcher(pool, pub)
	require.NoError(t, d.Start(context.Background()))
	select {
	case <-d.Started():
	default:
		t.Fatal("Start returned before the snapshot was taken")
	}
	emit(t, pool, itemEvent(p)) // committed after Start, before Run
	runDispatcher(t, d)
	d.Notify()
	pub.waitCount(t, 1, 5*time.Second)
	assert.Equal(t, []int64{2}, pub.seqs(p))
}

func TestDispatcherStartFailsWithoutDB(t *testing.T) {
	pool := testutil.NewTestDB(t)
	d := events.NewDispatcher(pool, newFakePub())
	pool.Close()
	require.Error(t, d.Start(context.Background()))
}

// panicPub panics on the first event, then records like fakePub.
type panicPub struct {
	*fakePub
	panicked atomic.Bool
}

func (p *panicPub) PublishProject(id uuid.UUID, e events.Event) {
	if p.panicked.CompareAndSwap(false, true) {
		panic("boom")
	}
	p.fakePub.PublishProject(id, e)
}

func TestDispatcherRecoversPublisherPanic(t *testing.T) {
	pool := testutil.NewTestDB(t)
	p := newProject(t, pool, newUser(t, pool))
	ctx := context.Background()
	pub := &panicPub{fakePub: newFakePub()}
	d := events.NewDispatcher(pool, pub)
	require.NoError(t, d.Start(ctx))
	for i := 0; i < 3; i++ {
		emit(t, pool, itemEvent(p))
	}
	require.NoError(t, d.PollOnce(ctx))
	assert.True(t, pub.panicked.Load())
	assert.Equal(t, []int64{2, 3}, pub.seqs(p), "a panicking publish is skipped, the rest still go out")
	emit(t, pool, itemEvent(p))
	require.NoError(t, d.PollOnce(ctx))
	assert.Equal(t, []int64{2, 3, 4}, pub.seqs(p), "nothing is re-sent")
}

type alwaysPanicPub struct{}

func (alwaysPanicPub) PublishProject(uuid.UUID, events.Event) { panic("boom") }
func (alwaysPanicPub) PublishUser(uuid.UUID, any)             { panic("boom") }

type countPub struct{ project, user atomic.Int32 }

func (c *countPub) PublishProject(uuid.UUID, events.Event) { c.project.Add(1) }
func (c *countPub) PublishUser(uuid.UUID, any)             { c.user.Add(1) }

func TestMultiPublisherIsolatesPanics(t *testing.T) {
	c := &countPub{}
	m := events.MultiPublisher{alwaysPanicPub{}, c}
	var _ events.Publisher = m
	assert.NotPanics(t, func() {
		m.PublishProject(uuid.New(), events.Event{Type: events.PageCreated})
		m.PublishUser(uuid.New(), map[string]string{"type": "x"})
	})
	assert.EqualValues(t, 1, c.project.Load())
	assert.EqualValues(t, 1, c.user.Load())
}

func TestPageEventTypes(t *testing.T) {
	assert.Equal(t, 4, events.ProtocolVersion)
	assert.Equal(t, "page.created", events.PageCreated)
	assert.Equal(t, "page.updated", events.PageUpdated)
	assert.Equal(t, "page.deleted", events.PageDeleted)
	assert.Equal(t, "page.restored", events.PageRestored)
}
