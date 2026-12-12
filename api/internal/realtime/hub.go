package realtime

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/projects"
)

const (
	// maxSubscriptions caps the projects one connection may subscribe to.
	maxSubscriptions = 20
	// pendingBufferSize caps the live events held for a subscription while its
	// snapshot and backlog are read; overflowing it turns into resync_required.
	// The buffer is flushed paced by the send queue (like the backlog), so its
	// size is independent of sendQueueSize.
	pendingBufferSize = 4096
	// snapshotSlots bounds concurrent subscribe snapshot transactions in the
	// process, so subscribe storms leave the DB pool to the HTTP API.
	snapshotSlots = 8
	// recheckTimeout bounds the access re-check the dispatcher waits for.
	recheckTimeout = 2 * time.Second
)

// viewersFunc returns the subset of userIDs that may view the project.
type viewersFunc func(ctx context.Context, projectID uuid.UUID, userIDs []uuid.UUID) ([]uuid.UUID, error)

// Hub tracks connections, per-project subscriptions and presence. It
// implements events.Publisher, members.Disconnector and
// projects.Broadcaster. All its state is guarded by mu; sends under mu never
// block (conn.send only enqueues). Lock order: Hub.mu, then conn.mu.
type Hub struct {
	mu      sync.Mutex
	closing bool
	active  sync.WaitGroup // one per registered connection handler
	conns   map[*conn]struct{}
	byUser  map[uuid.UUID]map[*conn]struct{}
	rooms   map[uuid.UUID]*room
	timings timings
	limits  limits
	viewers viewersFunc
	snapSem chan struct{} // snapshotSlots tokens
	// afterSnapshot, if set (tests only), runs after a subscribe read its
	// snapshot, while the subscription is still pending.
	afterSnapshot func()
	// beforeRegister, if set (tests only), runs in the handshake between the
	// session lookup and register.
	beforeRegister func()
}

// room is the hub state of one project.
type room struct {
	subs     map[*conn]*subscription
	presence map[*conn]presenceEntry // conns that announced presence → what they have open

	lastPresence time.Time // last presence broadcast
	presenceDue  bool      // a coalesced presence broadcast is scheduled
	// deletedPages were deleted while the room exists (see presencePagesLocked).
	deletedPages map[uuid.UUID]bool
}

// subscription is one conn's stream of one project.
type subscription struct {
	// pending: the snapshot and backlog are still being read; live events are
	// buffered in buf (bounded; overflow is set when it fills up).
	pending  bool
	buf      []outEvent
	overflow bool
	// lastSeq is the highest seq delivered. Live events must arrive as
	// exactly lastSeq+1: lower is a duplicate, higher is a gap.
	lastSeq int64
}

type outEvent struct {
	seq int64
	b   []byte
}

// NewHub returns a hub that re-checks project access against pool.
func NewHub(pool *pgxpool.Pool) *Hub {
	return &Hub{
		conns:   make(map[*conn]struct{}),
		byUser:  make(map[uuid.UUID]map[*conn]struct{}),
		rooms:   make(map[uuid.UUID]*room),
		timings: defaultTimings,
		limits:  defaultLimits,
		snapSem: make(chan struct{}, snapshotSlots),
		viewers: func(ctx context.Context, projectID uuid.UUID, userIDs []uuid.UUID) ([]uuid.UUID, error) {
			return projects.ViewersAmong(ctx, dbq.New(pool), projectID, userIDs)
		},
	}
}

// --- connections -------------------------------------------------------------

func (h *Hub) connConfig() connConfig {
	h.mu.Lock()
	defer h.mu.Unlock()
	return connConfig{t: h.timings, l: h.limits}
}

// register errors.
var (
	errShuttingDown       = errors.New("realtime: shutting down")
	errTooManyConnections = errors.New("realtime: too many connections")
)

// register adds c before the upgrade, or fails once Shutdown has begun or a
// connection cap (per user, per process) is reached. On success the caller
// must call unregister, then finished once the socket is closed.
func (h *Hub) register(c *conn) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closing {
		return errShuttingDown
	}
	if len(h.conns) >= h.limits.conns || len(h.byUser[c.userID]) >= h.limits.connsPerUser {
		return errTooManyConnections
	}
	h.active.Add(1)
	h.conns[c] = struct{}{}
	if h.byUser[c.userID] == nil {
		h.byUser[c.userID] = make(map[*conn]struct{})
	}
	h.byUser[c.userID][c] = struct{}{}
	return nil
}

func (h *Hub) beforeRegisterHook() func() {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.beforeRegister
}

// unregister drops c with its subscriptions and presence.
func (h *Hub) unregister(c *conn) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for pid := range c.subs {
		if r := h.rooms[pid]; r != nil {
			h.dropLocked(pid, r, c, nil)
		}
	}
	delete(h.conns, c)
	if m := h.byUser[c.userID]; m != nil {
		delete(m, c)
		if len(m) == 0 {
			delete(h.byUser, c.userID)
		}
	}
}

// finished marks a registered connection's handler as done (see Shutdown).
func (h *Hub) finished() { h.active.Done() }

// Shutdown closes every connection with 1001 (going away), refuses new ones,
// and waits for their handlers to finish or ctx to end. Safe to call twice.
func (h *Hub) Shutdown(ctx context.Context) {
	h.mu.Lock()
	h.closing = true
	for c := range h.conns {
		c.shutdown(websocket.StatusGoingAway, "server shutting down", true)
	}
	h.mu.Unlock()
	done := make(chan struct{})
	go func() {
		h.active.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// DisconnectUser sends session_revoked to every connection of the user and
// closes them (members.Disconnector).
func (h *Hub) DisconnectUser(userID uuid.UUID) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.byUser[userID] {
		c.revoke()
	}
}

// DisconnectSession is DisconnectUser for the connections of one session only
// (auth.SessionDisconnector: logout).
func (h *Hub) DisconnectSession(sessionID uuid.UUID) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.conns {
		if c.sessionID == sessionID {
			c.revoke()
		}
	}
}

// PublishUser delivers msg, marshalled as is, to every connection of the user
// (events.Publisher).
func (h *Hub) PublishUser(userID uuid.UUID, msg any) {
	b, err := json.Marshal(msg)
	if err != nil {
		slog.Error("realtime: publish user: encode", "err", err)
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.byUser[userID] {
		c.send(b)
	}
}

// BroadcastProjectsChanged tells every connection to reload its project list
// (projects.Broadcaster).
func (h *Hub) BroadcastProjectsChanged() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.conns {
		c.send(msgProjectsChanged)
	}
}

// --- project events ------------------------------------------------------------

// PublishProject delivers a committed event to the project's subscribers
// (events.Publisher). Called from the dispatcher goroutine in seq order.
//
// For project.members_changed and project.updated it first re-checks, with
// one query bounded by recheckTimeout, which subscribers may still view the
// project, and ends the subscriptions of those who lost access before this or
// any later event is delivered. That query is the only way it blocks.
func (h *Hub) PublishProject(projectID uuid.UUID, e events.Event) {
	if e.Type == events.ProjectMembersChanged || e.Type == events.ProjectUpdated {
		h.recheckAccess(projectID)
	}
	b, encErr := encodeEvent(projectID, e)
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[projectID]
	if r == nil {
		return
	}
	if encErr != nil {
		// Skipping it silently would leave subscribers stale; make them reload.
		slog.Error("realtime: encode event", "project_id", projectID, "seq", e.Seq, "err", encErr)
		for c := range r.subs {
			h.dropLocked(projectID, r, c, resyncMsg(projectID))
		}
		return
	}
	ev := outEvent{seq: e.Seq, b: b}
	for c, s := range r.subs {
		if s.pending {
			if len(s.buf) < pendingBufferSize {
				s.buf = append(s.buf, ev)
			} else {
				s.overflow = true
			}
			continue
		}
		h.deliverLocked(projectID, r, c, s, ev)
	}
	h.presencePagesLocked(projectID, r, e)
}

// deliverLocked sends ev to a live subscription, enforcing exactly-once,
// in-order delivery. A gap means an event this subscriber never got (for
// example pruned before dispatch): the subscription ends with resync_required.
func (h *Hub) deliverLocked(projectID uuid.UUID, r *room, c *conn, s *subscription, ev outEvent) {
	switch {
	case ev.seq <= s.lastSeq: // duplicate or stale
	case ev.seq > s.lastSeq+1:
		slog.Warn("realtime: seq gap, resync", "project_id", projectID, "user_id", c.userID, "last", s.lastSeq, "got", ev.seq)
		h.dropLocked(projectID, r, c, resyncMsg(projectID))
	default:
		s.lastSeq = ev.seq
		c.send(ev.b)
	}
}

// dropLocked ends c's subscription to the project, removes its presence
// there, and sends msg (if any) to c.
func (h *Hub) dropLocked(projectID uuid.UUID, r *room, c *conn, msg []byte) {
	if _, ok := r.subs[c]; !ok {
		return
	}
	delete(r.subs, c)
	delete(c.subs, projectID)
	h.removePresenceLocked(projectID, r, c)
	if len(r.subs) == 0 {
		delete(h.rooms, projectID)
	}
	if msg != nil {
		c.send(msg)
	}
}

// recheckAccess ends the subscriptions of users who can no longer view the
// project. If the check fails it fails closed: every subscriber gets
// resync_required, and resubscribing re-runs the subscribe-time access check.
func (h *Hub) recheckAccess(projectID uuid.UUID) {
	h.mu.Lock()
	r := h.rooms[projectID]
	if r == nil {
		h.mu.Unlock()
		return
	}
	checked := make(map[uuid.UUID]bool)
	var ids []uuid.UUID
	for c := range r.subs {
		if !checked[c.userID] {
			checked[c.userID] = true
			ids = append(ids, c.userID)
		}
	}
	viewers := h.viewers
	h.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), recheckTimeout)
	allowed, err := viewers(ctx, projectID, ids)
	cancel()

	h.mu.Lock()
	defer h.mu.Unlock()
	r = h.rooms[projectID]
	if r == nil {
		return
	}
	if err != nil {
		slog.Error("realtime: access re-check failed, resyncing subscribers", "project_id", projectID, "err", err)
		for c := range r.subs {
			h.dropLocked(projectID, r, c, resyncMsg(projectID))
		}
		return
	}
	ok := make(map[uuid.UUID]bool, len(allowed))
	for _, id := range allowed {
		ok[id] = true
	}
	// A conn that subscribed after ids was collected is not in checked: its
	// own subscribe-time check ran after this event committed.
	for c := range r.subs {
		if checked[c.userID] && !ok[c.userID] {
			h.dropLocked(projectID, r, c, errMsg(errForbidden, projectID))
		}
	}
}

// --- subscribe -------------------------------------------------------------------

// beginSubscribe registers a pending subscription of c to the project, so
// live events published from now on are buffered, not lost. Re-subscribing
// replaces the previous subscription of the same project. It returns an error
// code instead when c is at maxSubscriptions.
func (h *Hub) beginSubscribe(c *conn, projectID uuid.UUID) (*subscription, string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[projectID]
	if r == nil {
		if len(c.subs) >= maxSubscriptions {
			return nil, errTooManySubscriptions
		}
		r = &room{subs: make(map[*conn]*subscription), presence: make(map[*conn]presenceEntry)}
		h.rooms[projectID] = r
	} else if _, resub := r.subs[c]; !resub && len(c.subs) >= maxSubscriptions {
		return nil, errTooManySubscriptions
	}
	s := &subscription{pending: true}
	r.subs[c] = s
	c.subs[projectID] = struct{}{}
	return s, ""
}

// afterSnapshotHook returns the test hook (nil in production).
func (h *Hub) afterSnapshotHook() func() {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.afterSnapshot
}

// currentLocked reports whether s is still c's subscription to the project; it is
// not once access was revoked, a resync was forced, or c unsubscribed.
func (h *Hub) currentLocked(c *conn, projectID uuid.UUID, s *subscription) (*room, bool) {
	r := h.rooms[projectID]
	return r, r != nil && r.subs[c] == s
}

// abortSubscribe ends a pending subscription and sends msg, unless it already
// ended (and its own message was sent).
func (h *Hub) abortSubscribe(c *conn, projectID uuid.UUID, s *subscription, msg []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if r, ok := h.currentLocked(c, projectID, s); ok {
		h.dropLocked(projectID, r, c, msg)
	}
}

// sendBacklog queues one replayed event for a pending subscription. It waits
// for room in c's queue first, and fails with errClosed if the subscription
// ended meanwhile (so nothing is sent after forbidden or resync_required).
func (h *Hub) sendBacklog(ctx context.Context, c *conn, projectID uuid.UUID, s *subscription, b []byte) error {
	if err := c.waitRoom(ctx); err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := h.currentLocked(c, projectID, s); !ok {
		return errClosed
	}
	c.send(b)
	return nil
}

// isCurrent is currentLocked under the lock.
func (h *Hub) isCurrent(c *conn, projectID uuid.UUID, s *subscription) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	_, ok := h.currentLocked(c, projectID, s)
	return ok
}

// markSubscribed sends subscribed for a pending subscription whose backlog
// was replayed up to seq. It stays pending until takePending finds its buffer
// empty. It reports false if the subscription ended.
func (h *Hub) markSubscribed(c *conn, projectID uuid.UUID, s *subscription, seq int64) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.currentLocked(c, projectID, s)
	if !ok {
		return false
	}
	if s.overflow {
		h.dropLocked(projectID, r, c, resyncMsg(projectID))
		return false
	}
	s.lastSeq = seq
	c.send(encode(subscribedMsg{Type: "subscribed", ProjectID: projectID, Seq: seq, Protocol: events.ProtocolVersion}))
	return true
}

// takePending hands out the live events buffered so far. When there are none
// the subscription goes live atomically (later events are delivered directly)
// and gets the project's current presence (or, if c announced presence while
// pending, a broadcast reveals it to all); live is then true. live is also
// true when the subscription ended (an overflowed buffer ends it with
// resync_required).
func (h *Hub) takePending(c *conn, projectID uuid.UUID, s *subscription) (evs []outEvent, live bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.currentLocked(c, projectID, s)
	if !ok {
		return nil, true
	}
	if s.overflow {
		h.dropLocked(projectID, r, c, resyncMsg(projectID))
		return nil, true
	}
	if len(s.buf) == 0 {
		s.pending, s.buf = false, nil
		if _, ok := r.presence[c]; ok {
			// Presence sent while pending was hidden; reveal it to everyone
			// (c included) now that the access check passed.
			h.schedulePresenceLocked(projectID, r)
		} else {
			h.sendPresenceLocked(projectID, r, c)
		}
		return nil, true
	}
	evs, s.buf = s.buf, nil
	return evs, false
}

// sendPending delivers one buffered event (same duplicate and gap rules as a
// live event) once c's queue has room. It fails with errClosed if the
// subscription ended, including by a gap.
func (h *Hub) sendPending(ctx context.Context, c *conn, projectID uuid.UUID, s *subscription, ev outEvent) error {
	if err := c.waitRoom(ctx); err != nil {
		return err
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.currentLocked(c, projectID, s)
	if !ok {
		return errClosed
	}
	h.deliverLocked(projectID, r, c, s, ev)
	if _, ok := h.currentLocked(c, projectID, s); !ok {
		return errClosed
	}
	return nil
}

// unsubscribe ends c's subscription to the project, if any.
func (h *Hub) unsubscribe(c *conn, projectID uuid.UUID) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if r := h.rooms[projectID]; r != nil {
		h.dropLocked(projectID, r, c, nil)
	}
}
