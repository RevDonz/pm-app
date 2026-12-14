package webhooks

import (
	"context"
	"crypto/tls"
	"net"
	"net/netip"
	"time"

	"github.com/google/uuid"
)

// ErrBlocked is the error the dial-time check returns.
var ErrBlocked = errBlocked

// SpecialPurposeEntry is one row of the special-purpose table.
type SpecialPurposeEntry struct {
	Prefix       netip.Prefix
	Source, Date string
}

// SpecialPurpose returns a copy of the special-purpose table.
func SpecialPurpose() []SpecialPurposeEntry {
	out := make([]SpecialPurposeEntry, len(specialPurpose))
	for i, e := range specialPurpose {
		out[i] = SpecialPurposeEntry{Prefix: e.Prefix, Source: e.Source, Date: e.Date}
	}
	return out
}

// FloorPrefixes returns the floors no allowlist entry can open.
func FloorPrefixes() []netip.Prefix { return append([]netip.Prefix(nil), floorPrefixes...) }

// FloorAddrPorts returns the internal listener floors.
func FloorAddrPorts() []netip.AddrPort { return append([]netip.AddrPort(nil), floorAddrPorts...) }

// CheckDial runs the dial-time Control check for a connection to addr
// ("ip:port") made by a request to rawURL. A rawURL that fails the format
// check yields its format error.
func (g *Guard) CheckDial(rawURL, addr string) error {
	t, err := g.parse(rawURL)
	if err != nil {
		return err
	}
	return g.controlFor(t.pol)("tcp", addr, nil)
}

// SetDialFunc replaces the final connect. f receives the guard's own
// net.Dialer (Control set) and the checked address. Must be called before
// the first Post.
func SetDialFunc(g *Guard, f func(ctx context.Context, d *net.Dialer, network, addr string) (net.Conn, error)) {
	g.dialFunc = f
}

// SetTestTLS replaces the TLS client config. Must be called before the
// first Post.
func SetTestTLS(g *Guard, c *tls.Config) { g.test.tls = c }

// SetBodyReadHook reports how many response bytes Post read.
func SetBodyReadHook(g *Guard, f func(n int64)) { g.test.onBodyRead = f }

// TransportProxyIsNil reports whether the client transport has no proxy.
func TransportProxyIsNil(g *Guard) bool {
	g.init()
	return g.transport.Proxy == nil
}

// MaxBodyRead is the response body read cap.
const MaxBodyRead = maxBodyRead

// The production timeouts.
const (
	ConnectTimeout = connectTimeout
	TotalTimeout   = totalTimeout
)

// SetTimeouts shortens the connect and total timeouts. Must be called
// before the first Post.
func SetTimeouts(g *Guard, connect, total time.Duration) {
	g.test.connect, g.test.total = connect, total
}

// RefusalLog exposes the refused-egress log limiter.
type RefusalLog = refusalLog

// NewRefusalLog returns a limiter: one line per key per every, at most max keys.
func NewRefusalLog(every time.Duration, max int) *RefusalLog { return newRefusalLog(every, max) }

// Allow reports whether to log key now and how many lines were suppressed.
func (l *refusalLog) Allow(key string, now time.Time) (bool, int) { return l.allow(key, now) }

// Len is the number of tracked keys.
func (l *refusalLog) Len() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.seen)
}

// DialForTest runs the guard's DialContext for a request to rawURL.
func (g *Guard) DialForTest(ctx context.Context, rawURL, addr string) (net.Conn, error) {
	t, err := g.parse(rawURL)
	if err != nil {
		return nil, err
	}
	g.init()
	return g.dialContext(context.WithValue(ctx, policyKey{}, t.pol), "tcp", addr)
}

// Classify maps a client error to a Result.
func Classify(err error) Result { return classify(err) }

// HasActive reports whether the notifier's set has the project.
func (n *Notifier) HasActive(projectID uuid.UUID) bool { return n.hasActive(projectID) }

// SetRnd replaces the jitter source. Call it before Run.
func SetRnd(w *Worker, f func() float64) { w.rnd = f }

// SetHold changes how long a webhook sits out after a fault on our side.
// Call it before Run.
func SetHold(w *Worker, min, max time.Duration) { w.holdMin, w.holdMax = min, max }

// SetTrimBatch changes how many rows one DELETE of the delivery log touches.
func SetTrimBatch(n int32) (restore func()) {
	old := trimBatch
	trimBatch = n
	return func() { trimBatch = old }
}

// LockLeader is the advisory key of the worker's leader.
const LockLeader = lockLeader
