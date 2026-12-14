package webhooks

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"runtime/debug"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
)

const (
	// dbConns is the most pool connections the worker uses at a time next to
	// the leader's, however many webhooks and pings are under way: none is
	// held during a POST. With the leader's that is 4 of the 20 in production.
	dbConns = 3
	// dbTimeout bounds one use of a connection, the wait for it included.
	dbTimeout = 10 * time.Second

	// maxPings is how many pings may wait or be under way.
	maxPings = 64

	// A round that failed on our side (a database error, a panic) is not the
	// receiver's failure, so it is no attempt; the webhook sits out this long,
	// doubling up to holdMax, while the others go on. An admin's change ends
	// the hold. From holdMax on last_error says so.
	holdMin = 10 * time.Second
	holdMax = 5 * time.Minute

	// secretsEvery is how often expired previous secrets are cleared.
	secretsEvery = time.Minute

	// maxError is the length webhooks_last_error_check and
	// webhook_deliveries_error_check allow, here in bytes.
	maxError = 500

	errTextUnreadable = "Isi event tidak bisa dibaca; event dilewati."
	errTextStalled    = "Pengiriman tertunda karena gangguan di server."
)

// errRoundOver ends a round without fault: the webhook was paused, changed,
// deleted or is scheduled for a retry. errNotLeader ends the term: another
// worker moved a cursor.
var (
	errRoundOver = errors.New("webhooks: round over")
	errNotLeader = errors.New("webhooks: the cursor was moved by another worker")
)

// Worker delivers project events to webhooks (spec §5.9.3): at least once,
// in order per webhook, one event per POST.
//
// Of all processes only the leader (leader.go) delivers. It starts a round
// for each due webhook, at most Slots at a time, the one not served the
// longest first. A round reads the events after the webhook's cursor and
// POSTs them one by one. The cursor moves only after a 2xx, with the attempt
// in webhook_deliveries, so a crash in between repeats an event under the
// same X-PM-Delivery and never loses one. No transaction and no pool
// connection is open during a POST.
//
// Webhooks do not affect each other: each has its own goroutine, whose panic
// ends only its round, and its own retry schedule.
type Worker struct {
	pool     *pgxpool.Pool
	guard    *Guard
	notifier *Notifier // may be nil: then only the poll finds events
	baseURL  string
	cfg      WorkerConfig
	rnd      func() float64

	holdMin, holdMax time.Duration // fields for the tests

	db          chan struct{} // a semaphore of dbConns
	pings       chan ping
	outstanding chan struct{} // a semaphore of maxPings
}

// NewWorker returns a worker; Run starts it.
func NewWorker(pool *pgxpool.Pool, guard *Guard, n *Notifier, baseURL string, cfg WorkerConfig) *Worker {
	return &Worker{pool: pool, guard: guard, notifier: n, baseURL: baseURL, cfg: cfg, rnd: rand.Float64, holdMin: holdMin, holdMax: holdMax,
		db: make(chan struct{}, dbConns), pings: make(chan ping, maxPings), outstanding: make(chan struct{}, maxPings)}
}

// Run delivers until ctx ends. It then lets a POST under way finish and
// stores its result (at most 10 s each), so no cursor is left half way, and
// starts no further one. Run it once, and end it before closing the pool.
func (w *Worker) Run(ctx context.Context) {
	var wg sync.WaitGroup
	wg.Go(func() { w.runPings(ctx) })
	for ctx.Err() == nil {
		w.term(ctx)
		select {
		case <-ctx.Done():
		case <-time.After(w.cfg.LeaderRetry):
		}
	}
	wg.Wait()
}

// term leads, if this process can, until the leadership is lost or ctx ends.
func (w *Worker) term(ctx context.Context) {
	defer logPanic("leader", uuid.Nil, nil)
	l := w.elect(ctx)
	if l == nil {
		return
	}
	defer l.release() // after every round of this term has ended
	slog.Info("webhook worker: leading")
	w.lead(ctx, l)
}

// finished is the end of a round.
type finished struct {
	id   uuid.UUID
	hold *hold // nil: no fault
}

// hold keeps a webhook out of the queue after a fault on our side, as long as
// it has the version the fault happened under.
type hold struct {
	until   time.Time
	delay   time.Duration
	version int64
}

// after is the hold of the next fault.
func (h hold) after(version int64, shortest, longest time.Duration) hold {
	d := min(max(2*h.delay, shortest), longest)
	return hold{until: time.Now().Add(d), delay: d, version: version}
}

// lead schedules rounds. Every pass first asks the leader's connection for a
// sign of life, so a lost lock stops all sending after the POSTs under way.
func (w *Worker) lead(ctx context.Context, l *leader) {
	ctx, stepDown := context.WithCancelCause(ctx)
	done := make(chan finished, w.cfg.Slots)
	under := map[uuid.UUID]running{}
	defer func() {
		stepDown(nil)
		for range len(under) {
			<-done
		}
	}()
	held := map[uuid.UUID]hold{}
	var wake <-chan struct{}
	if w.notifier != nil {
		wake = w.notifier.Wake()
	}
	var cleared time.Time
	for {
		if err := l.check(ctx); err != nil {
			if ctx.Err() == nil {
				slog.Warn("webhook worker: leader connection lost, stepping down", "err", err)
			}
			return
		}
		if time.Since(cleared) >= secretsEvery {
			cleared = time.Now()
			w.clearSecrets(ctx)
		}
		wait := w.pass(ctx, under, held, func(d dbq.ListDueWebhooksRow, fast bool) {
			last := held[d.ID] // the zero hold if none, or of an earlier version
			go func() {
				f := finished{id: d.ID}
				defer func() { done <- f }()
				defer logPanic("round", d.ID, nil) // round has its own guard; this is for what follows it
				err := w.round(ctx, d.ID, fast)
				switch {
				case errors.Is(err, errNotLeader):
					stepDown(errNotLeader)
				case err != nil && ctx.Err() == nil:
					h := last.after(d.Version, w.holdMin, w.holdMax)
					slog.Warn("webhook worker: round failed, webhook on hold", "webhook_id", d.ID, "for", h.delay.String(), "err", err)
					f.hold = &h
					if h.delay >= w.holdMax {
						w.noteStalled(ctx, d.ID, d.Version)
					}
				}
			}()
		})
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
		case <-wake:
		case <-timer.C:
		case f := <-done:
			delete(under, f.id)
			delete(held, f.id)
			if f.hold != nil {
				held[f.id] = *f.hold
			}
		}
		timer.Stop()
		if ctx.Err() != nil {
			if errors.Is(context.Cause(ctx), errNotLeader) {
				slog.Warn("webhook worker: stepping down", "err", errNotLeader)
			}
			return
		}
	}
}

// pass starts a round of every due webhook there is a slot for, and returns
// how long to wait when nothing else happens.
func (w *Worker) pass(ctx context.Context, under map[uuid.UUID]running, held map[uuid.UUID]hold, start func(d dbq.ListDueWebhooksRow, fast bool)) time.Duration {
	wait := w.cfg.Poll
	now := w.cfg.Now()
	var due []dbq.ListDueWebhooksRow
	var next pgtype.Timestamptz
	if err := w.withDB(ctx, func(ctx context.Context, conn *pgxpool.Conn) (err error) {
		q := dbq.New(conn)
		if due, err = q.ListDueWebhooks(ctx, tstz(now)); err == nil {
			next, err = q.NextWebhookRetry(ctx, tstz(now))
		}
		return err
	}); err != nil {
		if ctx.Err() == nil {
			slog.Warn("webhook worker: list due webhooks", "err", err)
		}
		return wait
	}
	for _, d := range due {
		if _, ok := under[d.ID]; ok {
			continue
		}
		if h, ok := held[d.ID]; ok {
			if h.version != d.Version { // resumed or changed since
				delete(held, d.ID)
			} else if time.Now().Before(h.until) {
				continue
			}
		}
		fast := isFast(d.AvgDurationMs, d.Attempt)
		if !w.cfg.slotFor(under, d.ProjectID, fast) {
			continue
		}
		under[d.ID] = running{project: d.ProjectID, fast: fast}
		start(d, fast)
	}
	if next.Valid {
		wait = min(wait, next.Time.Sub(now))
	}
	for id, h := range held {
		switch left := time.Until(h.until); {
		case left > 0:
			wait = min(wait, left)
		case left < -w.holdMax: // long forgotten, perhaps deleted
			delete(held, id)
		}
	}
	return max(wait, time.Millisecond)
}

// hook is a webhook as one round delivers to it. It holds the secrets: never
// log or serialise it.
type hook struct {
	dbq.GetWebhookForDeliveryRow
}

func (h *hook) host() string { return noticeHost(h.Url) }

// round delivers to one webhook until nothing is left, something fails, or
// its share is used up: RoundEvents events or RoundTime. An error is a fault
// on our side, a panic included, or errNotLeader.
func (w *Worker) round(ctx context.Context, id uuid.UUID, fast bool) (err error) {
	defer logPanic("round", id, &err)
	if err = w.serve(ctx, id, fast); errors.Is(err, errRoundOver) {
		return nil
	}
	return err
}

func (w *Worker) serve(ctx context.Context, id uuid.UUID, fast bool) error {
	started := time.Now()
	var h hook
	var evs []events.Event
	if err := w.withDB(ctx, func(ctx context.Context, conn *pgxpool.Conn) (err error) {
		h, evs, err = w.begin(ctx, conn, id)
		return err
	}); err != nil {
		return err
	}
	if !h.GapNotified {
		if err := w.deliverGap(ctx, &h); err != nil {
			return err
		}
	}
	// passed is the last event that needs no POST any more; h.LastSeq is the
	// cursor in the database. Skipped events in between are written with the
	// next result, or at the end.
	passed := h.LastSeq
	var fault error
	for _, e := range evs {
		if ctx.Err() != nil || time.Since(started) >= w.cfg.RoundTime || e.Seq != passed+1 {
			break
		}
		var body []byte
		var out Outcome
		if fault = w.withDB(ctx, func(ctx context.Context, conn *pgxpool.Conn) (err error) {
			q := dbq.New(conn)
			if body, out, err = Build(ctx, q, w.baseURL, h.ID, h.EventTypes, e); err != nil || out != Send {
				return err
			}
			return w.recheck(ctx, q, &h)
		}); fault != nil {
			break
		}
		switch out {
		case Skip:
			passed = e.Seq
			continue
		case Unreadable:
			if err := w.skipUnreadable(ctx, &h, e); err != nil {
				return err
			}
			passed = e.Seq
			continue
		}
		took, err := w.deliver(ctx, &h, delivery{id: DeliveryID(h.ID, e), typ: e.Type, seq: &e.Seq, body: body}, passed, e.Seq)
		if err != nil {
			return err
		}
		passed = e.Seq
		if fast && took >= slowMs*time.Millisecond {
			break // it may be slow after all: give the slot of the fast ones back
		}
	}
	if passed > h.LastSeq && !errors.Is(fault, errRoundOver) && !errors.Is(fault, errNotLeader) {
		if err := w.advance(ctx, &h, passed); err != nil {
			return err
		}
	}
	return fault
}

// begin takes the webhook for a round: its owner must be active and see the
// project, and the events after the cursor must still exist.
func (w *Worker) begin(ctx context.Context, conn *pgxpool.Conn, id uuid.UUID) (h hook, evs []events.Event, err error) {
	q := dbq.New(conn)
	row, err := q.BeginWebhookRound(ctx, dbq.BeginWebhookRoundParams{ID: id, Now: tstz(w.cfg.Now())})
	if errors.Is(err, pgx.ErrNoRows) { // paused or deleted since the pass
		return h, nil, errRoundOver
	}
	if err != nil {
		return h, nil, fmt.Errorf("webhooks: begin round: %w", err)
	}
	h = hook{dbq.GetWebhookForDeliveryRow(row)}
	if !h.OwnerOk {
		return h, nil, w.ownerLost(ctx, q, &h)
	}
	if evs, err = events.LoadSince(ctx, conn, h.ProjectID, h.LastSeq, w.cfg.RoundEvents); err != nil {
		return h, nil, err
	}
	// Seqs have no holes except where events were pruned (or a restore was not
	// followed by after-restore). One right after the cursor is recorded here;
	// serve ends the round at one further on, which the next round then finds
	// here. project_seq was read first, so an empty answer below it means that
	// everything is gone.
	gapTo := h.LastSeq
	if len(evs) > 0 {
		gapTo = evs[0].Seq - 1
	} else if h.ProjectSeq > h.LastSeq {
		gapTo = h.ProjectSeq
	}
	if gapTo > h.LastSeq {
		row, err := q.RecordWebhookGap(ctx, dbq.RecordWebhookGapParams{ID: h.ID, Version: h.Version, Prev: h.LastSeq, ToSeq: gapTo, At: tstz(w.cfg.Now())})
		if errors.Is(err, pgx.ErrNoRows) {
			return h, nil, w.why(ctx, q, &h)
		}
		if err != nil {
			return h, nil, fmt.Errorf("webhooks: record gap: %w", err)
		}
		logGap(h.ID, h.ProjectID, h.LastSeq+1, gapTo)
		h = hook{dbq.GetWebhookForDeliveryRow(row)}
	}
	return h, evs, nil
}

// recheck reads the webhook again right before a POST: a pause, a new URL, a
// resume or an owner without access must stop the next event, not the next
// round.
func (w *Worker) recheck(ctx context.Context, q *dbq.Queries, h *hook) error {
	row, err := q.GetWebhookForDelivery(ctx, h.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return errRoundOver
	}
	if err != nil {
		return fmt.Errorf("webhooks: recheck: %w", err)
	}
	if row.State != stateActive || row.Version != h.Version {
		return errRoundOver // a new round starts from the new configuration
	}
	if row.LastSeq != h.LastSeq {
		return errNotLeader
	}
	if !row.OwnerOk {
		return w.ownerLost(ctx, q, h)
	}
	return nil
}

// why explains a write that changed no row: errNotLeader when the cursor was
// moved under an unchanged version, else errRoundOver (an admin's change, a
// deletion, a gap that grew).
func (w *Worker) why(ctx context.Context, q *dbq.Queries, h *hook) error {
	row, err := q.GetWebhookForDelivery(ctx, h.ID)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return errRoundOver
	case err != nil:
		return fmt.Errorf("webhooks: recheck: %w", err)
	case row.State == stateActive && row.Version == h.Version && row.LastSeq != h.LastSeq:
		return errNotLeader
	}
	return errRoundOver
}

func (w *Worker) ownerLost(ctx context.Context, q *dbq.Queries, h *hook) error {
	if err := markOwnerLost(ctx, q, h.ID, h.ProjectID, h.Version); err != nil {
		return err
	}
	return errRoundOver
}

// markOwnerLost stops a webhook whose owner is deactivated or cannot see the
// project, unless it changed since version.
func markOwnerLost(ctx context.Context, q *dbq.Queries, id, projectID uuid.UUID, version int64) error {
	n, err := q.MarkWebhookOwnerLost(ctx, dbq.MarkWebhookOwnerLostParams{ID: id, Version: version})
	if err != nil {
		return fmt.Errorf("webhooks: owner lost: %w", err)
	}
	if n > 0 {
		slog.Warn("webhook stopped: its owner is deactivated or cannot see the project", "webhook_id", id, "project_id", projectID)
	}
	return nil
}

// advance moves the cursor past events that need no POST.
func (w *Worker) advance(ctx context.Context, h *hook, to int64) error {
	return w.store(ctx, h, to, func(ctx context.Context, q *dbq.Queries) (int64, error) {
		return q.AdvanceWebhookCursor(ctx, dbq.AdvanceWebhookCursorParams{ID: h.ID, Version: h.Version, Prev: h.LastSeq, ToSeq: to, Stalled: errTextStalled})
	})
}

// skipUnreadable moves past an event Build could not read and shows it in the
// delivery log (attempt 0: nothing was sent), by its identity only.
func (w *Worker) skipUnreadable(ctx context.Context, h *hook, e events.Event) error {
	text := errTextUnreadable
	return w.store(ctx, h, e.Seq, func(ctx context.Context, q *dbq.Queries) (int64, error) {
		n, err := q.AdvanceWebhookCursor(ctx, dbq.AdvanceWebhookCursorParams{ID: h.ID, Version: h.Version, Prev: h.LastSeq, ToSeq: e.Seq, Stalled: errTextStalled})
		if err != nil || n == 0 {
			return n, err
		}
		id, err := uuid.NewV7()
		if err != nil {
			return 0, err
		}
		_, err = q.InsertWebhookDelivery(ctx, dbq.InsertWebhookDeliveryParams{ID: id, WebhookID: h.ID, DeliveryID: DeliveryID(h.ID, e),
			Seq: &e.Seq, EventType: e.Type, Error: &text, At: tstz(w.cfg.Now())})
		return n, err
	})
}

// delivery is one thing to POST. seq is nil for a ping.
type delivery struct {
	id, typ string
	seq     *int64
	body    []byte
}

// deliverGap tells the receiver about events it will never get, before any
// later one, with the retry rules of an event. The cursor stays.
func (w *Worker) deliverGap(ctx context.Context, h *hook) error {
	if ctx.Err() != nil {
		return errRoundOver
	}
	if h.GapFromSeq == nil || h.GapToSeq == nil || h.GapReason == nil {
		return fmt.Errorf("webhooks: webhook %s has an incomplete gap", h.ID)
	}
	from, to, reason := *h.GapFromSeq, *h.GapToSeq, *h.GapReason
	at := w.cfg.Now()
	if h.GapAt.Valid {
		at = h.GapAt.Time // the same body on every retry
	}
	var body []byte
	if err := w.withDB(ctx, func(ctx context.Context, conn *pgxpool.Conn) (err error) {
		q := dbq.New(conn)
		if body, err = BuildGap(ctx, q, h.ID, h.ProjectID, from, to, reason, at); err != nil {
			return err
		}
		return w.recheck(ctx, q, h)
	}); err != nil {
		return err
	}
	_, err := w.attempt(ctx, h, delivery{id: GapDeliveryID(h.ID, to), typ: typeGap, seq: &to, body: body}, h.LastSeq, h.LastSeq,
		func(ctx context.Context, q *dbq.Queries, status int32, now time.Time) (int64, error) {
			return q.RecordWebhookGapSuccess(ctx, dbq.RecordWebhookGapSuccessParams{ID: h.ID, Version: h.Version, Prev: h.LastSeq,
				Status: &status, At: tstz(now), GapFrom: from, GapTo: to, GapReason: reason})
		})
	return err
}

// deliver POSTs an event. passed is the cursor if it fails (events skipped
// before it), to if it is accepted.
func (w *Worker) deliver(ctx context.Context, h *hook, d delivery, passed, to int64) (time.Duration, error) {
	return w.attempt(ctx, h, d, passed, to, func(ctx context.Context, q *dbq.Queries, status int32, now time.Time) (int64, error) {
		return q.RecordWebhookSuccess(ctx, dbq.RecordWebhookSuccessParams{ID: h.ID, Version: h.Version, Prev: h.LastSeq, ToSeq: to,
			Status: &status, At: tstz(now)})
	})
}

// attempt is one POST and its result: the row in the delivery log, always,
// and the webhook's new state, only while it is still the one the POST was
// made for. A nil error means the receiver accepted it and h is up to date.
func (w *Worker) attempt(ctx context.Context, h *hook, d delivery, passed, to int64,
	accepted func(ctx context.Context, q *dbq.Queries, status int32, now time.Time) (int64, error)) (time.Duration, error) {
	n := h.Attempt + 1
	at := w.cfg.Now()
	res := w.post(ctx, h, d, at)
	now := w.cfg.Now()
	ok := res.ErrKind == ""

	cursor := to
	fail := dbq.RecordWebhookFailureParams{ID: h.ID, Version: h.Version, Prev: h.LastSeq, ToSeq: passed, Attempt: n,
		FailingSince: h.FailingSince, Status: status(res), Error: truncated(res.Err), State: stateActive}
	if !ok {
		cursor = passed
		if !fail.FailingSince.Valid {
			fail.FailingSince = tstz(now)
		}
		switch {
		case res.Status == http.StatusGone:
			gone := "gone"
			fail.State, fail.PausedReason = statePaused, &gone
		case now.Sub(fail.FailingSince.Time) >= w.cfg.FailAfter:
			fail.State = "failing"
		default:
			fail.NextAttemptAt = tstz(NextAttempt(int(n), now, w.cfg, w.rnd))
		}
		slog.Warn("webhook delivery failed", "webhook_id", h.ID, "host", h.host(), "seq", *d.seq, "type", d.typ, "attempt", n,
			"status", res.Status, "kind", res.ErrKind, "state", fail.State)
	}
	err := w.store(ctx, h, cursor, func(ctx context.Context, q *dbq.Queries) (int64, error) {
		if err := w.logAttempt(ctx, q, h.ID, d, n, res, at); err != nil {
			return 0, err
		}
		if ok {
			return accepted(ctx, q, int32(res.Status), now)
		}
		return q.RecordWebhookFailure(ctx, fail)
	})
	if err == nil && !ok {
		err = errRoundOver // until the next attempt
	}
	if err == nil {
		h.Attempt, h.FailingSince = 0, pgtype.Timestamptz{}
	}
	return res.Duration, err
}

// post sends d now. The guard bounds it (10 s in all); a shutdown does not
// cut it short.
func (w *Worker) post(ctx context.Context, h *hook, d delivery, at time.Time) Result {
	hdr := http.Header{}
	hdr.Set("Content-Type", "application/json")
	hdr.Set("X-PM-Event", d.typ)
	hdr.Set("X-PM-Delivery", d.id)
	hdr.Set("X-PM-Signature", Sign(SigningSecrets(h.Secret, h.PrevSecret, timePtr(h.PrevSecretUntil), at), at, d.body))
	return w.guard.Post(context.WithoutCancel(ctx), h.Url, d.body, hdr)
}

func (w *Worker) logAttempt(ctx context.Context, q *dbq.Queries, webhookID uuid.UUID, d delivery, n int32, res Result, at time.Time) error {
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	p := dbq.InsertWebhookDeliveryParams{ID: id, WebhookID: webhookID, DeliveryID: d.id, Seq: d.seq, EventType: d.typ, Attempt: n,
		Status: status(res), DurationMs: int32(res.Duration.Milliseconds()), At: tstz(at)}
	if res.ErrKind != "" {
		kind, text := string(res.ErrKind), truncated(res.Err)
		p.ErrorKind, p.Error = &kind, &text
	}
	_, err = q.InsertWebhookDelivery(ctx, p)
	return err
}

// store writes a result that puts the cursor at to: write's statements in one
// transaction, also while shutting down. When the last of them changed no
// row, the transaction is still committed (the attempt stays in the log) and
// the error is why's.
func (w *Worker) store(ctx context.Context, h *hook, to int64, write func(ctx context.Context, q *dbq.Queries) (int64, error)) error {
	var verdict error
	err := w.withDB(context.WithoutCancel(ctx), func(ctx context.Context, conn *pgxpool.Conn) error {
		return pgx.BeginFunc(ctx, conn, func(tx pgx.Tx) error {
			q := dbq.New(tx)
			n, err := write(ctx, q)
			if err != nil {
				return err
			}
			if n == 0 {
				verdict = w.why(ctx, q, h)
				if !errors.Is(verdict, errRoundOver) && !errors.Is(verdict, errNotLeader) {
					return verdict
				}
			}
			return nil
		})
	})
	if err != nil {
		return fmt.Errorf("webhooks: store result: %w", err)
	}
	if verdict == nil {
		h.LastSeq = to
	}
	return verdict
}

// noteStalled shows the owner that nothing arrives because of us.
func (w *Worker) noteStalled(ctx context.Context, id uuid.UUID, version int64) {
	if err := w.withDB(ctx, func(ctx context.Context, conn *pgxpool.Conn) error {
		_, err := dbq.New(conn).NoteWebhookStalled(ctx, dbq.NoteWebhookStalledParams{ID: id, Version: version, Error: errTextStalled})
		return err
	}); err != nil && ctx.Err() == nil {
		slog.Warn("webhook worker: note stalled", "webhook_id", id, "err", err)
	}
}

func (w *Worker) clearSecrets(ctx context.Context) {
	if err := w.withDB(ctx, func(ctx context.Context, conn *pgxpool.Conn) error {
		_, err := dbq.New(conn).ClearExpiredWebhookSecrets(ctx, tstz(w.cfg.Now()))
		return err
	}); err != nil && ctx.Err() == nil {
		slog.Warn("webhook worker: clear expired secrets", "err", err)
	}
}

// ping is a queued webhook.ping.
type ping struct{ webhook, id uuid.UUID }

// EnqueuePing queues a webhook.ping and returns its X-PM-Delivery; ok is
// false when too many are waiting. A ping is sent by the process that got the
// request, leader or not, to a webhook in any state: it never moves a cursor
// and changes nothing but the delivery log. One whose owner lost access is
// dropped (the handler refuses it first), and so are pings still waiting when
// the process stops.
func (w *Worker) EnqueuePing(webhookID uuid.UUID) (deliveryID string, ok bool) {
	select {
	case w.outstanding <- struct{}{}:
	default:
		return "", false
	}
	p := ping{webhook: webhookID, id: uuid.New()}
	w.pings <- p // has room: outstanding counts the ones in it
	return PingDeliveryID(webhookID, p.id), true
}

// runPings sends each ping on its own, so one slow receiver delays nobody's.
func (w *Worker) runPings(ctx context.Context) {
	var wg sync.WaitGroup
	defer wg.Wait()
	for {
		select {
		case <-ctx.Done():
			return
		case p := <-w.pings:
			wg.Go(func() {
				defer func() { <-w.outstanding }()
				defer logPanic("ping", p.webhook, nil)
				if err := w.ping(ctx, p); err != nil && ctx.Err() == nil {
					slog.Warn("webhook ping failed on our side", "webhook_id", p.webhook, "err", err)
				}
			})
		}
	}
}

func (w *Worker) ping(ctx context.Context, p ping) error {
	at := w.cfg.Now()
	var h hook
	d := delivery{id: PingDeliveryID(p.webhook, p.id), typ: typePing}
	err := w.withDB(ctx, func(ctx context.Context, conn *pgxpool.Conn) (err error) {
		q := dbq.New(conn)
		if h.GetWebhookForDeliveryRow, err = q.GetWebhookForDelivery(ctx, p.webhook); err != nil {
			return err
		}
		if !h.OwnerOk { // lost since the handler looked
			return errRoundOver
		}
		d.body, err = BuildPing(ctx, q, h.ID, h.ProjectID, p.id, at)
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) || errors.Is(err, errRoundOver) { // deleted, or no owner
		return nil
	}
	if err != nil {
		return err
	}
	res := w.post(ctx, &h, d, at)
	return w.withDB(context.WithoutCancel(ctx), func(ctx context.Context, conn *pgxpool.Conn) error {
		return w.logAttempt(ctx, dbq.New(conn), h.ID, d, 1, res, at)
	})
}

// withDB runs fn with one pool connection, of which the worker uses at most
// dbConns at a time. Never POST inside fn.
func (w *Worker) withDB(ctx context.Context, fn func(ctx context.Context, conn *pgxpool.Conn) error) error {
	ctx, cancel := context.WithTimeout(ctx, dbTimeout)
	defer cancel()
	select {
	case w.db <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-w.db }()
	conn, err := w.pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	return fn(ctx, conn)
}

// logPanic, deferred, turns a panic into a log line and, if err is set, an
// error. It names the panic's type, never its value, which may quote an
// event or a URL.
func logPanic(what string, webhookID uuid.UUID, err *error) {
	p := recover()
	if p == nil {
		return
	}
	slog.Error("webhook worker: panic", "in", what, "webhook_id", webhookID, "panic", fmt.Sprintf("%T", p), "stack", string(debug.Stack()))
	if err != nil {
		*err = errors.New("webhooks: panic")
	}
}

func status(r Result) *int32 {
	if r.Status == 0 {
		return nil
	}
	s := int32(r.Status)
	return &s
}

func truncated(s string) string {
	s, _ = truncate(s, maxError)
	return s
}

func tstz(t time.Time) pgtype.Timestamptz { return pgtype.Timestamptz{Time: t, Valid: true} }
