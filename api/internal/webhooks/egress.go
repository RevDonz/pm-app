// Package webhooks delivers project events to receivers chosen by project
// admins. egress.go is the only way out: a guarded HTTP client whose
// decision is taken at dial time, on the address actually connected to.
package webhooks

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"pmapp/internal/httpx"
)

const (
	connectTimeout = 5 * time.Second
	totalTimeout   = 10 * time.Second
	maxBodyRead    = 64 << 10
	maxURLLen      = 2048
	userAgent      = "pm-app-webhook/1"
)

// Delivery failure kinds (webhook_deliveries.error_kind).
const (
	KindTimeout  = "timeout"
	KindConnect  = "connect"
	KindBlocked  = "blocked_address"
	KindRedirect = "redirect"
	KindHTTP     = "http"
)

// The Indonesian text stored for each failure kind (§5.9.8). None of them
// carries an address: the delivery log must not become a network scanner.
const (
	errTextTimeout  = "Waktu habis"
	errTextConnect  = "Gagal tersambung"
	errTextBlocked  = "Alamat tujuan diblokir."
	errTextRedirect = "Redirect tidak diikuti"
)

var (
	// ErrInvalidURL: the URL is malformed or not https:// (422 invalid_webhook_url).
	ErrInvalidURL = errors.New("webhooks: invalid webhook URL")
	// ErrURLRejected: the host does not resolve or reaches a forbidden
	// address or port (422 webhook_url_rejected). Both causes return this
	// exact value so validation is not an oracle for internal names.
	ErrURLRejected = errors.New("webhooks: webhook URL rejected")

	errBlocked = errors.New("webhooks: destination address blocked")
)

// InvalidURLError is 422 invalid_webhook_url.
func InvalidURLError() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_webhook_url", Message: "URL harus diawali https://."}
}

// URLRejectedError is 422 webhook_url_rejected (§5.9.4).
func URLRejectedError() *httpx.Error {
	return &httpx.Error{
		Status: http.StatusUnprocessableEntity,
		Code:   "webhook_url_rejected",
		Message: "URL webhook tidak bisa dipakai. Gunakan alamat https:// publik yang bisa dijangkau, " +
			"atau minta admin server mengizinkannya lewat WEBHOOK_ALLOW_HOSTS.",
	}
}

// Result is the outcome of one POST. Status is 0 when no response arrived.
// Err is one of the fixed texts or "HTTP {status}", never a raw error.
type Result struct {
	Status   int
	Duration time.Duration
	ErrKind  string
	Err      string
}

// AllowEntry is one WEBHOOK_ALLOW_HOSTS entry: a host (name or IP literal)
// with an optional port, or a CIDR (Prefix valid).
type AllowEntry struct {
	Host   string
	Port   uint16 // 0: the entry names no port, so 443 and 8443 only
	Prefix netip.Prefix
}

// AllowList is the parsed WEBHOOK_ALLOW_HOSTS. It never opens a floor.
type AllowList []AllowEntry

// ParseAllowHosts parses WEBHOOK_ALLOW_HOSTS entries: "host", "host:port",
// "[v6]:port", a bare IP, or a CIDR in network form. config.Load applies
// the same rules (config.checkAllowHost) without importing this package;
// TestParseAllowHostsAgreesWithConfig keeps the two in step.
func ParseAllowHosts(entries []string) (AllowList, error) {
	out := make(AllowList, 0, len(entries))
	for _, raw := range entries {
		e, err := parseAllowEntry(raw)
		if err != nil {
			return nil, fmt.Errorf("WEBHOOK_ALLOW_HOSTS entry %q: %w", raw, err)
		}
		out = append(out, e)
	}
	return out, nil
}

func parseAllowEntry(raw string) (AllowEntry, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return AllowEntry{}, errors.New("empty")
	}
	if strings.Contains(s, "/") {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return AllowEntry{}, errors.New("not a CIDR")
		}
		if p.Addr().Is4In6() || p != p.Masked() {
			return AllowEntry{}, errors.New("CIDR must be a network address (host bits zero, no IPv4-mapped form)")
		}
		return AllowEntry{Prefix: p}, nil
	}
	if a, err := netip.ParseAddr(s); err == nil { // bare IP, IPv6 without brackets
		if a.Zone() != "" || a.Is4In6() {
			return AllowEntry{}, errors.New("IP with a zone or in IPv4-mapped form")
		}
		return AllowEntry{Host: a.String()}, nil
	}
	host, port, bracketed := s, uint16(0), strings.HasPrefix(s, "[")
	if h, p, err := net.SplitHostPort(s); err == nil {
		n, err := strconv.ParseUint(p, 10, 16)
		if err != nil || n == 0 {
			return AllowEntry{}, errors.New("port must be 1-65535")
		}
		host, port = h, uint16(n)
	} else if bracketed && strings.HasSuffix(s, "]") {
		host = s[1 : len(s)-1]
	}
	if a, err := netip.ParseAddr(host); err == nil {
		if a.Zone() != "" || a.Is4In6() || bracketed != a.Is6() {
			return AllowEntry{}, errors.New("brackets only around an IPv6 literal, without a zone")
		}
		return AllowEntry{Host: a.String(), Port: port}, nil
	}
	if bracketed {
		return AllowEntry{}, errors.New("brackets only around an IPv6 literal")
	}
	host = normalizeHostname(host)
	if !validHostname(host) {
		return AllowEntry{}, errors.New("not a host name")
	}
	return AllowEntry{Host: host, Port: port}, nil
}

func normalizeHostname(h string) string {
	return strings.TrimSuffix(strings.ToLower(h), ".")
}

// validHostname: LDH labels (plus "_"), 1-63 bytes each, ≤ 253 in all, and
// a last label that is not all digits (such a name is an IP in disguise,
// e.g. "2130706433" or "0x7f.1", which some resolvers turn into 127.0.0.1).
func validHostname(h string) bool {
	if h == "" || len(h) > 253 {
		return false
	}
	labels := strings.Split(h, ".")
	for _, l := range labels {
		if l == "" || len(l) > 63 || l[0] == '-' || l[len(l)-1] == '-' {
			return false
		}
		for i := 0; i < len(l); i++ {
			c := l[i]
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
				return false
			}
		}
	}
	return strings.Trim(labels[len(labels)-1], "0123456789") != ""
}

// specialPurpose is the IANA IPv4 and IPv6 Special-Purpose Address
// Registries, every row, plus the multicast blocks (their own registries).
// Read 2026-12-12 from iana.org: IPv4 registry last updated 2026-12-08,
// IPv6 registry last updated 2025-10-09. An address in any row is refused
// unless the allowlist names it, whatever the row's "Globally Reachable"
// column says — the rule is positive, so a new row only ever narrows it.
// The IPv6 rows that embed an IPv4 address are checked as that IPv4
// (see embeddedV4) rather than refused outright.
var specialPurpose = []struct {
	Prefix       netip.Prefix
	Source, Date string
}{
	{pfx("0.0.0.0/8"), "IANA IPv4 Special-Purpose Registry: \"This network\" (RFC 791 §3.2)", read},
	{pfx("0.0.0.0/32"), "IANA IPv4 Special-Purpose Registry: \"This host on this network\" (RFC 1122 §3.2.1.3)", read},
	{pfx("10.0.0.0/8"), "IANA IPv4 Special-Purpose Registry: Private-Use (RFC 1918)", read},
	{pfx("100.64.0.0/10"), "IANA IPv4 Special-Purpose Registry: Shared Address Space / CGNAT (RFC 6598)", read},
	{pfx("127.0.0.0/8"), "IANA IPv4 Special-Purpose Registry: Loopback (RFC 1122 §3.2.1.3)", read},
	{pfx("169.254.0.0/16"), "IANA IPv4 Special-Purpose Registry: Link Local (RFC 3927)", read},
	{pfx("172.16.0.0/12"), "IANA IPv4 Special-Purpose Registry: Private-Use (RFC 1918)", read},
	{pfx("192.0.0.0/24"), "IANA IPv4 Special-Purpose Registry: IETF Protocol Assignments (RFC 6890 §2.1)", read},
	{pfx("192.0.0.0/29"), "IANA IPv4 Special-Purpose Registry: IPv4 Service Continuity Prefix (RFC 7335)", read},
	{pfx("192.0.0.8/32"), "IANA IPv4 Special-Purpose Registry: IPv4 dummy address (RFC 7600)", read},
	{pfx("192.0.0.9/32"), "IANA IPv4 Special-Purpose Registry: Port Control Protocol Anycast (RFC 7723)", read},
	{pfx("192.0.0.10/32"), "IANA IPv4 Special-Purpose Registry: TURN Anycast (RFC 8155)", read},
	{pfx("192.0.0.170/32"), "IANA IPv4 Special-Purpose Registry: NAT64/DNS64 Discovery (RFC 8880, RFC 7050 §2.2)", read},
	{pfx("192.0.0.171/32"), "IANA IPv4 Special-Purpose Registry: NAT64/DNS64 Discovery (RFC 8880, RFC 7050 §2.2)", read},
	{pfx("192.0.2.0/24"), "IANA IPv4 Special-Purpose Registry: Documentation TEST-NET-1 (RFC 5737)", read},
	{pfx("192.31.196.0/24"), "IANA IPv4 Special-Purpose Registry: AS112-v4 (RFC 7535)", read},
	{pfx("192.52.193.0/24"), "IANA IPv4 Special-Purpose Registry: AMT (RFC 7450)", read},
	{pfx("192.88.99.0/24"), "IANA IPv4 Special-Purpose Registry: Deprecated 6to4 Relay Anycast (RFC 7526)", read},
	{pfx("192.88.99.2/32"), "IANA IPv4 Special-Purpose Registry: 6a44-relay anycast address (RFC 6751)", read},
	{pfx("192.168.0.0/16"), "IANA IPv4 Special-Purpose Registry: Private-Use (RFC 1918)", read},
	{pfx("192.175.48.0/24"), "IANA IPv4 Special-Purpose Registry: Direct Delegation AS112 Service (RFC 7534)", read},
	{pfx("198.18.0.0/15"), "IANA IPv4 Special-Purpose Registry: Benchmarking (RFC 2544)", read},
	{pfx("198.51.100.0/24"), "IANA IPv4 Special-Purpose Registry: Documentation TEST-NET-2 (RFC 5737)", read},
	{pfx("203.0.113.0/24"), "IANA IPv4 Special-Purpose Registry: Documentation TEST-NET-3 (RFC 5737)", read},
	{pfx("224.0.0.0/4"), "IANA IPv4 Multicast Address Space Registry (RFC 5771)", read},
	{pfx("240.0.0.0/4"), "IANA IPv4 Special-Purpose Registry: Reserved (RFC 1112 §4)", read},
	{pfx("255.255.255.255/32"), "IANA IPv4 Special-Purpose Registry: Limited Broadcast (RFC 8190, RFC 919 §7)", read},

	{pfx("::1/128"), "IANA IPv6 Special-Purpose Registry: Loopback Address (RFC 4291)", read},
	{pfx("::/128"), "IANA IPv6 Special-Purpose Registry: Unspecified Address (RFC 4291)", read},
	{pfx("::ffff:0:0/96"), "IANA IPv6 Special-Purpose Registry: IPv4-mapped Address (RFC 4291)", read},
	{pfx("64:ff9b::/96"), "IANA IPv6 Special-Purpose Registry: IPv4-IPv6 Translation (RFC 6052)", read},
	{pfx("64:ff9b:1::/48"), "IANA IPv6 Special-Purpose Registry: IPv4-IPv6 Translation, local use (RFC 8215)", read},
	{pfx("100::/64"), "IANA IPv6 Special-Purpose Registry: Discard-Only Address Block (RFC 6666)", read},
	{pfx("100:0:0:1::/64"), "IANA IPv6 Special-Purpose Registry: Dummy IPv6 Prefix (RFC 9780)", read},
	{pfx("2001::/23"), "IANA IPv6 Special-Purpose Registry: IETF Protocol Assignments (RFC 2928)", read},
	{pfx("2001::/32"), "IANA IPv6 Special-Purpose Registry: TEREDO (RFC 4380, RFC 8190)", read},
	{pfx("2001:1::1/128"), "IANA IPv6 Special-Purpose Registry: Port Control Protocol Anycast (RFC 7723)", read},
	{pfx("2001:1::2/128"), "IANA IPv6 Special-Purpose Registry: TURN Anycast (RFC 8155)", read},
	{pfx("2001:1::3/128"), "IANA IPv6 Special-Purpose Registry: DNS-SD SRP Anycast (RFC 9665)", read},
	{pfx("2001:2::/48"), "IANA IPv6 Special-Purpose Registry: Benchmarking (RFC 5180)", read},
	{pfx("2001:3::/32"), "IANA IPv6 Special-Purpose Registry: AMT (RFC 7450)", read},
	{pfx("2001:4:112::/48"), "IANA IPv6 Special-Purpose Registry: AS112-v6 (RFC 7535)", read},
	{pfx("2001:10::/28"), "IANA IPv6 Special-Purpose Registry: Deprecated, previously ORCHID (RFC 4843)", read},
	{pfx("2001:20::/28"), "IANA IPv6 Special-Purpose Registry: ORCHIDv2 (RFC 7343)", read},
	{pfx("2001:30::/28"), "IANA IPv6 Special-Purpose Registry: Drone Remote ID Protocol Entity Tags (RFC 9374)", read},
	{pfx("2001:db8::/32"), "IANA IPv6 Special-Purpose Registry: Documentation (RFC 3849)", read},
	{pfx("2002::/16"), "IANA IPv6 Special-Purpose Registry: 6to4 (RFC 3056)", read},
	{pfx("2620:4f:8000::/48"), "IANA IPv6 Special-Purpose Registry: Direct Delegation AS112 Service (RFC 7534)", read},
	{pfx("3fff::/20"), "IANA IPv6 Special-Purpose Registry: Documentation (RFC 9637)", read},
	{pfx("5f00::/16"), "IANA IPv6 Special-Purpose Registry: Segment Routing (SRv6) SIDs (RFC 9602)", read},
	{pfx("fc00::/7"), "IANA IPv6 Special-Purpose Registry: Unique-Local (RFC 4193, RFC 8190)", read},
	{pfx("fe80::/10"), "IANA IPv6 Special-Purpose Registry: Link-Local Unicast (RFC 4291)", read},
	{pfx("ff00::/8"), "IANA IPv6 Multicast Address Space Registry (RFC 4291)", read},
}

// read is the date the registries above were read.
const read = "2026-12-12"

// floorPrefixes can never be reached, whatever WEBHOOK_ALLOW_HOSTS says
// (§5.9.4): loopback (only WEBHOOK_TEST_LOOPBACK opens it), link-local and
// metadata, and the four compose subnets (§5.7, X-17). 0.0.0.0/8 and ::
// are added as loopback equivalents: Linux connects 0.0.0.0 to the local
// host.
var floorPrefixes = []netip.Prefix{
	pfx("127.0.0.0/8"), pfx("::1/128"),
	pfx("0.0.0.0/8"), pfx("::/128"),
	pfx("169.254.0.0/16"), pfx("fe80::/10"),
	pfx("172.30.80.0/24"), pfx("172.30.81.0/24"), pfx("172.30.82.0/24"), pfx("172.30.83.0/24"),
}

// floorAddrPorts are the internal listeners (api internal, collab).
var floorAddrPorts = []netip.AddrPort{
	netip.MustParseAddrPort("172.30.81.2:8790"),
	netip.MustParseAddrPort("172.30.81.3:1235"),
}

var (
	global6       = pfx("2000::/3")
	ipv4Compat    = pfx("::/96") // deprecated IPv4-compatible addresses: refused
	nat64         = pfx("64:ff9b::/96")
	nat64Local    = pfx("64:ff9b:1::/48")
	sixToFour     = pfx("2002::/16")
	teredo        = pfx("2001::/32")
	defaultPorts  = [...]uint16{443, 8443}
	errNoAddress  = errors.New("webhooks: host has no address")
	errBadAddress = errors.New("webhooks: bad dial address")
)

func pfx(s string) netip.Prefix { return netip.MustParsePrefix(s) }

func isDefaultPort(p uint16) bool { return p == defaultPorts[0] || p == defaultPorts[1] }

// embeddedV4 returns the IPv4 addresses an IPv6 address carries and true,
// when it is in a prefix whose traffic ends at an IPv4 host. For the
// local-use NAT64 prefix the translator's layout is unknown, so every RFC
// 6052 layout that fits in the /48 is returned and all must pass.
func embeddedV4(ip netip.Addr) ([]netip.Addr, bool) {
	if !ip.Is6() {
		return nil, false
	}
	b := ip.As16()
	v4 := func(a, c, d, e byte) netip.Addr { return netip.AddrFrom4([4]byte{a, c, d, e}) }
	switch {
	case nat64.Contains(ip):
		return []netip.Addr{v4(b[12], b[13], b[14], b[15])}, true
	case nat64Local.Contains(ip):
		return []netip.Addr{
			v4(b[6], b[7], b[9], b[10]),   // /48
			v4(b[7], b[9], b[10], b[11]),  // /56
			v4(b[9], b[10], b[11], b[12]), // /64
			v4(b[12], b[13], b[14], b[15]),
		}, true
	case sixToFour.Contains(ip):
		return []netip.Addr{v4(b[2], b[3], b[4], b[5])}, true
	case teredo.Contains(ip): // server, then the obfuscated client
		return []netip.Addr{
			v4(b[4], b[5], b[6], b[7]),
			v4(^b[12], ^b[13], ^b[14], ^b[15]),
		}, true
	}
	return nil, false
}

func inSpecialPurpose(ip netip.Addr) bool {
	for _, e := range specialPurpose {
		if e.Prefix.Contains(ip) {
			return true
		}
	}
	return false
}

func publicV4(ip netip.Addr) bool {
	return ip.Is4() && ip.IsGlobalUnicast() && !inSpecialPurpose(ip)
}

// publicAddr is the positive rule of §5.9.4. ip is already unmapped.
func publicAddr(ip netip.Addr) bool {
	if ip.Is4() {
		return publicV4(ip)
	}
	if v4s, ok := embeddedV4(ip); ok {
		for _, a := range v4s {
			if !publicV4(a) {
				return false
			}
		}
		return true
	}
	if ipv4Compat.Contains(ip) || !global6.Contains(ip) {
		return false
	}
	return !inSpecialPurpose(ip)
}

// isFloor reports an address no allowlist entry can open, looking through
// any embedded IPv4 too.
func isFloor(ip netip.Addr, port uint16) bool {
	cands := []netip.Addr{ip}
	if v4s, ok := embeddedV4(ip); ok {
		cands = append(cands, v4s...)
	}
	for _, a := range cands {
		for _, p := range floorPrefixes {
			if p.Contains(a) {
				return true
			}
		}
		for _, fp := range floorAddrPorts {
			if a == fp.Addr() && port == fp.Port() {
				return true
			}
		}
	}
	return false
}

// policy is the per-request decision, carried in the request context to
// the dialer: never stored on the Guard.
type policy struct {
	entry *AllowEntry // the host entry that matched the URL's host and port
	http  bool        // http://: only an entry or test loopback may carry it
}

type policyKey struct{}

// Guard is the only outbound HTTP client for webhooks (§5.9.3, §5.9.4).
// Configure the exported fields before first use; do not copy after.
type Guard struct {
	Allow        AllowList
	TestLoopback bool
	Lookup       func(ctx context.Context, host string) ([]netip.Addr, error)

	once      sync.Once
	transport *http.Transport
	client    *http.Client

	// test hooks (export_test.go)
	testRedirect func(netip.AddrPort) string
	testTLS      *tls.Config
	testConnect  time.Duration
	testTotal    time.Duration
	onBodyRead   func(n int64)
}

// NewGuard returns a guard on the system resolver (no DNS cache of its own).
func NewGuard(allow AllowList, testLoopback bool) *Guard {
	return &Guard{
		Allow:        allow,
		TestLoopback: testLoopback,
		Lookup: func(ctx context.Context, host string) ([]netip.Addr, error) {
			return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		},
	}
}

func (g *Guard) connectTimeout() time.Duration {
	if g.testConnect > 0 {
		return g.testConnect
	}
	return connectTimeout
}

func (g *Guard) totalTimeout() time.Duration {
	if g.testTotal > 0 {
		return g.testTotal
	}
	return totalTimeout
}

func (g *Guard) init() {
	g.once.Do(func() {
		tlsCfg := &tls.Config{MinVersion: tls.VersionTLS12}
		if g.testTLS != nil {
			tlsCfg = g.testTLS
		}
		g.transport = &http.Transport{
			// Explicitly nil: HTTPS_PROXY from the environment would make the
			// guard check the proxy's address instead of the receiver's.
			Proxy:               nil,
			DialContext:         g.dialContext,
			TLSClientConfig:     tlsCfg,
			TLSHandshakeTimeout: g.connectTimeout(),
			// One connection per POST: every connection is dialled, and so
			// checked, under the policy of the request that uses it.
			DisableKeepAlives:      true,
			MaxResponseHeaderBytes: maxBodyRead,
		}
		g.client = &http.Client{
			Transport: g.transport,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	})
}

type target struct {
	host string // lower-case name without trailing dot, or canonical IP
	port uint16
	pol  *policy
}

// parse applies the URL rules of §5.9.4 that need no DNS.
func (g *Guard) parse(raw string) (*target, error) {
	if raw == "" || len(raw) > maxURLLen || strings.ContainsAny(raw, "# \t\r\n") {
		return nil, ErrInvalidURL
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Opaque != "" || u.User != nil || u.Host == "" {
		return nil, ErrInvalidURL
	}
	host := u.Hostname()
	if strings.HasPrefix(u.Host, "[") {
		a, err := netip.ParseAddr(host)
		if err != nil || !a.Is6() || a.Zone() != "" {
			return nil, ErrInvalidURL
		}
		host = a.String()
	} else if a, err := netip.ParseAddr(host); err == nil && a.Is4() {
		host = a.String()
	} else {
		host = normalizeHostname(host)
		if !validHostname(host) {
			return nil, ErrInvalidURL
		}
	}
	port := uint16(443)
	if u.Scheme == "http" {
		port = 80
	}
	if strings.HasSuffix(u.Host, ":") {
		return nil, ErrInvalidURL
	}
	if p := u.Port(); p != "" {
		n, err := strconv.ParseUint(p, 10, 16)
		if err != nil || n == 0 {
			return nil, ErrInvalidURL
		}
		port = uint16(n)
	}
	t := &target{host: host, port: port, pol: &policy{http: u.Scheme == "http"}}
	httpOK := g.TestLoopback
	for i := range g.Allow {
		e := &g.Allow[i]
		if e.Prefix.IsValid() {
			httpOK = true // decided per address at dial
			continue
		}
		if e.Host != host {
			continue
		}
		httpOK = true
		if (e.Port == 0 && isDefaultPort(port)) || e.Port == port {
			t.pol.entry = e
		}
	}
	if t.pol.http && !httpOK {
		return nil, ErrInvalidURL
	}
	return t, nil
}

// check is the binding decision on one address and port, used by the
// dial loop and again by net.Dialer.Control on the connected socket.
func (g *Guard) check(pol *policy, ap netip.AddrPort) error {
	ip, port := ap.Addr(), ap.Port()
	if pol == nil || !ip.IsValid() || ip.Zone() != "" {
		return errBlocked
	}
	ip = ip.Unmap()
	if ip.IsLoopback() {
		if g.TestLoopback {
			return nil
		}
		return errBlocked
	}
	if isFloor(ip, port) {
		return errBlocked
	}
	if e := pol.entry; e != nil && (e.Port == port || (e.Port == 0 && isDefaultPort(port))) {
		return nil // the URL's host matched this entry; the floors still held
	}
	if !isDefaultPort(port) {
		return errBlocked
	}
	for _, e := range g.Allow {
		if e.Prefix.IsValid() && e.Prefix.Contains(ip) {
			return nil
		}
	}
	if pol.http || !publicAddr(ip) {
		return errBlocked
	}
	return nil
}

func (g *Guard) controlFor(pol *policy) func(network, address string, _ syscall.RawConn) error {
	return func(_, address string, _ syscall.RawConn) error {
		ap, err := netip.ParseAddrPort(address)
		if err != nil {
			return errBlocked
		}
		return g.check(pol, ap)
	}
}

func (g *Guard) resolve(ctx context.Context, host string) ([]netip.Addr, error) {
	if a, err := netip.ParseAddr(host); err == nil {
		return []netip.Addr{a}, nil
	}
	lookup := g.Lookup
	if lookup == nil {
		lookup = func(ctx context.Context, host string) ([]netip.Addr, error) {
			return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		}
	}
	ctx, cancel := context.WithTimeout(ctx, g.connectTimeout())
	defer cancel()
	ips, err := lookup(ctx, host)
	if err != nil {
		return nil, err
	}
	if len(ips) == 0 {
		return nil, errNoAddress
	}
	return ips, nil
}

// ValidateURL is the fast check at save time; the dial check in Post is
// the binding one. It returns ErrInvalidURL, ErrURLRejected, or nil.
func (g *Guard) ValidateURL(ctx context.Context, raw string) error {
	t, err := g.parse(raw)
	if err != nil {
		return err
	}
	if t.pol.entry == nil && !g.TestLoopback && !isDefaultPort(t.port) {
		return ErrURLRejected
	}
	ips, err := g.resolve(ctx, t.host)
	if err != nil {
		return ErrURLRejected
	}
	for _, ip := range ips {
		if g.check(t.pol, netip.AddrPortFrom(ip, t.port)) != nil {
			return ErrURLRejected
		}
	}
	return nil
}

// dialContext resolves once, checks each address, and dials that address
// literally; Control checks the connected address again.
func (g *Guard) dialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	pol, _ := ctx.Value(policyKey{}).(*policy)
	if pol == nil {
		return nil, errBlocked
	}
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, errBadAddress
	}
	port, err := strconv.ParseUint(portStr, 10, 16)
	if err != nil {
		return nil, errBadAddress
	}
	ips, err := g.resolve(ctx, strings.TrimSuffix(host, "."))
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, g.connectTimeout())
	defer cancel()
	lastErr := errBlocked
	for _, ip := range ips {
		ap := netip.AddrPortFrom(ip.Unmap(), uint16(port))
		if g.check(pol, ap) != nil {
			continue
		}
		if g.testRedirect != nil {
			if to := g.testRedirect(ap); to != "" {
				var d net.Dialer
				return d.DialContext(ctx, "tcp", to)
			}
		}
		d := net.Dialer{Control: g.controlFor(pol)}
		conn, err := d.DialContext(ctx, network, ap.String())
		if err == nil {
			return conn, nil
		}
		lastErr = err
		if ctx.Err() != nil {
			break
		}
	}
	return nil, lastErr
}

// Post sends one POST under the guard. It never follows a redirect, never
// uses a proxy, and reads at most 64 KiB of the response.
func (g *Guard) Post(ctx context.Context, rawURL string, body []byte, hdr http.Header) Result {
	start := time.Now()
	done := func(r Result) Result {
		r.Duration = time.Since(start)
		return r
	}
	g.init()
	t, err := g.parse(rawURL)
	if err != nil {
		return done(Result{ErrKind: KindBlocked, Err: errTextBlocked})
	}
	ctx, cancel := context.WithTimeout(ctx, g.totalTimeout())
	defer cancel()
	ctx = context.WithValue(ctx, policyKey{}, t.pol)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, rawURL, bytes.NewReader(body))
	if err != nil {
		return done(Result{ErrKind: KindBlocked, Err: errTextBlocked})
	}
	req.Header = hdr.Clone()
	if req.Header == nil {
		req.Header = http.Header{}
	}
	req.Header.Set("User-Agent", userAgent)
	if req.Header.Get("Content-Type") == "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := g.client.Do(req)
	if err != nil {
		return done(classify(err))
	}
	n, _ := io.CopyN(io.Discard, resp.Body, maxBodyRead)
	_ = resp.Body.Close()
	if g.onBodyRead != nil {
		g.onBodyRead(n)
	}
	r := Result{Status: resp.StatusCode}
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		r.ErrKind, r.Err = KindRedirect, errTextRedirect
	default:
		r.ErrKind, r.Err = KindHTTP, fmt.Sprintf("HTTP %d", resp.StatusCode)
	}
	return done(r)
}

func classify(err error) Result {
	if errors.Is(err, errBlocked) {
		return Result{ErrKind: KindBlocked, Err: errTextBlocked}
	}
	var ne net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
		return Result{ErrKind: KindTimeout, Err: errTextTimeout}
	}
	return Result{ErrKind: KindConnect, Err: errTextConnect}
}
