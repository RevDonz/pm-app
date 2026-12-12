package webhooks

import (
	"context"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
)

const (
	notifierRefreshEvery   = time.Minute
	notifierRefreshTimeout = 10 * time.Second
)

// Notifier wakes the delivery worker when a project with an active webhook
// gets an event. It is a member of the dispatcher's events.MultiPublisher, so
// PublishProject only looks up an in-memory set and never blocks.
//
// Wake has a buffer of one and wakes coalesce: one pending wake is enough,
// because a worker round reads everything committed so far. A wake can be
// lost (the set is up to a minute old for a change made by another process,
// or a refresh failed); the worker's 5 s poll covers that.
type Notifier struct {
	pool   *pgxpool.Pool
	active atomic.Pointer[map[uuid.UUID]struct{}]
	wake   chan struct{}
	soon   chan struct{}

	refreshMu sync.Mutex // one reload at a time: an older read never replaces a newer one
}

var _ events.Publisher = (*Notifier)(nil)

// NewNotifier returns a notifier that knows no webhook until its first
// Refresh (Run does one at once).
func NewNotifier(pool *pgxpool.Pool) *Notifier {
	n := &Notifier{pool: pool, wake: make(chan struct{}, 1), soon: make(chan struct{}, 1)}
	n.active.Store(&map[uuid.UUID]struct{}{})
	return n
}

// Wake is the channel the worker waits on.
func (n *Notifier) Wake() <-chan struct{} { return n.wake }

// PublishProject wakes the worker when the project has an active webhook.
func (n *Notifier) PublishProject(projectID uuid.UUID, _ events.Event) {
	if n.hasActive(projectID) {
		signal(n.wake)
	}
}

// PublishUser does nothing: user frames are not project events.
func (n *Notifier) PublishUser(uuid.UUID, any) {}

func (n *Notifier) hasActive(projectID uuid.UUID) bool {
	_, ok := (*n.active.Load())[projectID]
	return ok
}

// Refresh reloads the set of projects with an active webhook.
func (n *Notifier) Refresh(ctx context.Context) error {
	n.refreshMu.Lock()
	defer n.refreshMu.Unlock()
	ids, err := dbq.New(n.pool).ListActiveWebhookProjects(ctx)
	if err != nil {
		return err
	}
	set := make(map[uuid.UUID]struct{}, len(ids))
	for _, id := range ids {
		set[id] = struct{}{}
	}
	n.active.Store(&set)
	return nil
}

// RefreshSoon asks Run to reload the set now, without blocking. Register it
// with db.OnCommit, never call it inside the transaction: the reload must
// read the committed change. Safe on a nil Notifier.
func (n *Notifier) RefreshSoon() {
	if n != nil {
		signal(n.soon)
	}
}

// Run reloads the set at once, every minute and after RefreshSoon, until ctx
// ends. Run it once per process.
func (n *Notifier) Run(ctx context.Context) {
	tick := time.NewTicker(notifierRefreshEvery)
	defer tick.Stop()
	for {
		rctx, cancel := context.WithTimeout(ctx, notifierRefreshTimeout)
		err := n.Refresh(rctx)
		cancel()
		if err != nil && ctx.Err() == nil {
			slog.Warn("webhook notifier refresh failed", "err", err)
		}
		// A webhook just created or resumed may have events that were
		// published before this reload knew it.
		signal(n.wake)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-n.soon:
		}
	}
}

func signal(c chan struct{}) {
	select {
	case c <- struct{}{}:
	default:
	}
}
