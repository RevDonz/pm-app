package realtime

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"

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
		var raw string
		if ck, err := r.Cookie(auth.CookieName); err == nil {
			raw = ck.Value
		}
		user, slid, err := sessions.Lookup(r.Context(), raw)
		if errors.Is(err, auth.ErrUnauthenticated) {
			httpx.WriteError(w, &httpx.Error{Status: http.StatusUnauthorized, Code: "unauthenticated", Message: "Silakan masuk terlebih dahulu"})
			return
		}
		if err != nil {
			slog.Error("realtime: session lookup", "err", err)
			httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
			return
		}
		if hub.isClosing() {
			httpx.WriteError(w, &httpx.Error{Status: http.StatusServiceUnavailable, Code: "shutting_down", Message: "Server sedang dimulai ulang"})
			return
		}
		if slid {
			sessions.SetCookie(w, raw, auth.SessionMaxAge)
		}
		c := newConn(user.ID, raw, hub.connTimings())
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			// The library's own origin check is skipped on purpose: the exact
			// match against BASE_URL above is stricter (scheme included).
			InsecureSkipVerify: true,
			OnPongReceived:     func(context.Context, []byte) { c.touch() },
		})
		if err != nil {
			return // Accept already wrote the error response
		}
		c.ws = ws
		ws.SetReadLimit(maxMessageSize)
		if !hub.register(c) {
			_ = ws.Close(websocket.StatusGoingAway, "server shutting down")
			return
		}
		s := &session{hub: hub, pool: pool, c: c}
		s.serve(r.Context(), sessions)
	})
}

// session runs one accepted connection.
type session struct {
	hub  *Hub
	pool *pgxpool.Pool
	c    *conn
}

func (s *session) serve(parent context.Context, sessions *auth.Sessions) {
	ctx, cancel := context.WithCancel(parent)
	writerDone := make(chan struct{})
	go func() {
		s.c.writeLoop(ctx)
		close(writerDone)
	}()
	go s.c.keepalive(ctx, sessions)

	s.readLoop(ctx)

	s.hub.unregister(s.c)
	s.c.shutdown(websocket.StatusNormalClosure, "", false) // no-op if already closing
	<-writerDone
	cancel()
	_ = s.c.ws.CloseNow()
	s.hub.finished()
}

// readLoop handles inbound messages until the socket fails or closes.
func (s *session) readLoop(ctx context.Context) {
	for {
		typ, b, err := s.c.ws.Read(ctx)
		if err != nil {
			return
		}
		s.c.touch()
		if typ != websocket.MessageText {
			s.c.send(errMsg(errBadRequest, uuid.Nil))
			continue
		}
		s.handle(ctx, b)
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
		s.subscribe(ctx, projectID, m.Since)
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
		if code := s.hub.setPresence(s.c, projectID, item); code != "" {
			s.c.send(errMsg(code, projectID))
		}
	}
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
		ok, err := projects.CanView(ctx, q, s.c.userID, projectID)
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

// subscribe implements: register as a live listener (buffering), read the
// access check, seq and backlog in one snapshot, replay the backlog, send
// subscribed, then flush the buffered live events after the snapshot seq.
func (s *session) subscribe(ctx context.Context, projectID uuid.UUID, since *int64) {
	sub, code := s.hub.beginSubscribe(s.c, projectID)
	if code != "" {
		s.c.send(errMsg(code, projectID))
		return
	}
	snap, err := s.loadSnapshot(ctx, projectID, since)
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
	s.hub.finishSubscribe(s.c, projectID, sub, snap.seq)
}
