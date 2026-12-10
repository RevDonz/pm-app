package events

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db/dbq"
)

// tickInterval is the safety-net poll period for wakes that were missed (for
// example a commit made without Notify, or by another process).
const tickInterval = time.Second

// dispatchPageSize is how many events one LoadSince round fetches.
var dispatchPageSize = 500

// Dispatcher reads committed events and hands them to a Publisher, per
// project in strict seq order, each exactly once per process lifetime.
//
// Visibility is the ordering guarantee: under READ COMMITTED it only sees
// committed rows, and committed seqs of a project always form the gap-free
// prefix 1..event_seq (see Emit), so reading `seq > lastSent` never skips an
// event that commits later.
type Dispatcher struct {
	pool      *pgxpool.Pool
	pub       Publisher
	pageSize  int
	wake      chan struct{}
	started   chan struct{}
	startOnce sync.Once

	// lastSent is the highest published seq per project. It is owned by the
	// goroutine calling Run, and nil until the start snapshot is taken.
	lastSent map[uuid.UUID]int64
}

// NewDispatcher returns a Dispatcher publishing to pub. Call Start, then Run
// once.
func NewDispatcher(pool *pgxpool.Pool, pub Publisher) *Dispatcher {
	return &Dispatcher{
		pool:     pool,
		pub:      pub,
		pageSize: dispatchPageSize,
		wake:     make(chan struct{}, 1),
		started:  make(chan struct{}),
	}
}

// Notify wakes Run without blocking. Wakes coalesce: one pending wake is
// enough, because a dispatch cycle sends everything committed so far. Safe on
// a nil Dispatcher and from any goroutine.
func (d *Dispatcher) Notify() {
	if d == nil {
		return
	}
	select {
	case d.wake <- struct{}{}:
	default:
	}
}

// Start snapshots every project's current event_seq as already sent, so
// history is not re-published on startup; projects created later start from 0.
// Call it before serving any client: an event committed after the snapshot is
// always published, but one committed before it never is, so a subscriber
// accepted before Start returns could miss an event. Start is a no-op once the
// snapshot exists. It must not run concurrently with Run.
func (d *Dispatcher) Start(ctx context.Context) error {
	if d.lastSent != nil {
		return nil
	}
	return d.poll(ctx)
}

// Run dispatches on every Notify and every tickInterval until ctx is
// cancelled. If Start was not called, Run's first cycle takes the start
// snapshot instead. Run must not be called concurrently with itself.
func (d *Dispatcher) Run(ctx context.Context) {
	t := time.NewTicker(tickInterval)
	defer t.Stop()
	for {
		if err := d.poll(ctx); err != nil && ctx.Err() == nil {
			slog.Error("events: dispatch", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-d.wake:
		case <-t.C:
		}
	}
}

// poll runs one dispatch cycle: one query over projects(id, event_seq), then
// publishes the missing events of each project that moved. A failing project
// keeps its progress and does not hold back the others.
func (d *Dispatcher) poll(ctx context.Context) error {
	rows, err := dbq.New(d.pool).ListProjectEventSeqs(ctx)
	if err != nil {
		return fmt.Errorf("list project seqs: %w", err)
	}
	if d.lastSent == nil {
		d.lastSent = make(map[uuid.UUID]int64, len(rows))
		for _, r := range rows {
			d.lastSent[r.ID] = r.EventSeq
		}
		d.startOnce.Do(func() { close(d.started) })
		return nil
	}
	// Rebuilt each cycle so deleted projects drop out of the map.
	next := make(map[uuid.UUID]int64, len(rows))
	var errs []error
	for _, r := range rows {
		last := d.lastSent[r.ID] // 0 for a project created after start
		if r.EventSeq > last {
			last, err = d.drain(ctx, r.ID, last, r.EventSeq)
			if err != nil {
				errs = append(errs, fmt.Errorf("project %s: %w", r.ID, err))
			}
		}
		next[r.ID] = last
	}
	d.lastSent = next
	return errors.Join(errs...)
}

// drain publishes the project's events after last, page by page, until it
// has reached at least target. It returns the highest seq published.
func (d *Dispatcher) drain(ctx context.Context, projectID uuid.UUID, last, target int64) (int64, error) {
	for last < target {
		evs, err := LoadSince(ctx, d.pool, projectID, last, d.pageSize)
		if err != nil {
			return last, err
		}
		if len(evs) == 0 {
			// Only possible if Prune removed them before they were sent.
			slog.Warn("events: unsent events already pruned", "project_id", projectID, "from", last+1, "to", target)
			return target, nil
		}
		if evs[0].Seq != last+1 {
			slog.Warn("events: unsent events already pruned", "project_id", projectID, "from", last+1, "to", evs[0].Seq-1)
		}
		for _, e := range evs {
			d.publish(projectID, e)
			last = e.Seq
		}
	}
	return last, nil
}

// publish hands e to the Publisher. A panic is logged and the event counts as
// sent: one bad event must not kill the process or stall the project's stream
// (a subscriber that misses it sees a seq gap and resyncs).
func (d *Dispatcher) publish(projectID uuid.UUID, e Event) {
	defer func() {
		if r := recover(); r != nil {
			slog.Error("events: publisher panicked", "project_id", projectID, "seq", e.Seq, "panic", r)
		}
	}()
	d.pub.PublishProject(projectID, e)
}
