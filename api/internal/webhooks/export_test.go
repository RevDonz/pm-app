package webhooks

import (
	"context"
	"crypto/tls"
	"net"
	"net/netip"
	"time"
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
func SetTestTLS(g *Guard, c *tls.Config) { g.testTLS = c }

// SetBodyReadHook reports how many response bytes Post read.
func SetBodyReadHook(g *Guard, f func(n int64)) { g.onBodyRead = f }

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
	g.testConnect, g.testTotal = connect, total
}
