package realtime_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/realtime"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

// wait is the deadline for anything that should happen "promptly".
const wait = 5 * time.Second

// quiet is how long a client must stay silent to count as "received nothing".
const quiet = 400 * time.Millisecond

// --- environment ---------------------------------------------------------------

type env struct {
	t     *testing.T
	pool  *pgxpool.Pool
	hub   *realtime.Hub
	d     *events.Dispatcher
	srv   *httptest.Server
	wsURL string
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	hub := realtime.NewHub(pool)
	d := events.NewDispatcher(pool, hub)
	ctx, cancel := context.WithCancel(context.Background())
	require.NoError(t, d.Start(ctx))
	done := make(chan struct{})
	go func() { d.Run(ctx); close(done) }()
	h := server.New(server.Deps{
		Pool: pool, BaseURL: baseURL, Dispatcher: d, Hub: hub,
		Broadcaster: hub, Disconnector: hub, SessionDisconnector: hub,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	srv := httptest.NewServer(h)
	t.Cleanup(func() {
		sctx, scancel := context.WithTimeout(context.Background(), wait)
		defer scancel()
		hub.Shutdown(sctx)
		srv.Close()
		cancel()
		<-done
	})
	return &env{t: t, pool: pool, hub: hub, d: d, srv: srv, wsURL: "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"}
}

// user creates a user and returns its id and a session cookie value.
func (e *env) user(role string) (uuid.UUID, string) {
	e.t.Helper()
	ctx := context.Background()
	email := fmt.Sprintf("u%s@x.test", strings.ReplaceAll(uuid.NewString(), "-", "")[:12])
	var id uuid.UUID
	require.NoError(e.t, db.WithTx(ctx, e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		id, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: email, Name: "U", Password: "rahasia123", Role: role})
		return err
	}))
	raw, err := auth.NewSessions(e.pool).Create(ctx, id)
	require.NoError(e.t, err)
	return id, raw
}

func (e *env) api(method, path, body, session string) int {
	e.t.Helper()
	req, err := http.NewRequest(method, e.srv.URL+path, strings.NewReader(body))
	require.NoError(e.t, err)
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(&http.Cookie{Name: auth.CookieName, Value: session})
	res, err := http.DefaultClient.Do(req)
	require.NoError(e.t, err)
	defer res.Body.Close()
	return res.StatusCode
}

var keyN atomic.Int32

func (e *env) project(adminSession string, private bool) uuid.UUID {
	e.t.Helper()
	key := fmt.Sprintf("RT%d", keyN.Add(1))
	body, _ := json.Marshal(map[string]any{"name": "Proyek " + key, "key": key, "is_private": private})
	req, err := http.NewRequest("POST", e.srv.URL+"/api/projects", strings.NewReader(string(body)))
	require.NoError(e.t, err)
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(&http.Cookie{Name: auth.CookieName, Value: adminSession})
	res, err := http.DefaultClient.Do(req)
	require.NoError(e.t, err)
	defer res.Body.Close()
	require.Equal(e.t, http.StatusCreated, res.StatusCode)
	var p struct{ ID uuid.UUID }
	require.NoError(e.t, json.NewDecoder(res.Body).Decode(&p))
	return p.ID
}

func (e *env) addMember(adminSession string, p, u uuid.UUID) {
	e.t.Helper()
	require.Equal(e.t, http.StatusNoContent,
		e.api("POST", "/api/projects/"+p.String()+"/members", `{"user_id":"`+u.String()+`"}`, adminSession))
}

func (e *env) seq(p uuid.UUID) int64 {
	e.t.Helper()
	var s int64
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT event_seq FROM projects WHERE id = $1`, p).Scan(&s))
	return s
}

// emitItem commits one item event and wakes the dispatcher; returns its seq.
func (e *env) emitItem(p uuid.UUID) int64 {
	e.t.Helper()
	var seq int64
	require.NoError(e.t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		seq, err = events.EmitAndNotify(ctx, tx, e.d, events.Event{
			ProjectID: p, Type: events.ItemUpdated, EntityID: uuid.Must(uuid.NewV7()), Version: 1,
			ClientMutationID: "cm-1", Payload: json.RawMessage(`{"title":"x"}`),
		})
		return err
	}))
	return seq
}

// --- client ----------------------------------------------------------------------

type msg struct {
	Type      string `json:"type"`
	ProjectID string `json:"project_id"`
	Code      string `json:"code"`
	Seq       int64  `json:"seq"`
	Event     *struct {
		Seq              int64           `json:"seq"`
		Type             string          `json:"type"`
		EntityID         *uuid.UUID      `json:"entity_id"`
		Version          int64           `json:"version"`
		ClientMutationID string          `json:"client_mutation_id"`
		ActorUserID      *uuid.UUID      `json:"actor_user_id"`
		Payload          json.RawMessage `json:"payload"`
	} `json:"event"`
	Users []struct {
		UserID uuid.UUID  `json:"user_id"`
		ItemID *uuid.UUID `json:"item_id"`
		PageID *uuid.UUID `json:"page_id"`
	} `json:"users"`
	Raw string `json:"-"`
}

type client struct {
	t    *testing.T
	ws   *websocket.Conn
	msgs chan msg
	// closeErr is set once the read loop ends.
	closed  chan struct{}
	readErr error
}

func dialRaw(t *testing.T, url, origin, session string) (*websocket.Conn, *http.Response, error) {
	h := http.Header{}
	if origin != "" {
		h.Set("Origin", origin)
	}
	if session != "" {
		h.Set("Cookie", auth.CookieName+"="+session)
	}
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	return websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: h})
}

func (e *env) dial(session string) *client {
	e.t.Helper()
	ws, _, err := dialRaw(e.t, e.wsURL, baseURL, session)
	require.NoError(e.t, err)
	return e.startClient(ws, true)
}

// startClient starts the read loop unless read is false (a client that never
// reads, so never answers pings).
func (e *env) startClient(ws *websocket.Conn, read bool) *client {
	c := &client{t: e.t, ws: ws, msgs: make(chan msg, 4096), closed: make(chan struct{})}
	e.t.Cleanup(func() { _ = ws.CloseNow() })
	if read {
		go c.readLoop()
	}
	return c
}

func (c *client) readLoop() {
	defer close(c.closed)
	for {
		_, b, err := c.ws.Read(context.Background())
		if err != nil {
			c.readErr = err
			return
		}
		var m msg
		if err := json.Unmarshal(b, &m); err != nil {
			c.readErr = err
			return
		}
		m.Raw = string(b)
		c.msgs <- m
	}
}

func (c *client) send(v any) {
	c.t.Helper()
	b, err := json.Marshal(v)
	require.NoError(c.t, err)
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	require.NoError(c.t, c.ws.Write(ctx, websocket.MessageText, b))
}

func (c *client) subscribe(p uuid.UUID, since *int64) {
	c.t.Helper()
	c.send(map[string]any{"type": "subscribe", "project_id": p, "since": since})
}

// background reports message types tests skip unless they ask for them:
// presence is lossy by design, projects_changed accompanies membership edits.
func background(typ string) bool { return typ == "presence" || typ == "projects_changed" }

// recv returns the next message, or false once the connection closed with
// nothing left to read or the deadline passed. Messages read before the close
// always win over it.
func (c *client) recv(deadline <-chan time.Time) (msg, bool) {
	select {
	case m := <-c.msgs:
		return m, true
	default:
	}
	select {
	case m := <-c.msgs:
		return m, true
	case <-c.closed:
		select {
		case m := <-c.msgs:
			return m, true
		default:
			return msg{}, false
		}
	case <-deadline:
		return msg{}, false
	}
}

// next returns the next message, skipping background messages unless the
// wanted type is one of them.
func (c *client) next(want string) msg {
	c.t.Helper()
	deadline := time.After(wait)
	for {
		m, ok := c.recv(deadline)
		if !ok {
			var cause any = "timeout"
			select {
			case <-c.closed:
				cause = c.readErr
			default:
			}
			c.t.Fatalf("no %q message: %v", want, cause)
		}
		if background(m.Type) && m.Type != want {
			continue
		}
		require.Equal(c.t, want, m.Type, "unexpected message %s", m.Raw)
		return m
	}
}

func (c *client) expectSubscribed(p uuid.UUID) int64 {
	c.t.Helper()
	m := c.next("subscribed")
	assert.Equal(c.t, p.String(), m.ProjectID)
	return m.Seq
}

func (c *client) expectEvent(p uuid.UUID, seq int64) msg {
	c.t.Helper()
	m := c.next("event")
	assert.Equal(c.t, p.String(), m.ProjectID)
	require.NotNil(c.t, m.Event, m.Raw)
	assert.Equal(c.t, seq, m.Event.Seq, m.Raw)
	return m
}

func (c *client) expectError(code string) msg {
	c.t.Helper()
	m := c.next("error")
	assert.Equal(c.t, code, m.Code, m.Raw)
	return m
}

// expectNothing asserts that no non-background message arrives within quiet.
func (c *client) expectNothing() {
	c.t.Helper()
	deadline := time.After(quiet)
	for {
		select {
		case m := <-c.msgs:
			if background(m.Type) {
				continue
			}
			c.t.Fatalf("unexpected message %s", m.Raw)
		case <-deadline:
			return
		}
	}
}

// expectClose waits for the server to close the socket and returns the code.
func (c *client) expectClose() websocket.StatusCode {
	c.t.Helper()
	select {
	case <-c.closed:
		return websocket.CloseStatus(c.readErr)
	case <-time.After(wait):
		c.t.Fatal("connection not closed")
		return 0
	}
}

func ptr[T any](v T) *T { return &v }

// --- tests -----------------------------------------------------------------------

func TestWSRejectsForeignOriginAndNoSession(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, sess := e.user("member")

	for _, tc := range []struct {
		name, origin, session string
		status                int
		code                  string
	}{
		{"foreign origin", "http://evil.test", sess, 403, "bad_origin"},
		{"missing origin", "", sess, 403, "bad_origin"},
		{"origin with path", baseURL + "/", sess, 403, "bad_origin"},
		{"no session", baseURL, "", 401, "unauthenticated"},
		{"unknown session", baseURL, "nope", 401, "unauthenticated"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ws, res, err := dialRaw(t, e.wsURL, tc.origin, tc.session)
			require.Error(t, err)
			if ws != nil {
				_ = ws.CloseNow()
			}
			require.NotNil(t, res)
			assert.Equal(t, tc.status, res.StatusCode)
			var body struct {
				Error struct{ Code string } `json:"error"`
			}
			require.NoError(t, json.NewDecoder(res.Body).Decode(&body))
			assert.Equal(t, tc.code, body.Error.Code)
		})
	}

	c := e.dial(sess) // the right origin and session are accepted
	c.send(map[string]string{"type": "ping"})
	c.next("pong")
}

func TestSubscribeReceivesLiveEventsInOrder(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	_, sess := e.user("member") // public project: any member may view

	c := e.dial(sess)
	c.subscribe(p, nil)
	start := c.expectSubscribed(p)
	assert.Equal(t, e.seq(p), start)

	for i := 0; i < 10; i++ {
		e.emitItem(p)
	}
	for s := start + 1; s <= start+10; s++ {
		m := c.expectEvent(p, s)
		assert.Equal(t, "item.updated", m.Event.Type)
		assert.Equal(t, "cm-1", m.Event.ClientMutationID)
		assert.Equal(t, int64(1), m.Event.Version)
		assert.NotNil(t, m.Event.EntityID)
		assert.JSONEq(t, `{"title":"x"}`, string(m.Event.Payload))
	}
	c.expectNothing()
}

func TestSubscribedFrameCarriesProtocol(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	c := e.dial(admin)
	c.subscribe(p, nil)
	m := c.next("subscribed")
	var f struct {
		Protocol *int `json:"protocol"`
	}
	require.NoError(t, json.Unmarshal([]byte(m.Raw), &f))
	require.NotNil(t, f.Protocol, m.Raw)
	assert.Equal(t, 4, *f.Protocol)
}

func TestSubscribeSinceReplaysBacklogThenLive(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	base := e.seq(p)
	for i := 0; i < 5; i++ {
		e.emitItem(p)
	}
	c := e.dial(admin)
	c.subscribe(p, ptr(base+2))
	for s := base + 3; s <= base+5; s++ {
		c.expectEvent(p, s)
	}
	assert.Equal(t, base+5, c.expectSubscribed(p))
	e.emitItem(p)
	c.expectEvent(p, base+6)
	c.expectNothing() // no duplicates

	// since == event_seq: nothing to replay.
	c2 := e.dial(admin)
	c2.subscribe(p, ptr(base+6))
	assert.Equal(t, base+6, c2.expectSubscribed(p))
	c2.expectNothing()
}

// Events committed while a subscribe is replaying its backlog must arrive
// exactly once, in order, after the backlog.
func TestSubscribeSinceConcurrentWritesNoGapNoDuplicate(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	base := e.seq(p)
	for i := 0; i < 50; i++ {
		e.emitItem(p)
	}
	stop := make(chan struct{})
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		for {
			select {
			case <-stop:
				return
			default:
				e.emitItem(p)
			}
		}
	}()
	c := e.dial(admin)
	c.subscribe(p, ptr(base))
	time.Sleep(200 * time.Millisecond) // let the writer race the subscribe
	close(stop)
	<-writerDone
	last := e.seq(p)
	subscribedSeen := false
	for s := base + 1; s <= last; s++ {
		m := c.nextAny()
		if m.Type == "subscribed" {
			require.False(t, subscribedSeen)
			subscribedSeen = true
			assert.Equal(t, s-1, m.Seq, "subscribed carries the last replayed seq")
			m = c.nextAny()
		}
		require.Equal(t, "event", m.Type, m.Raw)
		require.Equal(t, s, m.Event.Seq)
	}
	if !subscribedSeen {
		c.expectSubscribed(p)
	}
	c.expectNothing()
}

// Events published while a subscribe is between its snapshot and going live
// are buffered and delivered after subscribed, exactly once and in order.
func TestSubscribeBuffersEventsPublishedWhilePending(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	base := e.seq(p)
	e.emitItem(p)
	e.emitItem(p)

	live := e.dial(admin)
	live.subscribe(p, nil)
	live.expectSubscribed(p)

	pending, release := make(chan struct{}), make(chan struct{})
	var once atomic.Bool
	e.hub.SetAfterSnapshot(func() {
		if once.CompareAndSwap(false, true) {
			close(pending)
			<-release
		}
	})
	c := e.dial(admin)
	c.subscribe(p, ptr(base)) // snapshot at base+2, backlog base+1..base+2
	<-pending
	for i := 0; i < 3; i++ {
		e.emitItem(p)
	}
	for s := base + 3; s <= base+5; s++ {
		live.expectEvent(p, s) // published to the hub while c was pending
	}
	close(release)

	c.expectEvent(p, base+1)
	c.expectEvent(p, base+2)
	assert.Equal(t, base+2, c.expectSubscribed(p))
	for s := base + 3; s <= base+5; s++ {
		c.expectEvent(p, s)
	}
	e.emitItem(p)
	c.expectEvent(p, base+6)
	c.expectNothing()
}

func (c *client) nextAny() msg {
	c.t.Helper()
	select {
	case m := <-c.msgs:
		if background(m.Type) {
			return c.nextAny()
		}
		return m
	case <-time.After(wait):
		c.t.Fatal("timed out")
		return msg{}
	}
}

func TestSubscribeSinceTooOldOrAhead(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	base := e.seq(p)
	for i := 0; i < 4; i++ {
		e.emitItem(p)
	}
	// Prune everything up to base+2.
	_, err := e.pool.Exec(context.Background(),
		`UPDATE project_events SET created_at = now() - interval '40 days' WHERE project_id = $1 AND seq <= $2`, p, base+2)
	require.NoError(t, err)
	_, err = events.Prune(context.Background(), e.pool, time.Now().Add(-30*24*time.Hour))
	require.NoError(t, err)

	c := e.dial(admin)
	c.subscribe(p, ptr(base+1)) // base+2 is pruned
	m := c.next("resync_required")
	assert.Equal(t, p.String(), m.ProjectID)
	c.expectNothing()

	// The oldest resumable point: MinRetainedSeq-1 == base+2.
	c.subscribe(p, ptr(base+2))
	c.expectEvent(p, base+3)
	c.expectEvent(p, base+4)
	c.expectSubscribed(p)

	// since ahead of the server (DB restored from backup).
	c2 := e.dial(admin)
	c2.subscribe(p, ptr(base+5))
	assert.Equal(t, p.String(), c2.next("resync_required").ProjectID)

	// resync_required ends the subscription: no live events until resubscribe.
	e.emitItem(p)
	c.expectEvent(p, base+5)
	c2.expectNothing()
	c2.subscribe(p, nil)
	assert.Equal(t, base+5, c2.expectSubscribed(p))
}

func TestSubscribeSinceFarBehindResyncs(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	base := e.seq(p)
	_, err := e.pool.Exec(context.Background(), `
		WITH bump AS (UPDATE projects SET event_seq = event_seq + 1001 WHERE id = $1)
		INSERT INTO project_events (project_id, seq, type, payload)
		SELECT $1, $2::bigint + g, 'item.updated', '{}' FROM generate_series(1, 1001) g`, p, base)
	require.NoError(t, err)
	c := e.dial(admin)
	c.subscribe(p, ptr(base)) // 1001 behind: a snapshot reload is cheaper
	c.next("resync_required")
	c.subscribe(p, ptr(base+1)) // exactly 1000 behind: replayed
	for s := base + 2; s <= base+1001; s++ {
		c.expectEvent(p, s)
	}
	c.expectSubscribed(p)
}

func TestSubscribePrivateProjectForbidden(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, true)
	_, other := e.user("member")
	_, otherAdmin := e.user("admin") // admins get no bypass for private projects

	for _, sess := range []string{other, otherAdmin} {
		c := e.dial(sess)
		c.subscribe(p, ptr(int64(0)))
		m := c.expectError("forbidden")
		assert.Equal(t, p.String(), m.ProjectID)
		e.emitItem(p)
		c.expectNothing()
		c.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil})
		c.expectError("not_subscribed") // presence needs a subscription
	}
	// A missing project looks the same.
	c := e.dial(other)
	c.subscribe(uuid.Must(uuid.NewV7()), nil)
	c.expectError("forbidden")

	member := e.dial(admin) // the creator is a member
	member.subscribe(p, nil)
	member.expectSubscribed(p)
}

func TestPresenceBroadcastAndDropOnDisconnect(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	adminID, admin := e.user("admin")
	p := e.project(admin, false)
	bobID, bob := e.user("member")
	item := uuid.Must(uuid.NewV7())

	a := e.dial(admin)
	a.subscribe(p, nil)
	a.expectSubscribed(p)
	b := e.dial(bob)
	b.subscribe(p, nil)
	b.expectSubscribed(p)

	b.send(map[string]any{"type": "presence", "project_id": p, "item_id": item})
	want := func(c *client, users map[uuid.UUID]*uuid.UUID) {
		t.Helper()
		deadline := time.After(wait)
		for {
			select {
			case m := <-c.msgs:
				if m.Type != "presence" {
					t.Fatalf("unexpected %s", m.Raw)
				}
				got := map[uuid.UUID]*uuid.UUID{}
				for _, u := range m.Users {
					got[u.UserID] = u.ItemID
				}
				if fmt.Sprint(got) == fmt.Sprint(users) {
					assert.Equal(t, p.String(), m.ProjectID)
					return
				}
			case <-deadline:
				t.Fatalf("presence %v not received", users)
			}
		}
	}
	want(a, map[uuid.UUID]*uuid.UUID{bobID: &item})
	want(b, map[uuid.UUID]*uuid.UUID{bobID: &item})

	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil})
	want(b, map[uuid.UUID]*uuid.UUID{bobID: &item, adminID: nil})

	// A late subscriber gets the current presence after subscribed.
	late := e.dial(admin)
	late.subscribe(p, nil)
	late.expectSubscribed(p)
	want(late, map[uuid.UUID]*uuid.UUID{bobID: &item, adminID: nil})

	// Invalid item_id, and presence for a project not subscribed.
	b.send(map[string]any{"type": "presence", "project_id": p, "item_id": "not-a-uuid"})
	b.expectError("bad_request")
	b.send(map[string]any{"type": "presence", "project_id": uuid.Must(uuid.NewV7()), "item_id": nil})
	b.expectError("not_subscribed")

	require.NoError(t, b.ws.Close(websocket.StatusNormalClosure, ""))
	want(a, map[uuid.UUID]*uuid.UUID{adminID: nil})
}

func TestDisconnectUserSendsSessionRevoked(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	uid, sess := e.user("member")
	_, other := e.user("member")
	c1, c2 := e.dial(sess), e.dial(sess)
	o := e.dial(other)
	for _, c := range []*client{c1, c2, o} { // make sure all three are registered
		c.send(map[string]string{"type": "ping"})
		c.next("pong")
	}
	e.hub.DisconnectUser(uid)
	for _, c := range []*client{c1, c2} {
		c.next("session_revoked")
		assert.Equal(t, websocket.StatusPolicyViolation, c.expectClose())
	}
	o.send(map[string]string{"type": "ping"})
	o.next("pong")
}

func TestLogoutDisconnectsOnlyThatSession(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	uid, s1 := e.user("member")
	s2, err := auth.NewSessions(e.pool).Create(context.Background(), uid)
	require.NoError(t, err)
	c1, c2 := e.dial(s1), e.dial(s2)
	for _, c := range []*client{c1, c2} {
		c.send(map[string]string{"type": "ping"})
		c.next("pong")
	}
	require.Equal(t, http.StatusNoContent, e.api("POST", "/api/auth/logout", "", s1))
	c1.next("session_revoked")
	assert.Equal(t, websocket.StatusPolicyViolation, c1.expectClose())
	c2.send(map[string]string{"type": "ping"})
	c2.next("pong")
}

func TestSessionRevalidatedPeriodically(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.hub.SetTimings(time.Hour, time.Hour, 100*time.Millisecond)
	_, sess := e.user("member")
	c := e.dial(sess)
	c.send(map[string]string{"type": "ping"})
	c.next("pong")
	// Logout in another api container: only the DB row goes away.
	_, err := auth.NewSessions(e.pool).Revoke(context.Background(), sess)
	require.NoError(t, err)
	c.next("session_revoked")
	assert.Equal(t, websocket.StatusPolicyViolation, c.expectClose())
}

func TestLosingProjectAccessDropsSubscription(t *testing.T) {
	t.Parallel()
	t.Run("member removed", func(t *testing.T) {
		t.Parallel()
		e := newEnv(t)
		_, admin := e.user("admin")
		p := e.project(admin, true)
		bobID, bob := e.user("member")
		e.addMember(admin, p, bobID)

		a, b := e.dial(admin), e.dial(bob)
		for _, c := range []*client{a, b} {
			c.subscribe(p, nil)
			c.expectSubscribed(p)
		}
		b.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil})

		require.Equal(t, http.StatusNoContent, e.api("DELETE", "/api/projects/"+p.String()+"/members/"+bobID.String(), "", admin))
		m := b.expectError("forbidden")
		assert.Equal(t, p.String(), m.ProjectID)
		removal := e.seq(p)
		a.expectEvent(p, removal) // the remaining member sees members_changed

		next := e.emitItem(p)
		a.expectEvent(p, next)
		b.expectNothing() // the removed member never sees the next event

		// Bob is no longer subscribed, so he cannot publish presence there.
		b.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil})
		b.expectError("not_subscribed")
	})
	t.Run("project made private", func(t *testing.T) {
		t.Parallel()
		e := newEnv(t)
		_, admin := e.user("admin")
		p := e.project(admin, false)
		_, bob := e.user("member")
		a, b := e.dial(admin), e.dial(bob)
		for _, c := range []*client{a, b} {
			c.subscribe(p, nil)
			c.expectSubscribed(p)
		}
		require.Equal(t, http.StatusOK, e.api("PATCH", "/api/projects/"+p.String(), `{"is_private":true}`, admin))
		b.expectError("forbidden")
		// The admin (auto-added member) keeps receiving: members_changed, project.updated.
		last := e.seq(p)
		for {
			m := a.next("event")
			if m.Event.Seq == last {
				assert.Equal(t, "project.updated", m.Event.Type)
				break
			}
		}
		e.emitItem(p)
		a.expectEvent(p, last+1)
		b.expectNothing()
	})
}

func TestAccessRecheckFailureFailsClosed(t *testing.T) {
	t.Parallel()
	for name, f := range map[string]func(ctx context.Context, p uuid.UUID, ids []uuid.UUID) ([]uuid.UUID, error){
		"error": func(context.Context, uuid.UUID, []uuid.UUID) ([]uuid.UUID, error) {
			return nil, errors.New("db down")
		},
		"timeout": func(ctx context.Context, _ uuid.UUID, _ []uuid.UUID) ([]uuid.UUID, error) {
			<-ctx.Done() // the hub's 2s deadline
			return nil, ctx.Err()
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t)
			_, admin := e.user("admin")
			p := e.project(admin, false)
			c := e.dial(admin)
			c.subscribe(p, nil)
			c.expectSubscribed(p)
			e.hub.SetViewersFunc(f)
			require.Equal(t, http.StatusOK, e.api("PATCH", "/api/projects/"+p.String(), `{"name":"Baru"}`, admin))
			assert.Equal(t, p.String(), c.next("resync_required").ProjectID)
			e.emitItem(p)
			c.expectNothing() // unsubscribed until the client resubscribes
		})
	}
}

// The hub tracks the last delivered seq per subscription: duplicates are
// dropped, and a gap (e.g. pruned before dispatch) forces a resync.
func TestLiveGapAndDuplicateDetection(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	c := e.dial(admin)
	c.subscribe(p, nil)
	s := c.expectSubscribed(p)

	ev := func(seq int64) events.Event {
		return events.Event{ProjectID: p, Seq: seq, Type: events.ItemUpdated, Payload: json.RawMessage(`{}`)}
	}
	e.hub.PublishProject(p, ev(s+1))
	c.expectEvent(p, s+1)
	e.hub.PublishProject(p, ev(s+1)) // duplicate
	e.hub.PublishProject(p, ev(s))   // stale
	e.hub.PublishProject(p, ev(s+2))
	c.expectEvent(p, s+2)

	e.hub.PublishProject(p, ev(s+4)) // s+3 never arrived
	assert.Equal(t, p.String(), c.next("resync_required").ProjectID)
	e.hub.PublishProject(p, ev(s+5))
	c.expectNothing()
}

func TestProtocolLimits(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.hub.SetLimits(10, 1000, 1000, 1000) // this test sends more than the default burst
	_, admin := e.user("admin")
	c := e.dial(admin)

	c.send(map[string]string{"type": "dance"})
	c.expectError("bad_request")
	require.NoError(t, c.ws.Write(context.Background(), websocket.MessageText, []byte("{not json")))
	c.expectError("bad_request")
	c.send(map[string]any{"type": "subscribe", "project_id": "x"})
	c.expectError("bad_request")
	c.send(map[string]any{"type": "subscribe", "project_id": uuid.New(), "since": -1})
	c.expectError("bad_request")

	var ps []uuid.UUID
	for i := 0; i < 21; i++ {
		ps = append(ps, e.project(admin, false))
	}
	for _, p := range ps[:20] {
		c.subscribe(p, nil)
		c.expectSubscribed(p)
	}
	c.subscribe(ps[0], nil) // re-subscribing an existing one is fine
	c.expectSubscribed(ps[0])
	c.subscribe(ps[20], nil)
	assert.Equal(t, ps[20].String(), c.expectError("too_many_subscriptions").ProjectID)
	c.send(map[string]any{"type": "unsubscribe", "project_id": ps[1]})
	c.subscribe(ps[20], nil)
	c.expectSubscribed(ps[20])
	e.emitItem(ps[1])
	c.expectNothing() // unsubscribed

	// Inbound messages are capped at 8 KiB.
	big := e.dial(admin)
	big.send(map[string]string{"type": "ping", "pad": strings.Repeat("x", 8*1024)})
	assert.Equal(t, websocket.StatusMessageTooBig, big.expectClose())
}

func TestSlowConsumerClosedWith1013(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	ws, _, err := dialRaw(t, e.wsURL, baseURL, admin)
	require.NoError(t, err)
	c := e.startClient(ws, false)
	c.send(map[string]any{"type": "subscribe", "project_id": p, "since": nil})
	// Do not read: fill the socket buffers and then the 1024-message queue.
	payload := json.RawMessage(`{"pad":"` + strings.Repeat("x", 16*1024) + `"}`)
	require.Eventually(t, func() bool { return e.hub.SubscriberCount(p) == 1 }, wait, 10*time.Millisecond)
	s := e.seq(p)
	for i := int64(1); i <= 4000; i++ {
		e.hub.PublishProject(p, events.Event{ProjectID: p, Seq: s + i, Type: events.ItemUpdated, Payload: payload})
	}
	go c.readLoop()
	for {
		select {
		case <-c.msgs:
			continue
		case <-c.closed:
		case <-time.After(15 * time.Second):
			t.Fatal("slow consumer not closed")
		}
		break
	}
	assert.Equal(t, websocket.StatusCode(1013), websocket.CloseStatus(c.readErr), "%v", c.readErr)
}

func TestIdleConnectionClosed(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.hub.SetTimings(50*time.Millisecond, 300*time.Millisecond, time.Hour)
	_, admin := e.user("admin")

	alive := e.dial(admin) // reads, so it answers pings
	ws, _, err := dialRaw(t, e.wsURL, baseURL, admin)
	require.NoError(t, err)
	silent := e.startClient(ws, false) // never reads: no pongs
	time.Sleep(time.Second)            // well past the idle timeout
	go silent.readLoop()
	silent.expectClose()
	alive.send(map[string]string{"type": "ping"})
	alive.next("pong")
}

func TestUserMessagesAndProjectsChanged(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	uid, sess := e.user("member")
	_, admin := e.user("admin")
	c1, c2 := e.dial(sess), e.dial(sess)
	a := e.dial(admin)
	for _, c := range []*client{c1, c2, a} {
		c.send(map[string]string{"type": "ping"})
		c.next("pong")
	}
	e.hub.PublishUser(uid, map[string]any{"type": "notification", "notification": map[string]string{"id": "n1"}})
	for _, c := range []*client{c1, c2} {
		m := c.next("notification")
		assert.JSONEq(t, `{"type":"notification","notification":{"id":"n1"}}`, m.Raw)
	}
	a.expectNothing()

	e.project(admin, false) // creating a project broadcasts projects_changed
	for _, c := range []*client{c1, c2, a} {
		assert.JSONEq(t, `{"type":"projects_changed"}`, c.next("projects_changed").Raw)
	}
}

func TestShutdownClosesWith1001(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	c := e.dial(admin)
	c.send(map[string]string{"type": "ping"})
	c.next("pong")
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	e.hub.Shutdown(ctx)
	assert.Equal(t, websocket.StatusGoingAway, c.expectClose())
	_, res, err := dialRaw(t, e.wsURL, baseURL, admin)
	require.Error(t, err)
	require.NotNil(t, res)
	assert.Equal(t, http.StatusServiceUnavailable, res.StatusCode)
}

func TestConnectionCapPerUser(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, sess := e.user("member")
	var cs []*client
	for i := 0; i < 10; i++ {
		cs = append(cs, e.dial(sess))
	}
	ws, res, err := dialRaw(t, e.wsURL, baseURL, sess)
	require.Error(t, err, "11th connection must be refused")
	if ws != nil {
		_ = ws.CloseNow()
	}
	require.NotNil(t, res)
	assert.Equal(t, http.StatusTooManyRequests, res.StatusCode)
	var body struct {
		Error struct{ Code string } `json:"error"`
	}
	require.NoError(t, json.NewDecoder(res.Body).Decode(&body))
	assert.Equal(t, "too_many_connections", body.Error.Code)

	_, other := e.user("member") // the cap is per user
	e.dial(other)

	// Closing one frees a slot.
	require.NoError(t, cs[0].ws.Close(websocket.StatusNormalClosure, ""))
	require.Eventually(t, func() bool {
		ws, _, err := dialRaw(t, e.wsURL, baseURL, sess)
		if err != nil {
			return false
		}
		_ = ws.CloseNow()
		return true
	}, wait, 20*time.Millisecond)
}

func TestConnectionCapGlobal(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.hub.SetLimits(10, 2, 5, 20)
	_, a := e.user("member")
	_, b := e.user("member")
	e.dial(a)
	e.dial(b)
	_, res, err := dialRaw(t, e.wsURL, baseURL, a)
	require.Error(t, err)
	require.NotNil(t, res)
	assert.Equal(t, http.StatusTooManyRequests, res.StatusCode)
}

func TestInboundFloodClosedWith1008(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, sess := e.user("member")
	c := e.dial(sess)
	ping := []byte(`{"type":"ping"}`)
	for i := 0; i < 60; i++ {
		if c.ws.Write(context.Background(), websocket.MessageText, ping) != nil {
			break // already closed
		}
	}
	for { // drain whatever was answered before the close
		if _, ok := c.recv(time.After(wait)); !ok {
			break
		}
	}
	assert.Equal(t, websocket.StatusPolicyViolation, c.expectClose())
}

// A pending buffer larger than the send queue is flushed paced, not burst
// into the queue (which would close the socket with 1013).
func TestPendingFlushLargerThanSendQueue(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	base := e.seq(p)

	pending, release := make(chan struct{}), make(chan struct{})
	var once atomic.Bool
	e.hub.SetAfterSnapshot(func() {
		if once.CompareAndSwap(false, true) {
			close(pending)
			<-release
		}
	})
	c := e.dial(admin)
	c.subscribe(p, nil)
	<-pending
	const n = 1000 // four times the send queue
	for i := int64(1); i <= n; i++ {
		e.hub.PublishProject(p, events.Event{ProjectID: p, Seq: base + i, Type: events.ItemUpdated, Payload: json.RawMessage(`{}`)})
	}
	close(release)
	assert.Equal(t, base, c.expectSubscribed(p))
	for i := int64(1); i <= n; i++ {
		c.expectEvent(p, base+i)
	}
	c.expectNothing()
}

// A subscribe that takes longer than the idle timeout must not get a healthy
// client closed: pongs are still read while the subscribe runs.
func TestSlowSubscribeKeepsConnectionAlive(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.hub.SetTimings(50*time.Millisecond, 300*time.Millisecond, time.Hour)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	e.hub.SetAfterSnapshot(func() { time.Sleep(time.Second) })
	c := e.dial(admin)
	c.subscribe(p, nil)
	c.expectSubscribed(p)
	c.send(map[string]string{"type": "ping"})
	c.next("pong")
}

// presenceUntil reads c's presence frames until one satisfies ok, failing if
// any frame lists forbidden first.
func presenceUntil(t *testing.T, c *client, forbidden uuid.UUID, ok func(map[uuid.UUID]bool) bool) {
	t.Helper()
	deadline := time.After(wait)
	for {
		m, got := c.recv(deadline)
		require.True(t, got, "presence condition not met")
		if m.Type != "presence" {
			continue
		}
		users := map[uuid.UUID]bool{}
		for _, u := range m.Users {
			users[u.UserID] = true
		}
		require.False(t, users[forbidden], "non-member leaked into presence: %s", m.Raw)
		if ok(users) {
			return
		}
	}
}

// Presence sent right after subscribe must not reach members before the
// subscribe passed its access check: a non-member never appears.
func TestPresenceHiddenUntilSubscribeAccessCheckPasses(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	adminID, admin := e.user("admin")
	p := e.project(admin, true)
	attackerID, attacker := e.user("member")
	bobID, bob := e.user("member")
	e.addMember(admin, p, bobID)

	member := e.dial(admin)
	member.subscribe(p, nil)
	member.expectSubscribed(p)

	pending, release := make(chan struct{}), make(chan struct{})
	var once atomic.Bool
	e.hub.SetAfterSnapshot(func() {
		if once.CompareAndSwap(false, true) {
			close(pending)
			<-release
		}
	})
	x := e.dial(attacker)
	x.subscribe(p, nil)
	x.send(map[string]any{"type": "presence", "project_id": p, "item_id": uuid.New()})
	x.send(map[string]string{"type": "ping"})
	x.next("pong") // the presence was processed (in read order), while pending
	<-pending

	// A member's change makes the hub broadcast; the attacker must not be in it.
	member.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil})
	presenceUntil(t, member, attackerID, func(u map[uuid.UUID]bool) bool { return u[adminID] })

	close(release)
	x.expectError("forbidden")

	// A real member sending subscribe then presence back-to-back appears once live.
	b := e.dial(bob)
	b.subscribe(p, nil)
	b.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil})
	b.expectSubscribed(p)
	presenceUntil(t, member, attackerID, func(u map[uuid.UUID]bool) bool { return u[bobID] && u[adminID] })
	presenceUntil(t, b, attackerID, func(u map[uuid.UUID]bool) bool { return u[bobID] && u[adminID] })
}

// page inserts a live page.
func (e *env) page(project uuid.UUID) uuid.UUID {
	e.t.Helper()
	id := uuid.Must(uuid.NewV7())
	_, err := e.pool.Exec(context.Background(), `INSERT INTO pages (id, project_id, title, sort_key) VALUES ($1, $2, 'P', 'a')`, id, project)
	require.NoError(e.t, err)
	return id
}

// presenceOf reads c's presence frames until user's entry satisfies ok, and
// returns that frame. No frame on the way may contain one of never.
func presenceOf(t *testing.T, c *client, user uuid.UUID, ok func(item, page *uuid.UUID) bool, never ...uuid.UUID) msg {
	t.Helper()
	return presenceWithin(t, wait, c, user, ok, never...)
}

func presenceWithin(t *testing.T, limit time.Duration, c *client, user uuid.UUID, ok func(item, page *uuid.UUID) bool, never ...uuid.UUID) msg {
	t.Helper()
	deadline := time.After(limit)
	for {
		m, got := c.recv(deadline)
		require.True(t, got, "presence condition not met")
		for _, id := range never {
			require.NotContains(t, m.Raw, id.String())
		}
		if m.Type != "presence" {
			continue
		}
		for _, u := range m.Users {
			if u.UserID == user && ok(u.ItemID, u.PageID) {
				return m
			}
		}
	}
}

func is(want uuid.UUID) func(*uuid.UUID) bool {
	return func(got *uuid.UUID) bool { return got != nil && *got == want }
}

func TestPresencePageIDBroadcast(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	aID, admin := e.user("admin")
	p := e.project(admin, false)
	_, bob := e.user("member")
	page := e.page(p)
	a, b := e.dial(admin), e.dial(bob)
	a.subscribe(p, nil)
	a.expectSubscribed(p)
	b.subscribe(p, nil)
	b.expectSubscribed(p)

	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil, "page_id": page})
	m := presenceOf(t, b, aID, func(item, pg *uuid.UUID) bool { return item == nil && is(page)(pg) })
	assert.JSONEq(t, `{"type":"presence","project_id":"`+p.String()+`","users":[{"user_id":"`+aID.String()+`","item_id":null,"page_id":"`+page.String()+`"}]}`, m.Raw)

	late := e.dial(bob)
	late.subscribe(p, nil)
	late.expectSubscribed(p)
	presenceOf(t, late, aID, func(item, pg *uuid.UUID) bool { return is(page)(pg) })

	// Leaving the page; page_id null and no page_id are the same.
	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil, "page_id": nil})
	presenceOf(t, b, aID, func(item, pg *uuid.UUID) bool { return pg == nil })
}

// Only a live page of the project is accepted; everything else is refused
// alike, and what was recorded before stays.
func TestPresencePageIDValidated(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	aID, admin := e.user("admin")
	p, other := e.project(admin, false), e.project(admin, false)
	_, bob := e.user("member")
	page, foreign, deleted, unknown := e.page(p), e.page(other), e.page(p), uuid.Must(uuid.NewV7())
	_, err := e.pool.Exec(context.Background(), `UPDATE pages SET deleted_at = now() WHERE id = $1`, deleted)
	require.NoError(t, err)
	a, b := e.dial(admin), e.dial(bob)
	a.subscribe(p, nil)
	a.expectSubscribed(p)
	b.subscribe(p, nil)
	b.expectSubscribed(p)
	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil, "page_id": page})
	presenceOf(t, b, aID, func(_, pg *uuid.UUID) bool { return is(page)(pg) })

	item := uuid.Must(uuid.NewV7())
	for _, bad := range []any{foreign, deleted, unknown, "x", ""} {
		a.send(map[string]any{"type": "presence", "project_id": p, "item_id": item, "page_id": bad})
		m := a.expectError("bad_request")
		assert.Equal(t, p.String(), m.ProjectID)
	}
	late := e.dial(bob)
	late.subscribe(p, nil)
	late.expectSubscribed(p)
	never := []uuid.UUID{foreign, deleted, unknown, item}
	presenceOf(t, late, aID, func(i, pg *uuid.UUID) bool { return i == nil && is(page)(pg) }, never...)
	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil})
	presenceOf(t, b, aID, func(_, pg *uuid.UUID) bool { return pg == nil }, never...)
}

// When the page check itself fails or takes too long, the entry is recorded
// without a page, so nobody keeps showing what the user had open before. The
// page already recorded for the connection is not checked again.
func TestPresencePageCheckFails(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	aID, admin := e.user("admin")
	p := e.project(admin, false)
	page, next := e.page(p), e.page(p)
	a := e.dial(admin)
	a.subscribe(p, nil)
	a.expectSubscribed(p)
	item := func() uuid.UUID { return uuid.Must(uuid.NewV7()) }
	first, second, third, fourth := item(), item(), item(), item()
	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": first, "page_id": page})
	presenceOf(t, a, aID, func(i, pg *uuid.UUID) bool { return is(first)(i) && is(page)(pg) })

	ctx := context.Background()
	_, err := e.pool.Exec(ctx, `ALTER TABLE pages RENAME TO pages_away`)
	require.NoError(t, err)
	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": second, "page_id": page})
	presenceOf(t, a, aID, func(i, pg *uuid.UUID) bool { return is(second)(i) && is(page)(pg) })
	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": third, "page_id": next})
	presenceOf(t, a, aID, func(i, pg *uuid.UUID) bool { return is(third)(i) && pg == nil }, next)

	_, err = e.pool.Exec(ctx, `ALTER TABLE pages_away RENAME TO pages`)
	require.NoError(t, err)
	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": third, "page_id": next})
	presenceOf(t, a, aID, func(_, pg *uuid.UUID) bool { return is(next)(pg) })
	tx, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	t.Cleanup(func() { _ = tx.Rollback(ctx) })
	_, err = tx.Exec(ctx, `LOCK TABLE pages IN ACCESS EXCLUSIVE MODE`)
	require.NoError(t, err)
	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": fourth, "page_id": page})
	// The lookup alone takes its full 2 s.
	presenceWithin(t, 30*time.Second, a, aID, func(i, pg *uuid.UUID) bool { return is(fourth)(i) && pg == nil }, page)
}

// A Fase 2 tab sends no page_id and keeps working; its entry has page_id
// null.
func TestPresenceWithoutPageID(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	aID, admin := e.user("admin")
	p := e.project(admin, false)
	a := e.dial(admin)
	a.subscribe(p, nil)
	a.expectSubscribed(p)
	item := uuid.Must(uuid.NewV7())
	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": item})
	m := presenceOf(t, a, aID, func(i, _ *uuid.UUID) bool { return is(item)(i) })
	assert.JSONEq(t, `{"type":"presence","project_id":"`+p.String()+`","users":[{"user_id":"`+aID.String()+`","item_id":"`+item.String()+`","page_id":null}]}`, m.Raw)
}

// Presence is no way to ask whether a page exists in a project one cannot
// see: neither without a subscription nor while the subscribe is pending.
func TestPresencePageIDIsNoOracle(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, true)
	page := e.page(p)
	_, attacker := e.user("member")
	pending, release := make(chan struct{}), make(chan struct{})
	e.hub.SetAfterSnapshot(func() { close(pending); <-release })
	x := e.dial(attacker)
	for _, id := range []uuid.UUID{page, uuid.Must(uuid.NewV7())} {
		x.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil, "page_id": id})
		x.expectError("not_subscribed")
	}
	x.subscribe(p, nil)
	<-pending
	for _, id := range []uuid.UUID{page, uuid.Must(uuid.NewV7())} {
		x.send(map[string]any{"type": "presence", "project_id": p, "item_id": nil, "page_id": id})
		x.expectError("bad_request")
	}
	close(release)
	x.expectError("forbidden")
}

// Deleting a page that somebody has open takes it out of the presence.
func TestPresenceForgetsDeletedPage(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	adminID, admin := e.user("admin")
	p := e.project(admin, false)
	page := e.page(p)
	a := e.dial(admin)
	a.subscribe(p, nil)
	a.expectSubscribed(p)
	item := uuid.Must(uuid.NewV7())
	a.send(map[string]any{"type": "presence", "project_id": p, "item_id": item, "page_id": page})
	presenceOf(t, a, adminID, func(_, pg *uuid.UUID) bool { return is(page)(pg) })
	require.Equal(t, 204, e.api("DELETE", "/api/pages/"+page.String(), "", admin))
	presenceOf(t, a, adminID, func(i, pg *uuid.UUID) bool { return pg == nil && is(item)(i) })
	late := e.dial(admin)
	late.subscribe(p, nil)
	late.expectSubscribed(p)
	presenceOf(t, late, adminID, func(i, pg *uuid.UUID) bool { return pg == nil && is(item)(i) }, page)
}

// A panic in the subscribe worker closes only that connection (1011).
func TestSubscribePanicClosesOnlyThatConnection(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	var once atomic.Bool
	e.hub.SetAfterSnapshot(func() {
		if once.CompareAndSwap(false, true) {
			panic("boom")
		}
	})
	c := e.dial(admin)
	c.subscribe(p, nil)
	assert.Equal(t, websocket.StatusInternalError, c.expectClose())

	other := e.dial(admin) // the process and the hub keep working
	other.subscribe(p, nil)
	other.expectSubscribed(p)
	e.emitItem(p)
	other.expectEvent(p, e.seq(p))
}

// After a DB restore, `api admin after-restore` bumps every project's
// event_seq by events.RestoreSeqJump. Every `since` a client held before the
// restore (ahead of the backup, at it, or behind it) must then get
// resync_required — even once new events have pushed the seq past the old
// values, where an un-bumped seq would silently resume a stale board.
func TestAfterRestoreForcesResyncForEveryOldSince(t *testing.T) {
	t.Parallel()
	require.Greater(t, events.RestoreSeqJump, int64(realtime.MaxReplay),
		"the jump must exceed maxReplay, or a client at the backup seq would be replayed instead of resynced")
	e := newEnv(t)
	_, admin := e.user("admin")
	p := e.project(admin, false)
	base := e.seq(p)
	for i := 0; i < 6; i++ {
		e.emitItem(p)
	}
	// Restore a backup taken at base+3: later events and seqs are gone.
	_, err := e.pool.Exec(context.Background(), `DELETE FROM project_events WHERE project_id = $1 AND seq > $2`, p, base+3)
	require.NoError(t, err)
	_, err = e.pool.Exec(context.Background(), `UPDATE projects SET event_seq = $2 WHERE id = $1`, p, base+3)
	require.NoError(t, err)

	n, err := events.BumpSeqAfterRestore(context.Background(), e.pool)
	require.NoError(t, err)
	require.GreaterOrEqual(t, n, int64(1))
	require.Equal(t, base+3+events.RestoreSeqJump, e.seq(p))
	// New work after the restore moves the seq on (without the bump it would
	// now equal the pre-restore client's since again).
	for i := 0; i < 3; i++ {
		e.emitItem(p)
	}

	for _, since := range []int64{base + 6, base + 3, base + 2, base} {
		c := e.dial(admin)
		c.subscribe(p, ptr(since))
		assert.Equal(t, p.String(), c.next("resync_required").ProjectID, "since=%d", since)
	}

	// A client that reloaded the snapshot resumes normally from the new seq.
	c := e.dial(admin)
	c.subscribe(p, nil)
	s := c.expectSubscribed(p)
	assert.Equal(t, base+3+events.RestoreSeqJump+3, s)
	c2 := e.dial(admin)
	c2.subscribe(p, ptr(s-2))
	c2.expectEvent(p, s-1)
	c2.expectEvent(p, s)
	c2.expectSubscribed(p)
}

// A logout that lands between the handshake's session lookup and its
// register (Fase 1.1 AppSec m3): DisconnectSession runs before the
// connection is in the hub, so only the re-check after register can refuse
// it. Without it the socket outlived the logout until the periodic session
// re-check (5 min).
func TestLogoutDuringHandshakeRefusesTheSocket(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, sess := e.user("member")
	var once atomic.Bool
	e.hub.SetBeforeRegister(func() {
		// This runs on the handler's goroutine, not the test's: no require
		// (e.api requires), only assert.
		if !once.CompareAndSwap(false, true) {
			return
		}
		req, err := http.NewRequest("POST", e.srv.URL+"/api/auth/logout", nil)
		if !assert.NoError(t, err) {
			return
		}
		req.Header.Set("Origin", baseURL)
		req.AddCookie(&http.Cookie{Name: auth.CookieName, Value: sess})
		res, err := http.DefaultClient.Do(req)
		if assert.NoError(t, err) {
			res.Body.Close()
			assert.Equal(t, http.StatusNoContent, res.StatusCode)
		}
	})
	ws, res, err := dialRaw(t, e.wsURL, baseURL, sess)
	if err == nil {
		c := e.startClient(ws, true)
		c.send(map[string]string{"type": "ping"})
		m, ok := c.recv(time.After(wait))
		t.Fatalf("socket accepted after logout (next message %q, open %v)", m.Raw, ok)
	}
	require.NotNil(t, res, err)
	assert.Equal(t, http.StatusUnauthorized, res.StatusCode)
	assert.True(t, once.Load())
}
