package realtime

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"pmapp/internal/auth"
)

const (
	// sendQueueSize bounds each connection's outbound queue. A consumer that
	// falls this far behind is closed with 1013 instead of growing memory.
	// Sized in frames, not items (final review M4): a per-item bulk
	// operation of items.BulkThreshold items sends about 2 frames per item
	// (the item event and activity.created) plus a few, so 1024 holds
	// several such bursts in one project at once (TestSendQueueFitsBulkBursts)
	// with room for a subscribe replay below backlogHighWater. The queue is a
	// slice that only grows while a consumer lags, and the frames in it are
	// shared with every other subscriber, so the bound costs nothing up front.
	sendQueueSize = 1024
	// backlogHighWater is the queue depth a subscribe replay waits below, so
	// replaying a long backlog never pushes live traffic into an overflow.
	backlogHighWater = sendQueueSize / 2
	// maxMessageSize caps inbound frames; bigger ones close the socket (1009).
	maxMessageSize = 8 << 10
	writeTimeout   = 10 * time.Second
)

// timings are the keepalive and session re-validation periods.
type timings struct {
	ping         time.Duration // server ping period
	idle         time.Duration // close after this long without any inbound frame or pong
	sessionCheck time.Duration // re-validate the session cookie this often
}

var defaultTimings = timings{ping: 25 * time.Second, idle: 60 * time.Second, sessionCheck: 5 * time.Minute}

// limits cap what one user, and the whole process, may open and send.
type limits struct {
	connsPerUser int     // open sockets per user
	conns        int     // open sockets in this process
	msgRate      float64 // inbound messages per second, sustained
	msgBurst     int     // inbound messages allowed in a burst
}

var defaultLimits = limits{connsPerUser: 10, conns: 1000, msgRate: 5, msgBurst: 20}

// connConfig is what a new connection copies from the hub.
type connConfig struct {
	t timings
	l limits
}

// tokenBucket is a per-connection inbound rate limiter; it is used only by
// the connection's read goroutine.
type tokenBucket struct {
	rate, burst, tokens float64
	last                time.Time
}

func newTokenBucket(rate float64, burst int) *tokenBucket {
	return &tokenBucket{rate: rate, burst: float64(burst), tokens: float64(burst), last: time.Now()}
}

// allow takes one token, refilling at rate since the last call.
func (b *tokenBucket) allow(now time.Time) bool {
	b.tokens = min(b.burst, b.tokens+now.Sub(b.last).Seconds()*b.rate)
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// errClosed is returned by waitRoom once the connection is shutting down.
var errClosed = errors.New("realtime: connection closed")

// conn is one WebSocket. Outbound messages go through a bounded queue drained
// by a single writer goroutine, so nothing that enqueues (the dispatcher
// above all) ever blocks on a slow client.
type conn struct {
	ws        *websocket.Conn
	userID    uuid.UUID
	session   string    // raw session token, for re-validation
	sessionID uuid.UUID // the session row, for DisconnectSession
	t         timings
	l         limits

	lastSeen atomic.Int64 // unix nanos of the last inbound frame or pong

	// subs is the set of projects this conn has a subscription for (pending
	// or live). Guarded by Hub.mu, not c.mu.
	subs map[uuid.UUID]struct{}

	mu     sync.Mutex
	queue  [][]byte
	closed bool // no more enqueues; the writer closes the socket
	flush  bool // write what is queued before closing
	code   websocket.StatusCode
	reason string

	wake  chan struct{} // cap 1: the writer has work
	space chan struct{} // cap 1: the writer drained the queue
	done  chan struct{} // closed by shutdown
}

func newConn(userID uuid.UUID, session string, cfg connConfig) *conn {
	c := &conn{
		userID: userID, session: session, t: cfg.t, l: cfg.l,
		subs:  make(map[uuid.UUID]struct{}),
		wake:  make(chan struct{}, 1),
		space: make(chan struct{}, 1),
		done:  make(chan struct{}),
	}
	c.touch()
	return c
}

func (c *conn) touch() { c.lastSeen.Store(time.Now().UnixNano()) }

func signal(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}

// send enqueues b without blocking. When the queue is full the connection is
// closed with 1013 (try again later); the client reconnects and resumes with
// since. It reports whether b was queued.
func (c *conn) send(b []byte) bool {
	if b == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return false
	}
	if len(c.queue) >= sendQueueSize {
		c.shutdownLocked(websocket.StatusTryAgainLater, "send queue overflow", false)
		return false
	}
	c.queue = append(c.queue, b)
	signal(c.wake)
	return true
}

// waitRoom blocks until the queue is below backlogHighWater.
func (c *conn) waitRoom(ctx context.Context) error {
	for {
		c.mu.Lock()
		closed, n := c.closed, len(c.queue)
		c.mu.Unlock()
		if closed {
			return errClosed
		}
		if n < backlogHighWater {
			return nil
		}
		select {
		case <-c.space:
		case <-c.done:
			return errClosed
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// shutdown stops further sends and makes the writer close the socket with
// code. With flush, already queued messages are written first. Only the first
// call has an effect.
func (c *conn) shutdown(code websocket.StatusCode, reason string, flush bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.shutdownLocked(code, reason, flush)
}

func (c *conn) shutdownLocked(code websocket.StatusCode, reason string, flush bool) {
	if c.closed {
		return
	}
	c.closed, c.flush, c.code, c.reason = true, flush, code, reason
	if !flush {
		c.queue = nil
	}
	close(c.done)
}

// take removes and returns everything queued, and whether the writer must
// close the socket after writing it.
func (c *conn) take() (msgs [][]byte, closing bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	msgs, c.queue = c.queue, nil
	return msgs, c.closed
}

// writeLoop is the only writer of data frames and of the close frame.
func (c *conn) writeLoop(ctx context.Context) {
	for {
		msgs, closing := c.take()
		for _, m := range msgs {
			wctx, cancel := context.WithTimeout(ctx, writeTimeout)
			err := c.ws.Write(wctx, websocket.MessageText, m)
			cancel()
			if err != nil {
				c.shutdown(websocket.StatusAbnormalClosure, "", false)
				_ = c.ws.CloseNow()
				return
			}
		}
		if len(msgs) > 0 {
			signal(c.space)
		}
		if closing {
			c.mu.Lock()
			code, reason := c.code, c.reason
			c.mu.Unlock()
			_ = c.ws.Close(code, reason)
			return
		}
		if len(msgs) > 0 {
			continue
		}
		select {
		case <-c.wake:
		case <-c.done:
		case <-ctx.Done():
			return
		}
	}
}

// keepalive pings every t.ping, closes the socket after t.idle without any
// inbound traffic, and re-validates the session every t.sessionCheck, so a
// logout, expiry or deactivation seen only in the DB (for example made by
// another api container) still ends the connection.
func (c *conn) keepalive(ctx context.Context, sessions *auth.Sessions) {
	ping := time.NewTicker(c.t.ping)
	defer ping.Stop()
	check := time.NewTicker(c.t.sessionCheck)
	defer check.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-c.done:
			return
		case <-ping.C:
			if time.Since(time.Unix(0, c.lastSeen.Load())) > c.t.idle {
				c.shutdown(websocket.StatusGoingAway, "idle timeout", false)
				return
			}
			go func() {
				pctx, cancel := context.WithTimeout(ctx, c.t.ping)
				defer cancel()
				_ = c.ws.Ping(pctx) // the pong is recorded by OnPongReceived
			}()
		case <-check.C:
			_, _, err := sessions.Lookup(ctx, c.session)
			if errors.Is(err, auth.ErrUnauthenticated) {
				c.revoke()
				return
			}
			if err != nil && ctx.Err() == nil {
				// A DB hiccup is not a revocation; try again next period.
				slog.Warn("realtime: session re-validation failed", "user_id", c.userID, "err", err)
			}
		}
	}
}

// revoke sends session_revoked and closes the socket (1008) after it.
func (c *conn) revoke() {
	c.send(msgSessionRevoked)
	c.shutdown(websocket.StatusPolicyViolation, "session revoked", true)
}
