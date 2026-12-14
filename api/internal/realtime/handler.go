package realtime

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"runtime/debug"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/projects"
)

// maxReplay is the largest backlog a subscribe replays; further behind, the
// client is told to resync (a snapshot reload is cheaper).
const maxReplay = 1000

// pageLookupTimeout bounds the check of a presence page_id. The connection
// reads no other message meanwhile.
const pageLookupTimeout = 2 * time.Second

// Handler serves GET /ws. The Origin header must equal baseURL exactly (403
// bad_origin) and the pm_session cookie must be valid (401 unauthenticated),
// both checked before the upgrade. pool serves the subscribe snapshots.
func Handler(hub *Hub, sessions *auth.Sessions, pool *pgxpool.Pool, baseURL string) http.Handler {
	want := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if want == "" || r.Header.Get("Origin") != want {
			httpx.WriteError(w, &httpx.Error{Status: http.StatusForbidden, Code: "bad_origin", Message: "Permintaan ditolak"})
			return
		}
		// /ws takes only the session cookie (spec §5.8.2). An Authorization
		// Bearer header is refused before the cookie is read, so a token is
		// never mixed with a session here either.
		if _, bearer := auth.BearerToken(r.Header.Get("Authorization")); bearer {
			httpx.WriteError(w, &httpx.Error{Status: http.StatusUnauthorized, Code: "unauthenticated", Message: "Silakan masuk terlebih dahulu"})
			return
		}
		var raw string
		if ck, err := r.Cookie(auth.CookieName); err == nil {
			raw = ck.Value
		}
		user, sessionID, slid, err := sessions.LookupSession(r.Context(), raw)
		if errors.Is(err, auth.ErrUnauthenticated) {
			httpx.WriteError(w, &httpx.Error{Status: http.StatusUnauthorized, Code: "unauthenticated", Message: "Silakan masuk terlebih dahulu"})
			return
		}
		if err != nil {
			slog.Error("realtime: session lookup", "err", err)
			httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
			return
		}
		c := newConn(user.ID, raw, hub.connConfig())
		c.sessionID = sessionID
		if f := hub.beforeRegisterHook(); f != nil {
			f()
		}
		switch hub.register(c) {
		case errShuttingDown:
			httpx.WriteError(w, &httpx.Error{Status: http.StatusServiceUnavailable, Code: "shutting_down", Message: "Server sedang dimulai ulang"})
			return
		case errTooManyConnections:
			httpx.WriteError(w, &httpx.Error{Status: http.StatusTooManyRequests, Code: "too_many_connections", Message: "Terlalu banyak koneksi terbuka"})
			return
		}
		// Re-check the session now that c is registered: a logout whose
		// DisconnectSession ran between the lookup above and register missed
		// c, and the socket would outlive it until the periodic re-check.
		// Logout deletes the row before it disconnects, so either this read
		// sees the row gone, or the disconnect runs after register and finds c.
		// SessionID does not slide again (the lookup above did); the same
		// session must still be there.
		if again, err := sessions.SessionID(r.Context(), raw); err != nil || again != sessionID {
			hub.unregister(c)
			hub.finished()
			if err == nil || errors.Is(err, auth.ErrUnauthenticated) {
				httpx.WriteError(w, &httpx.Error{Status: http.StatusUnauthorized, Code: "unauthenticated", Message: "Silakan masuk terlebih dahulu"})
				return
			}
			slog.Error("realtime: session re-check", "err", err)
			httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
			return
		}
		if slid {
			sessions.SetCookie(w, raw, auth.SessionMaxAge)
		}
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			// The library's own origin check is skipped on purpose: the exact
			// match against BASE_URL above is stricter (scheme included).
			InsecureSkipVerify: true,
			OnPongReceived:     func(context.Context, []byte) { c.touch() },
		})
		if err != nil {
			// Accept already wrote the error response.
			hub.unregister(c)
			hub.finished()
			return
		}
		// Anything the hub queued before this point is written by the writer
		// started in serve; the hub itself never touches c.ws.
		c.ws = ws
		ws.SetReadLimit(maxMessageSize)
		s := &session{hub: hub, pool: pool, c: c, subq: make(chan subscribeReq, subscribeQueueSize)}
		s.serve(r.Context(), sessions)
	})
}

// subscribeQueueSize bounds the subscribes waiting for a connection's
// subscribe worker. The inbound rate limit does not keep it from filling (a
// burst of subscribes, re-subscribes included, can outpace slow snapshots);
// when it is full the connection is closed with 1008.
const subscribeQueueSize = 32

// session runs one accepted connection.
type session struct {
	hub  *Hub
	pool *pgxpool.Pool
	c    *conn
	// subq feeds the subscribe worker. Subscribes run off the read goroutine
	// (one at a time per connection), so pongs and other messages are still
	// read while a snapshot is loaded or a backlog is replayed.
	subq chan subscribeReq
}

type subscribeReq struct {
	projectID uuid.UUID
	since     *int64
	sub       *subscription
}

func (s *session) serve(parent context.Context, sessions *auth.Sessions) {
	ctx, cancel := context.WithCancel(parent)
	writerDone := make(chan struct{})
	go func() {
		s.c.writeLoop(ctx)
		close(writerDone)
	}()
	workerDone := make(chan struct{})
	go func() {
		s.subscribeLoop(ctx)
		close(workerDone)
	}()
	go s.c.keepalive(ctx, sessions)

	s.readLoop(ctx)

	s.hub.unregister(s.c)
	s.c.shutdown(websocket.StatusNormalClosure, "", false) // no-op if already closing
	<-writerDone
	cancel()
	<-workerDone
	_ = s.c.ws.CloseNow()
	s.hub.finished()
}

// readLoop handles inbound messages until the socket fails or closes, or the
// client exceeds the inbound rate limit (closed with 1008).
func (s *session) readLoop(ctx context.Context) {
	bucket := newTokenBucket(s.c.l.msgRate, s.c.l.msgBurst)
	for {
		typ, b, err := s.c.ws.Read(ctx)
		if err != nil {
			return
		}
		s.c.touch()
		if !bucket.allow(time.Now()) {
			s.c.shutdown(websocket.StatusPolicyViolation, "rate limit exceeded", false)
			return
		}
		if typ != websocket.MessageText {
			s.c.send(errMsg(errBadRequest, uuid.Nil))
			continue
		}
		s.handle(ctx, b)
	}
}

// subscribeLoop runs queued subscribes one at a time until ctx ends. It runs
// in its own goroutine, outside net/http's per-request recover, so it
// recovers a panic itself: logs it and closes this connection with 1011
// (the semaphore is released by loadSnapshotLimited's defer).
func (s *session) subscribeLoop(ctx context.Context) {
	defer func() {
		if r := recover(); r != nil {
			slog.Error("realtime: subscribe panicked", "user_id", s.c.userID, "panic", r, "stack", string(debug.Stack()))
			s.c.shutdown(websocket.StatusInternalError, "internal error", false)
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case req := <-s.subq:
			s.subscribe(ctx, req)
		}
	}
}

func (s *session) handle(ctx context.Context, b []byte) {
	var m inbound
	if err := json.Unmarshal(b, &m); err != nil {
		s.c.send(errMsg(errBadRequest, uuid.Nil))
		return
	}
	if m.Type == inPing {
		s.c.send(msgPong)
		return
	}
	var projectID uuid.UUID
	switch m.Type {
	case inSubscribe, inUnsubscribe, inPresence:
		id, err := uuid.Parse(m.ProjectID)
		if err != nil {
			s.c.send(errMsg(errBadRequest, uuid.Nil))
			return
		}
		projectID = id
	default:
		s.c.send(errMsg(errBadRequest, uuid.Nil))
		return
	}
	switch m.Type {
	case inSubscribe:
		if m.Since != nil && *m.Since < 0 {
			s.c.send(errMsg(errBadRequest, projectID))
			return
		}
		// Registering the pending listener here, in read order, means a
		// presence or unsubscribe sent right after this subscribe sees it.
		sub, code := s.hub.beginSubscribe(s.c, projectID)
		if code != "" {
			s.c.send(errMsg(code, projectID))
			return
		}
		select {
		case s.subq <- subscribeReq{projectID: projectID, since: m.Since, sub: sub}:
		default:
			s.hub.abortSubscribe(s.c, projectID, sub, nil)
			s.c.shutdown(websocket.StatusPolicyViolation, "too many pending subscribes", false)
		}
	case inUnsubscribe:
		s.hub.unsubscribe(s.c, projectID)
	case inPresence:
		var item *uuid.UUID
		if m.ItemID != nil {
			id, err := uuid.Parse(*m.ItemID)
			if err != nil {
				s.c.send(errMsg(errBadRequest, projectID))
				return
			}
			item = &id
		}
		var page *uuid.UUID
		if m.PageID != nil {
			id, err := uuid.Parse(*m.PageID)
			if err != nil {
				s.c.send(errMsg(errBadRequest, projectID))
				return
			}
			recorded, subscribed := s.hub.presencePage(s.c, projectID)
			if !subscribed {
				s.c.send(errMsg(errNotSubscribed, projectID))
				return
			}
			page = &id
			if compareID(recorded, page) != 0 {
				switch ok, err := s.mayName(ctx, projectID, id); {
				case err != nil:
					// Unknown: say that they left what they had open, rather
					// than refuse and keep showing the old item and page.
					page = nil
				case !ok:
					s.c.send(errMsg(errBadRequest, projectID))
					return
				}
			}
		}
		if code := s.hub.setPresence(s.c, projectID, item, page); code != "" {
			s.c.send(errMsg(code, projectID))
		}
	}
}

// mayName reports whether presence may name the page: live, in the project,
// and visible to the user (the subscription may still be pending, so this
// must not tell an outsider which pages exist). An error means that the check
// failed or took too long; it is logged.
func (s *session) mayName(ctx context.Context, projectID, pageID uuid.UUID) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, pageLookupTimeout)
	defer cancel()
	ok, err := dbq.New(s.pool).PageInProject(ctx, dbq.PageInProjectParams{PageID: pageID, ProjectID: projectID, UserID: s.c.userID})
	if err != nil && !errors.Is(ctx.Err(), context.Canceled) {
		slog.Warn("realtime: presence page check", "project_id", projectID, "err", err)
	}
	return ok, err
}

// snapshot is what a subscribe reads in one REPEATABLE READ transaction, so a
// concurrent Prune cannot open a gap between the checks and the backlog.
type snapshot struct {
	canView bool
	seq     int64 // project event_seq
	resync  bool  // since cannot be served from the retained log
	backlog []events.Event
}

func (s *session) loadSnapshot(ctx context.Context, projectID uuid.UUID, since *int64) (snapshot, error) {
	var snap snapshot
	err := db.WithTxIso(ctx, s.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		// /ws is session-only (a Bearer header is refused at the upgrade).
		ok, err := projects.CanView(ctx, q, auth.User{ID: s.c.userID}, projectID)
		if err != nil || !ok {
			return err
		}
		snap.canView = true
		if snap.seq, err = q.GetProjectEventSeq(ctx, projectID); err != nil {
			return err
		}
		if since == nil || *since == snap.seq {
			return nil
		}
		minSeq, err := events.MinRetainedSeq(ctx, tx, projectID)
		if err != nil {
			return err
		}
		if *since < minSeq-1 || *since > snap.seq || snap.seq-*since > maxReplay {
			snap.resync = true
			return nil
		}
		snap.backlog, err = events.LoadSince(ctx, tx, projectID, *since, maxReplay)
		if err != nil {
			return err
		}
		// Committed seqs are the contiguous prefix 1..event_seq and nothing
		// below minSeq is missing, so this holds; verify rather than trust.
		if int64(len(snap.backlog)) != snap.seq-*since || snap.backlog[0].Seq != *since+1 {
			slog.Error("realtime: backlog not contiguous", "project_id", projectID, "since", *since, "seq", snap.seq, "got", len(snap.backlog))
			snap.resync = true
		}
		return nil
	})
	return snap, err
}

// subscribe implements, for a listener beginSubscribe already registered
// (buffering live events): read the access check, seq and backlog in one
// snapshot, replay the backlog, send subscribed, then flush the buffered live
// events after the snapshot seq. Replay and flush are paced by the send queue,
// so neither can overflow it.
func (s *session) subscribe(ctx context.Context, req subscribeReq) {
	projectID, sub := req.projectID, req.sub
	if !s.hub.isCurrent(s.c, projectID, sub) {
		return // unsubscribed or replaced while queued
	}
	snap, err := s.loadSnapshotLimited(ctx, projectID, req.since)
	if f := s.hub.afterSnapshotHook(); f != nil {
		f()
	}
	switch {
	case err != nil:
		if ctx.Err() == nil {
			slog.Error("realtime: subscribe snapshot", "project_id", projectID, "err", err)
		}
		s.hub.abortSubscribe(s.c, projectID, sub, errMsg(errInternal, projectID))
		return
	case !snap.canView:
		s.hub.abortSubscribe(s.c, projectID, sub, errMsg(errForbidden, projectID))
		return
	case snap.resync:
		s.hub.abortSubscribe(s.c, projectID, sub, resyncMsg(projectID))
		return
	}
	for _, e := range snap.backlog {
		b, err := encodeEvent(projectID, e)
		if err != nil {
			slog.Error("realtime: encode backlog event", "project_id", projectID, "seq", e.Seq, "err", err)
			s.hub.abortSubscribe(s.c, projectID, sub, resyncMsg(projectID))
			return
		}
		if err := s.hub.sendBacklog(ctx, s.c, projectID, sub, b); err != nil {
			return // the subscription or the connection ended meanwhile
		}
	}
	if !s.hub.markSubscribed(s.c, projectID, sub, snap.seq) {
		return
	}
	for {
		evs, live := s.hub.takePending(s.c, projectID, sub)
		if live {
			return
		}
		for _, ev := range evs {
			if err := s.hub.sendPending(ctx, s.c, projectID, sub, ev); err != nil {
				return
			}
		}
	}
}

// loadSnapshotLimited is loadSnapshot behind the hub's process-wide
// semaphore, so subscribe storms cannot take over the shared DB pool.
func (s *session) loadSnapshotLimited(ctx context.Context, projectID uuid.UUID, since *int64) (snapshot, error) {
	select {
	case s.hub.snapSem <- struct{}{}:
	case <-ctx.Done():
		return snapshot{}, ctx.Err()
	}
	defer func() { <-s.hub.snapSem }()
	return s.loadSnapshot(ctx, projectID, since)
}
