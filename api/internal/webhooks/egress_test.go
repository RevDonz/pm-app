package webhooks_test

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/webhooks"
)

const publicV4 = "93.184.216.34"

// lookupMap answers from m; every other name is NXDOMAIN.
func lookupMap(m map[string][]string) func(context.Context, string) ([]netip.Addr, error) {
	return func(_ context.Context, host string) ([]netip.Addr, error) {
		ips, ok := m[host]
		if !ok {
			return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
		}
		out := make([]netip.Addr, 0, len(ips))
		for _, s := range ips {
			out = append(out, netip.MustParseAddr(s))
		}
		return out, nil
	}
}

// lookupAll answers ip for every name.
func lookupAll(ip string) func(context.Context, string) ([]netip.Addr, error) {
	return func(context.Context, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr(ip)}, nil
	}
}

func allow(t *testing.T, entries ...string) webhooks.AllowList {
	t.Helper()
	a, err := webhooks.ParseAllowHosts(entries, false)
	require.NoError(t, err)
	return a
}

// allowBroad parses as with WEBHOOK_ALLOW_BROAD=1.
func allowBroad(t *testing.T, entries ...string) webhooks.AllowList {
	t.Helper()
	a, err := webhooks.ParseAllowHosts(entries, true)
	require.NoError(t, err)
	return a
}

// redirectDial is a dial func for tests: it runs the guard's own Control on
// the address the guard asked for (as the socket would), then connects to
// the loopback listener mapped to that address. Unmapped addresses fail the
// test: no test touches the real network.
func redirectDial(t *testing.T, to map[string]string) func(context.Context, *net.Dialer, string, string) (net.Conn, error) {
	return func(ctx context.Context, d *net.Dialer, network, addr string) (net.Conn, error) {
		if d.Control == nil {
			t.Errorf("guard dialer has no Control")
			return nil, errors.New("no control")
		}
		if err := d.Control(network, addr, nil); err != nil {
			return nil, err
		}
		target, ok := to[addr]
		if !ok {
			t.Errorf("unexpected dial to %s", addr)
			return nil, errors.New("unexpected dial")
		}
		var plain net.Dialer
		return plain.DialContext(ctx, "tcp", target)
	}
}

func lastAddr(p netip.Prefix) netip.Addr {
	b := p.Masked().Addr().AsSlice()
	for i := p.Bits(); i < len(b)*8; i++ {
		b[i/8] |= 0x80 >> (i % 8)
	}
	a, _ := netip.AddrFromSlice(b)
	return a
}

func ap(ip string, port uint16) string {
	return netip.AddrPortFrom(netip.MustParseAddr(ip), port).String()
}

func TestSpecialPurposeTableRejectsEachEntry(t *testing.T) {
	g := &webhooks.Guard{Lookup: lookupAll(publicV4)}
	table := webhooks.SpecialPurpose()
	require.NotEmpty(t, table)
	for _, e := range table {
		assert.NotEmpty(t, e.Source, e.Prefix.String())
		_, err := time.Parse("2006-01-02", e.Date)
		assert.NoError(t, err, "date of %s", e.Prefix)
		for _, a := range []netip.Addr{e.Prefix.Masked().Addr(), lastAddr(e.Prefix)} {
			for _, port := range []uint16{443, 8443} {
				addr := netip.AddrPortFrom(a, port).String()
				assert.ErrorIs(t, g.CheckDial("https://example.com", addr), webhooks.ErrBlocked, "%s (%s)", addr, e.Prefix)
			}
		}
	}
}

// The ranges §5.9.4 names explicitly must be rows of the table.
func TestSpecialPurposeTableHasSpecRanges(t *testing.T) {
	have := map[netip.Prefix]bool{}
	for _, e := range webhooks.SpecialPurpose() {
		have[e.Prefix] = true
	}
	for _, s := range []string{
		"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
		"192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15",
		"198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4", "255.255.255.255/32",
		"::1/128", "::/128", "::ffff:0:0/96", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64",
		"2001::/23", "2001::/32", "2001:10::/28", "2001:20::/28", "2001:db8::/32", "2002::/16",
		"3fff::/20", "5f00::/16", "fc00::/7", "fe80::/10",
	} {
		assert.True(t, have[netip.MustParsePrefix(s)], "table lacks %s", s)
	}
}

// Ranges a blocklist would forget: every one is blocked because only the
// positive rule lets an address through.
func TestNonGlobalRangesBlocked(t *testing.T) {
	g := &webhooks.Guard{Lookup: lookupAll(publicV4)}
	for _, ip := range []string{
		"0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.254", "127.0.0.1", "127.255.255.254",
		"169.254.169.254", "172.16.0.1", "172.31.255.254", "172.30.81.2", "192.0.0.1", "192.0.0.9", "192.0.2.1",
		"192.31.196.1", "192.52.193.1", "192.88.99.2", "192.168.1.1", "192.175.48.1", "198.18.0.1", "198.19.255.254",
		"198.51.100.1", "203.0.113.1", "224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255",
		"::", "::1", "::a00:1", "::5db8:d822", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "ff0e::1", "100::1",
		"2001:db8::1", "2001:2::1", "2001:10::1", "2001:20::1", "2001:1::1", "3fff::1", "5f00::1", "4000::1", "8000::1", "1000::1",
	} {
		assert.ErrorIs(t, g.CheckDial("https://example.com", ap(ip, 443)), webhooks.ErrBlocked, ip)
	}
}

func TestGlobalUnicastAllowed(t *testing.T) {
	g := &webhooks.Guard{Lookup: lookupAll(publicV4)}
	for _, addr := range []string{
		"93.184.216.34:443", "93.184.216.34:8443", "[2606:2800:220:1::1]:443", "[2606:2800:220:1::1]:8443",
		"1.1.1.1:443", "172.15.255.254:443", "172.32.0.1:443", "100.63.255.254:443", "100.128.0.1:443",
		"[2a00:1450:4001::1]:443",
	} {
		assert.NoError(t, g.CheckDial("https://example.com", addr), addr)
	}
}

func TestEmbeddedIPv4CheckedAsIPv4(t *testing.T) {
	g := &webhooks.Guard{Lookup: lookupAll(publicV4)}
	for _, ip := range []string{
		"::ffff:10.0.0.1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "::ffff:172.30.81.2", "::ffff:0.0.0.0",
		"64:ff9b::a00:1", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe",
		"64:ff9b:1::a00:1", "64:ff9b:1:a00:1::", "64:ff9b:1::5db8:d822", // /48 local-use: every RFC 6052 layout must pass
		"2002:a00:1::1", "2002:7f00:1::1", "2002:a9fe:a9fe::1",
		"2001:0:4136:e378:8000:63bf:f5ff:fffe", // Teredo, client 10.0.0.1
		"2001:0:a00:1:8000:63bf:a247:27dd",     // Teredo, server 10.0.0.1
		"::a00:1", "::5db8:d822",               // ::/96 (IPv4-compatible): refused
		// 6to4, Teredo and local-use NAT64 are refused outright, even with a public IPv4 inside.
		"2002:5db8:d822::1",
		"2001:0:4136:e378:8000:63bf:a247:27dd", // Teredo, server 65.54.227.120, client 93.184.216.34
		"64:ff9b:1:5db8:d800:2200::",
	} {
		assert.ErrorIs(t, g.CheckDial("https://example.com", ap(ip, 443)), webhooks.ErrBlocked, ip)
	}
	for _, ip := range []string{"::ffff:" + publicV4, "64:ff9b::5db8:d822"} {
		assert.NoError(t, g.CheckDial("https://example.com", ap(ip, 443)), ip)
	}
	// Only an operator CIDR opens 6to4; its embedded floors stay shut.
	g = &webhooks.Guard{Allow: allowBroad(t, "2002::/16"), Lookup: lookupAll(publicV4)}
	assert.NoError(t, g.CheckDial("https://example.com", ap("2002:5db8:d822::1", 443)))
	assert.ErrorIs(t, g.CheckDial("https://example.com", ap("2002:a9fe:a9fe::1", 443)), webhooks.ErrBlocked)
	assert.ErrorIs(t, g.CheckDial("https://example.com", ap("2002:7f00:1::1", 443)), webhooks.ErrBlocked)
	assert.ErrorIs(t, g.CheckDial("https://example.com", ap("2002:ac1e:5102::1", 443)), webhooks.ErrBlocked) // 172.30.81.2
	// An allowlisted CIDR matches the address itself, never a translated form.
	g = &webhooks.Guard{Allow: allow(t, "10.0.0.0/16"), Lookup: lookupAll(publicV4)}
	assert.NoError(t, g.CheckDial("https://example.com", ap("::ffff:10.0.0.1", 443)))
	assert.ErrorIs(t, g.CheckDial("https://example.com", ap("64:ff9b::a00:1", 443)), webhooks.ErrBlocked)
	assert.ErrorIs(t, g.CheckDial("https://example.com", ap("2002:a00:1::1", 443)), webhooks.ErrBlocked)
}

func TestPortsCheckedAtDial(t *testing.T) {
	g := &webhooks.Guard{Lookup: lookupAll(publicV4)}
	for _, port := range []uint16{80, 22, 25, 5432, 8080, 9000, 65535} {
		assert.ErrorIs(t, g.CheckDial("https://example.com", ap(publicV4, port)), webhooks.ErrBlocked, port)
	}
	assert.NoError(t, g.CheckDial("https://example.com", ap(publicV4, 443)))
	assert.NoError(t, g.CheckDial("https://example.com", ap(publicV4, 8443)))

	g = &webhooks.Guard{
		Allow:  allow(t, "hooks.kantor.local:9000"),
		Lookup: lookupMap(map[string][]string{"hooks.kantor.local": {"10.1.2.3"}, "other.example.com": {publicV4}}),
	}
	assert.NoError(t, g.CheckDial("https://hooks.kantor.local:9000", ap("10.1.2.3", 9000)))
	assert.NoError(t, g.CheckDial("https://hooks.kantor.local:9000", ap(publicV4, 9000)))
	assert.ErrorIs(t, g.CheckDial("https://hooks.kantor.local:9000", ap("10.1.2.3", 9001)), webhooks.ErrBlocked)
	assert.ErrorIs(t, g.CheckDial("https://other.example.com:9000", ap(publicV4, 9000)), webhooks.ErrBlocked)
	// The entry names a port, so it does not cover the host on 443.
	assert.ErrorIs(t, g.CheckDial("https://hooks.kantor.local", ap("10.1.2.3", 443)), webhooks.ErrBlocked)

	ctx := context.Background()
	assert.NoError(t, g.ValidateURL(ctx, "https://hooks.kantor.local:9000/hook"))
	assert.ErrorIs(t, g.ValidateURL(ctx, "https://other.example.com:9000/hook"), webhooks.ErrURLRejected)
	assert.ErrorIs(t, g.ValidateURL(ctx, "https://hooks.kantor.local/hook"), webhooks.ErrURLRejected)
	assert.ErrorIs(t, g.ValidateURL(ctx, "https://hooks.kantor.local:9001/hook"), webhooks.ErrURLRejected)
}

func TestAllowListCannotOpenFloors(t *testing.T) {
	open := &webhooks.Guard{Allow: allowBroad(t, "172.16.0.0/12", "127.0.0.0/8"), Lookup: lookupAll(publicV4)}
	for _, addr := range []string{"172.30.81.2:8790", "172.30.81.3:1235", "172.30.80.5:443", "172.30.82.9:443", "172.30.83.250:8443", "127.0.0.1:443"} {
		assert.ErrorIs(t, open.CheckDial("https://x.example.com", addr), webhooks.ErrBlocked, addr)
	}
	assert.NoError(t, open.CheckDial("https://x.example.com", "172.20.0.5:443"))
	closed := &webhooks.Guard{Lookup: lookupAll(publicV4)}
	assert.ErrorIs(t, closed.CheckDial("https://x.example.com", "172.20.0.5:443"), webhooks.ErrBlocked)

	// Every floor, at both ends, against the widest entries there are.
	wide := &webhooks.Guard{Allow: allowBroad(t, "0.0.0.0/0", "::/0"), Lookup: lookupAll(publicV4)}
	for _, p := range webhooks.FloorPrefixes() {
		for _, a := range []netip.Addr{p.Masked().Addr(), lastAddr(p)} {
			addr := netip.AddrPortFrom(a, 443).String()
			assert.ErrorIs(t, wide.CheckDial("https://x.example.com", addr), webhooks.ErrBlocked, addr)
			if a.Is4() {
				mapped := netip.AddrPortFrom(netip.AddrFrom16(a.As16()), 443).String()
				assert.ErrorIs(t, wide.CheckDial("https://x.example.com", mapped), webhooks.ErrBlocked, mapped)
			}
		}
	}
	for _, fp := range webhooks.FloorAddrPorts() {
		host := &webhooks.Guard{
			Allow:  allow(t, fmt.Sprintf("internal.kantor.local:%d", fp.Port()), fp.Addr().String()),
			Lookup: lookupAll(fp.Addr().String()),
		}
		raw := fmt.Sprintf("https://internal.kantor.local:%d", fp.Port())
		assert.ErrorIs(t, host.CheckDial(raw, fp.String()), webhooks.ErrBlocked, fp.String())
		assert.ErrorIs(t, host.ValidateURL(context.Background(), raw), webhooks.ErrURLRejected, fp.String())
	}
	// Cloud metadata endpoints are floors too.
	for _, ip := range []string{"fd00:ec2::254", "100.100.100.200", "192.0.0.192", "169.254.169.254", "::ffff:100.100.100.200"} {
		assert.ErrorIs(t, wide.CheckDial("https://x.example.com", ap(ip, 443)), webhooks.ErrBlocked, ip)
		meta := &webhooks.Guard{Allow: allow(t, "meta.kantor.local"), Lookup: lookupAll(ip)}
		assert.ErrorIs(t, meta.CheckDial("https://meta.kantor.local", ap(ip, 443)), webhooks.ErrBlocked, ip)
		assert.ErrorIs(t, meta.ValidateURL(context.Background(), "https://meta.kantor.local"), webhooks.ErrURLRejected, ip)
	}
	ula := &webhooks.Guard{Allow: allow(t, "fd00:ec2::/48", "100.100.0.0/16", "192.0.0.0/24"), Lookup: lookupAll(publicV4)}
	assert.NoError(t, ula.CheckDial("https://x.example.com", ap("fd00:ec2::253", 443)))
	assert.NoError(t, ula.CheckDial("https://x.example.com", ap("100.100.100.201", 443)))
	assert.ErrorIs(t, ula.CheckDial("https://x.example.com", ap("fd00:ec2::254", 443)), webhooks.ErrBlocked)
	assert.ErrorIs(t, ula.CheckDial("https://x.example.com", ap("100.100.100.200", 443)), webhooks.ErrBlocked)
	assert.ErrorIs(t, ula.CheckDial("https://x.example.com", ap("192.0.0.192", 443)), webhooks.ErrBlocked)

	// A host entry opens its host, never the floors.
	named := &webhooks.Guard{Allow: allow(t, "meta.kantor.local"), Lookup: lookupAll("169.254.169.254")}
	assert.ErrorIs(t, named.CheckDial("https://meta.kantor.local", "169.254.169.254:443"), webhooks.ErrBlocked)
	assert.ErrorIs(t, named.CheckDial("https://meta.kantor.local", "[fe80::1]:443"), webhooks.ErrBlocked)
	assert.ErrorIs(t, named.CheckDial("https://meta.kantor.local", "[::1]:443"), webhooks.ErrBlocked)
	assert.ErrorIs(t, named.ValidateURL(context.Background(), "https://meta.kantor.local"), webhooks.ErrURLRejected)
}

func TestTestLoopbackOpensOnlyLoopback(t *testing.T) {
	g := &webhooks.Guard{TestLoopback: true, Lookup: lookupAll(publicV4)}
	assert.NoError(t, g.CheckDial("http://127.0.0.1:8790/", "127.0.0.1:8790"))
	assert.NoError(t, g.CheckDial("http://localhost:1/", "[::1]:1"))
	for _, addr := range []string{"169.254.169.254:443", "172.30.81.2:8790", "172.30.81.3:1235", "10.0.0.1:443", "0.0.0.0:443", "[::]:443"} {
		assert.ErrorIs(t, g.CheckDial("https://example.com", addr), webhooks.ErrBlocked, addr)
	}
	// http:// reaches loopback only, even for a public address.
	assert.ErrorIs(t, g.CheckDial("http://example.com/", ap(publicV4, 80)), webhooks.ErrBlocked)
	assert.ErrorIs(t, g.CheckDial("http://example.com/", ap(publicV4, 443)), webhooks.ErrBlocked)
	assert.ErrorIs(t, g.ValidateURL(context.Background(), "http://example.com/"), webhooks.ErrURLRejected)
	assert.NoError(t, g.ValidateURL(context.Background(), "http://127.0.0.1:8790/hook"))
}

func TestAllowDecisionIsPerRequest(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	g := webhooks.NewGuard(allow(t, "hooks.kantor.local"), false)
	g.Lookup = lookupMap(map[string][]string{
		"hooks.kantor.local": {"10.20.0.5"},
		"public.example.com": {"10.20.0.5"},
	})
	webhooks.SetDialFunc(g, redirectDial(t, map[string]string{"10.20.0.5:443": srv.Listener.Addr().String()}))
	webhooks.SetTestTLS(g, &tls.Config{InsecureSkipVerify: true}) //nolint:gosec // test receiver

	const n = 20
	var wg sync.WaitGroup
	results := make([]webhooks.Result, n)
	for i := range n {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			u := "https://hooks.kantor.local/hook"
			if i%2 == 1 {
				u = "https://public.example.com/hook"
			}
			results[i] = g.Post(context.Background(), u, []byte(`{}`), nil)
		}(i)
	}
	wg.Wait()
	for i, r := range results {
		if i%2 == 0 {
			assert.Equal(t, http.StatusNoContent, r.Status, "allowlisted #%d: %+v", i, r)
			assert.Empty(t, r.ErrKind)
		} else {
			assert.Equal(t, webhooks.KindBlocked, r.ErrKind, "public #%d: %+v", i, r)
			assert.Zero(t, r.Status)
		}
	}
	assert.Equal(t, int32(n/2), hits.Load())
}

func TestDNSRebindingBlockedAtDial(t *testing.T) {
	for _, rebound := range []string{"10.0.0.1", "127.0.0.1", "169.254.169.254", "172.30.81.2", "::ffff:10.0.0.1"} {
		t.Run(rebound, func(t *testing.T) {
			var calls atomic.Int32
			g := webhooks.NewGuard(nil, false)
			g.Lookup = func(context.Context, string) ([]netip.Addr, error) {
				if calls.Add(1) == 1 {
					return []netip.Addr{netip.MustParseAddr(publicV4)}, nil
				}
				return []netip.Addr{netip.MustParseAddr(rebound)}, nil
			}
			webhooks.SetDialFunc(g, func(context.Context, *net.Dialer, string, string) (net.Conn, error) {
				t.Errorf("a rebound address reached the dialer")
				return nil, errors.New("reached")
			})
			require.NoError(t, g.ValidateURL(context.Background(), "https://rebind.example.com/hook"))
			r := g.Post(context.Background(), "https://rebind.example.com/hook", []byte(`{}`), nil)
			assert.Equal(t, webhooks.KindBlocked, r.ErrKind)
			assert.Equal(t, "Alamat tujuan diblokir.", r.Err)
			assert.NotContains(t, r.Err, rebound)
			assert.Zero(t, r.Status)
			assert.Equal(t, int32(2), calls.Load())
		})
	}
}

func TestRedirectNotFollowed(t *testing.T) {
	var targetHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		targetHits.Add(1)
	}))
	defer target.Close()
	for _, tc := range []struct {
		status   int
		location string
	}{
		{http.StatusFound, "http://10.0.0.1/"},
		{http.StatusFound, target.URL},
		{http.StatusMovedPermanently, target.URL},
		{http.StatusSeeOther, target.URL},
		{http.StatusTemporaryRedirect, target.URL},
		{http.StatusPermanentRedirect, target.URL},
	} {
		redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, tc.location, tc.status)
		}))
		g := webhooks.NewGuard(nil, true)
		r := g.Post(context.Background(), redir.URL+"/hook", []byte(`{}`), nil)
		redir.Close()
		assert.Equal(t, webhooks.KindRedirect, r.ErrKind, "%d %s", tc.status, tc.location)
		assert.Equal(t, tc.status, r.Status)
		assert.Equal(t, "Redirect tidak diikuti", r.Err)
	}
	assert.Zero(t, targetHits.Load())
}

func TestEnvProxyIgnored(t *testing.T) {
	proxy, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer proxy.Close()
	var accepted atomic.Int32
	go func() {
		for {
			c, err := proxy.Accept()
			if err != nil {
				return
			}
			accepted.Add(1)
			_ = c.Close()
		}
	}()
	proxyURL := "http://" + proxy.Addr().String()
	for _, k := range []string{"HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "ALL_PROXY"} {
		t.Setenv(k, proxyURL)
	}
	t.Setenv("NO_PROXY", "")
	t.Setenv("no_proxy", "")

	var hits atomic.Int32
	recv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
	}))
	defer recv.Close()
	// TestLoopback lets a proxy dial to 127.0.0.1 through, so only Proxy = nil
	// keeps the proxy at zero connections.
	g := webhooks.NewGuard(allow(t, "hooks.kantor.local:9000"), true)
	g.Lookup = lookupMap(map[string][]string{"hooks.kantor.local": {"10.20.0.5"}})
	webhooks.SetDialFunc(g, func(ctx context.Context, d *net.Dialer, network, addr string) (net.Conn, error) {
		if addr == "10.20.0.5:9000" {
			return redirectDial(t, map[string]string{addr: recv.Listener.Addr().String()})(ctx, d, network, addr)
		}
		return d.DialContext(ctx, network, addr) // a proxy dial would land here
	})
	require.True(t, webhooks.TransportProxyIsNil(g))
	r := g.Post(context.Background(), "http://hooks.kantor.local:9000/hook", []byte(`{}`), nil)
	assert.Equal(t, http.StatusOK, r.Status, "%+v", r)
	assert.Equal(t, int32(1), hits.Load())
	assert.Equal(t, int32(0), accepted.Load())
}

func TestUniformRejection(t *testing.T) {
	g := &webhooks.Guard{Lookup: lookupMap(map[string][]string{
		"db":     {"172.30.80.2"},
		"collab": {"172.30.81.3"},
		"mixed":  {publicV4, "10.0.0.1"},
	})}
	ctx := context.Background()
	nx := g.ValidateURL(ctx, "https://does-not-resolve.invalid")
	db := g.ValidateURL(ctx, "https://db")
	require.ErrorIs(t, nx, webhooks.ErrURLRejected)
	require.ErrorIs(t, db, webhooks.ErrURLRejected)
	assert.Equal(t, nx.Error(), db.Error())
	for _, raw := range []string{"https://collab", "https://mixed/hook", "https://10.0.0.1/", "https://169.254.169.254/latest", "https://[::1]/", "https://example.com:8080"} {
		err := g.ValidateURL(ctx, raw)
		assert.ErrorIs(t, err, webhooks.ErrURLRejected, raw)
		if err != nil {
			assert.Equal(t, nx.Error(), err.Error(), raw)
		}
	}

	e := webhooks.URLRejectedError()
	assert.Equal(t, http.StatusUnprocessableEntity, e.Status)
	assert.Equal(t, "webhook_url_rejected", e.Code)
	assert.Equal(t, "URL webhook tidak bisa dipakai. Gunakan alamat https:// publik yang bisa dijangkau, atau minta admin server mengizinkannya lewat WEBHOOK_ALLOW_HOSTS.", e.Message)
	e = webhooks.InvalidURLError()
	assert.Equal(t, http.StatusUnprocessableEntity, e.Status)
	assert.Equal(t, "invalid_webhook_url", e.Code)
	assert.Equal(t, "URL harus diawali https://.", e.Message)
}

func TestURLFormat(t *testing.T) {
	g := &webhooks.Guard{Allow: allow(t, "hooks.kantor.local:8080"), Lookup: lookupAll(publicV4)}
	ctx := context.Background()
	for _, raw := range []string{
		"http://example.com", "http://example.com:443/", "https://user:pw@example.com/", "https://user@example.com/",
		"https://example.com/#frag", "https://example.com/#", "https://", "https:///hook", "https://:443/",
		"ftp://example.com/", "example.com", "//example.com/", "https:example.com", "https://exa mple.com/",
		"https://[fe80::1%25eth0]/", "https://example.com:/", "https://example.com:0/", "https://example.com:99999/",
		"https://exa_mple!.com/", "", " https://example.com", "javascript:alert(1)",
		"https://example.com/" + strings.Repeat("a", 2048),
	} {
		assert.ErrorIs(t, g.ValidateURL(ctx, raw), webhooks.ErrInvalidURL, "%q", raw)
	}
	assert.ErrorIs(t, g.ValidateURL(ctx, "https://example.com:8080"), webhooks.ErrURLRejected)
	for _, raw := range []string{
		"https://example.com", "https://example.com/hook?x=1&y=2", "https://EXAMPLE.com:8443/", "https://example.com:443/",
		"https://example.com./hook", "http://hooks.kantor.local:8080/hook", "https://hooks.kantor.local:8080/hook",
		"https://" + publicV4 + "/hook", "https://[2606:2800:220:1::1]/hook",
	} {
		assert.NoError(t, g.ValidateURL(ctx, raw), raw)
	}
	assert.ErrorIs(t, g.ValidateURL(ctx, "http://hooks.kantor.local/hook"), webhooks.ErrURLRejected) // port 80 not named
}

func TestHTTPOnlyThroughAnEntry(t *testing.T) {
	ctx := context.Background()
	g := &webhooks.Guard{Allow: allow(t, "10.1.0.0/16"), Lookup: lookupMap(map[string][]string{
		"pub.example.com": {publicV4}, "office.kantor.local": {"10.1.2.3"},
	})}
	assert.NoError(t, g.ValidateURL(ctx, "http://office.kantor.local:8443/hook"))
	assert.NoError(t, g.ValidateURL(ctx, "http://10.1.2.3:443/hook"))
	assert.ErrorIs(t, g.ValidateURL(ctx, "http://pub.example.com:443/hook"), webhooks.ErrURLRejected)
	assert.ErrorIs(t, g.CheckDial("http://pub.example.com:443/", ap(publicV4, 443)), webhooks.ErrBlocked)
	assert.NoError(t, g.CheckDial("https://pub.example.com/", ap(publicV4, 443)))
}

func TestResponseBodyCapped(t *testing.T) {
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(done)
		w.WriteHeader(http.StatusOK)
		chunk := make([]byte, 4<<10)
		for sent := 0; sent < 10<<20; sent += len(chunk) {
			if _, err := w.Write(chunk); err != nil {
				return
			}
			w.(http.Flusher).Flush()
			time.Sleep(5 * time.Millisecond)
		}
	}))
	defer srv.Close()
	g := webhooks.NewGuard(nil, true)
	var read atomic.Int64
	webhooks.SetBodyReadHook(g, func(n int64) { read.Store(n) })
	start := time.Now()
	r := g.Post(context.Background(), srv.URL+"/hook", []byte(`{}`), nil)
	elapsed := time.Since(start)
	assert.Equal(t, http.StatusOK, r.Status, "%+v", r)
	assert.Empty(t, r.ErrKind)
	assert.Less(t, elapsed, 5*time.Second)
	assert.LessOrEqual(t, r.Duration, elapsed)
	assert.Equal(t, int64(webhooks.MaxBodyRead), read.Load())
	assert.Equal(t, int64(64<<10), int64(webhooks.MaxBodyRead))
	select {
	case <-done: // the sender noticed the closed connection
	case <-time.After(10 * time.Second):
		t.Fatal("receiver still streaming: connection not closed")
	}
}

func TestPostResults(t *testing.T) {
	var gotUA, gotSig, gotCT string
	var gotBody []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok":
			gotUA, gotSig, gotCT = r.UserAgent(), r.Header.Get("X-PM-Signature"), r.Header.Get("Content-Type")
			gotBody, _ = io.ReadAll(r.Body)
			w.WriteHeader(http.StatusAccepted)
		case "/fail":
			w.WriteHeader(http.StatusInternalServerError)
		case "/slow":
			time.Sleep(2 * time.Second)
		}
	}))
	defer srv.Close()
	g := webhooks.NewGuard(nil, true)
	hdr := http.Header{"X-Pm-Signature": {"t=1,v1=ab"}, "User-Agent": {"evil"}, "Content-Type": {"application/json"}}
	r := g.Post(context.Background(), srv.URL+"/ok", []byte(`{"a":1}`), hdr)
	assert.Equal(t, http.StatusAccepted, r.Status)
	assert.Empty(t, r.ErrKind)
	assert.Empty(t, r.Err)
	assert.Positive(t, r.Duration)
	assert.Equal(t, "pm-app-webhook/1", gotUA)
	assert.Equal(t, "t=1,v1=ab", gotSig)
	assert.Equal(t, "application/json", gotCT)
	assert.Equal(t, `{"a":1}`, string(gotBody))
	assert.Equal(t, "evil", hdr.Get("User-Agent"), "caller's header map is not mutated")

	r = g.Post(context.Background(), srv.URL+"/fail", nil, nil)
	assert.Equal(t, webhooks.Result{Status: 500, Duration: r.Duration, ErrKind: webhooks.KindHTTP, Err: "HTTP 500"}, r)

	closed, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := closed.Addr().String()
	require.NoError(t, closed.Close())
	r = g.Post(context.Background(), "http://"+addr+"/x", nil, nil)
	assert.Equal(t, webhooks.KindConnect, r.ErrKind)
	assert.Equal(t, "Gagal tersambung", r.Err)

	fast := webhooks.NewGuard(nil, true)
	webhooks.SetTimeouts(fast, 200*time.Millisecond, 300*time.Millisecond)
	start := time.Now()
	r = fast.Post(context.Background(), srv.URL+"/slow", nil, nil)
	assert.Equal(t, webhooks.KindTimeout, r.ErrKind)
	assert.Equal(t, "Waktu habis", r.Err)
	assert.Less(t, time.Since(start), 1500*time.Millisecond)

	// A URL that fails the format check never leaves the process.
	r = g.Post(context.Background(), "https://user@example.com/", nil, nil)
	assert.Equal(t, webhooks.KindBlocked, r.ErrKind)
	assert.Equal(t, "Alamat tujuan diblokir.", r.Err)
}

func TestDefaultTimeouts(t *testing.T) {
	assert.Equal(t, 5*time.Second, webhooks.ConnectTimeout)
	assert.Equal(t, 10*time.Second, webhooks.TotalTimeout)
}

// The parser is config.ParseAllowHost (tested there); this checks the
// list wrapper and that the broad switch reaches it.
func TestParseAllowHosts(t *testing.T) {
	a, err := webhooks.ParseAllowHosts([]string{"hooks.kantor.local:9000", "10.20.0.0/16"}, false)
	require.NoError(t, err)
	assert.Equal(t, webhooks.AllowList{
		{Host: "hooks.kantor.local", Port: 9000},
		{Prefix: netip.MustParsePrefix("10.20.0.0/16")},
	}, a)
	for _, bad := range []string{"https://x", "10.1.2.3/8", "*.kantor.local", ""} {
		_, err := webhooks.ParseAllowHosts([]string{"ok.kantor.local", bad}, false)
		assert.Error(t, err, bad)
	}
	for _, broad := range []string{"10.0.0.0/15", "172.16.0.0/12", "fd00::/47", "::/0"} {
		_, err := webhooks.ParseAllowHosts([]string{broad}, false)
		assert.Error(t, err, broad)
		_, err = webhooks.ParseAllowHosts([]string{broad}, true)
		assert.NoError(t, err, broad)
	}
}

func TestValidateURLHonoursContext(t *testing.T) {
	g := &webhooks.Guard{Lookup: func(ctx context.Context, _ string) ([]netip.Addr, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	err := g.ValidateURL(ctx, "https://slow.example.com")
	assert.True(t, errors.Is(err, webhooks.ErrURLRejected))
}

// The socket-level defence on its own: the pre-dial check passes (the
// resolver says public), but the connection the dialer makes lands on
// another address (a stale or poisoned path). Only net.Dialer.Control,
// which sees the connected address, can stop it.
func TestControlBlocksConnectedAddress(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer ln.Close()
	var accepted atomic.Int32
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			accepted.Add(1)
			_ = c.Close()
		}
	}()
	g := webhooks.NewGuard(nil, false)
	g.Lookup = lookupAll(publicV4)
	var asked []string
	webhooks.SetDialFunc(g, func(ctx context.Context, d *net.Dialer, network, addr string) (net.Conn, error) {
		asked = append(asked, addr)
		return d.DialContext(ctx, network, ln.Addr().String()) // the guard's own dialer, Control included
	})
	require.NoError(t, g.ValidateURL(context.Background(), "https://public.example.com/hook"))
	r := g.Post(context.Background(), "https://public.example.com/hook", []byte(`{}`), nil)
	assert.Equal(t, []string{publicV4 + ":443"}, asked, "the pre-dial check let the public address through")
	assert.Equal(t, webhooks.KindBlocked, r.ErrKind, "%+v", r)
	assert.Equal(t, "Alamat tujuan diblokir.", r.Err)
	assert.Zero(t, accepted.Load(), "Control must refuse before connect")
}

// The owner sees the same result for a name that does not resolve and for
// a name that resolves to a forbidden address (no oracle for internal names).
func TestResolveFailureLooksBlocked(t *testing.T) {
	g := webhooks.NewGuard(nil, false)
	g.Lookup = lookupMap(map[string][]string{"db.example.com": {"172.30.80.2"}, "empty.example.com": {}})
	webhooks.SetDialFunc(g, func(context.Context, *net.Dialer, string, string) (net.Conn, error) {
		t.Errorf("nothing may be dialled")
		return nil, errors.New("dialled")
	})
	ctx := context.Background()
	nx := g.Post(ctx, "https://nx.example.com/hook", nil, nil)
	db := g.Post(ctx, "https://db.example.com/hook", nil, nil)
	empty := g.Post(ctx, "https://empty.example.com/hook", nil, nil)
	for _, r := range []webhooks.Result{nx, db, empty} {
		assert.Equal(t, webhooks.KindBlocked, r.ErrKind)
		assert.Equal(t, "Alamat tujuan diblokir.", r.Err)
		assert.Zero(t, r.Status)
	}
}

func TestResponseHeaderFlood(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for i := range 200 {
			w.Header().Set(fmt.Sprintf("X-Flood-%d", i), strings.Repeat("a", 1000))
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	g := webhooks.NewGuard(nil, true)
	start := time.Now()
	r := g.Post(context.Background(), srv.URL+"/hook", nil, nil)
	assert.Zero(t, r.Status, "%+v", r)
	assert.Equal(t, webhooks.KindConnect, r.ErrKind)
	assert.Less(t, time.Since(start), 5*time.Second)
}

func TestConnectTimeout(t *testing.T) {
	g := webhooks.NewGuard(nil, false)
	g.Lookup = lookupAll(publicV4)
	webhooks.SetTimeouts(g, 200*time.Millisecond, 5*time.Second)
	webhooks.SetDialFunc(g, func(ctx context.Context, _ *net.Dialer, _, _ string) (net.Conn, error) {
		<-ctx.Done() // a black-holed SYN
		return nil, ctx.Err()
	})
	start := time.Now()
	r := g.Post(context.Background(), "https://slow.example.com/hook", nil, nil)
	assert.Equal(t, webhooks.KindTimeout, r.ErrKind, "%+v", r)
	assert.Equal(t, "Waktu habis", r.Err)
	assert.Less(t, time.Since(start), 1500*time.Millisecond, "the connect timeout, not the total one, ended the dial")
}

// A lookup cut short by the request's own context is a timeout or a
// cancellation, not a refused address; a lookup that fails on its own
// (NXDOMAIN, its 5 s budget) still reads blocked_address.
func TestResolveContextErrorsKeepTheirKind(t *testing.T) {
	blockingLookup := func(ctx context.Context, _ string) ([]netip.Addr, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	noDial := func(context.Context, *net.Dialer, string, string) (net.Conn, error) {
		t.Errorf("nothing may be dialled")
		return nil, errors.New("dialled")
	}

	g := webhooks.NewGuard(nil, false)
	g.Lookup = blockingLookup
	webhooks.SetDialFunc(g, noDial)
	webhooks.SetTimeouts(g, 5*time.Second, 200*time.Millisecond) // total deadline hits during the lookup
	r := g.Post(context.Background(), "https://slow-dns.example.com/hook", nil, nil)
	assert.Equal(t, webhooks.KindTimeout, r.ErrKind, "deadline: %+v", r)
	assert.Equal(t, "Waktu habis", r.Err)

	g = webhooks.NewGuard(nil, false)
	g.Lookup = blockingLookup
	webhooks.SetDialFunc(g, noDial)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(100*time.Millisecond, cancel) // shutdown
	r = g.Post(ctx, "https://slow-dns.example.com/hook", nil, nil)
	assert.Equal(t, webhooks.KindConnect, r.ErrKind, "cancel: %+v", r)
	assert.Equal(t, "Gagal tersambung", r.Err)

	g = webhooks.NewGuard(nil, false)
	g.Lookup = blockingLookup
	webhooks.SetDialFunc(g, noDial)
	webhooks.SetTimeouts(g, 100*time.Millisecond, 5*time.Second) // only the lookup's own budget runs out
	r = g.Post(context.Background(), "https://slow-dns.example.com/hook", nil, nil)
	assert.Equal(t, webhooks.KindBlocked, r.ErrKind, "lookup budget: %+v", r)

	g = webhooks.NewGuard(nil, false)
	g.Lookup = lookupMap(nil)
	webhooks.SetDialFunc(g, noDial)
	r = g.Post(context.Background(), "https://nx.example.com/hook", nil, nil)
	assert.Equal(t, webhooks.KindBlocked, r.ErrKind, "nxdomain: %+v", r)
}

// countingHandler counts slog records whose message is msg.
type countingHandler struct {
	msg string
	n   *atomic.Int32
}

func (h countingHandler) Enabled(context.Context, slog.Level) bool { return true }
func (h countingHandler) Handle(_ context.Context, r slog.Record) error {
	if r.Message == h.msg {
		h.n.Add(1)
	}
	return nil
}
func (h countingHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h countingHandler) WithGroup(string) slog.Handler      { return h }

// A misconfigured webhook retried in a loop must not flood the log: one
// line per host and reason per minute.
func TestRefusalLogIsRateLimited(t *testing.T) {
	var n atomic.Int32
	prev := slog.Default()
	slog.SetDefault(slog.New(countingHandler{msg: "webhooks: egress refused", n: &n}))
	defer slog.SetDefault(prev)

	g := webhooks.NewGuard(nil, false)
	g.Lookup = lookupMap(map[string][]string{"db.example.com": {"172.30.80.2"}})
	for range 50 {
		g.Post(context.Background(), "https://db.example.com/hook", nil, nil)
		g.Post(context.Background(), "https://nx.example.com/hook", nil, nil)
	}
	assert.Equal(t, int32(2), n.Load(), "one line per host+reason")

	l := webhooks.NewRefusalLog(time.Minute, 3)
	t0 := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	ok, sup := l.Allow("a", t0)
	assert.True(t, ok)
	assert.Zero(t, sup)
	for range 5 {
		ok, _ = l.Allow("a", t0.Add(30*time.Second))
		assert.False(t, ok)
	}
	ok, sup = l.Allow("a", t0.Add(61*time.Second))
	assert.True(t, ok)
	assert.Equal(t, 5, sup, "the next line reports what was suppressed")
	// Bounded memory: more keys than the cap evicts stale ones.
	for i := range 10 {
		l.Allow(fmt.Sprintf("k%d", i), t0.Add(time.Duration(i)*2*time.Minute))
	}
	assert.LessOrEqual(t, l.Len(), 3)
}

// Keep-alives stay off: every POST dials (and is checked) afresh.
func TestEveryPostOpensItsOwnConnection(t *testing.T) {
	var conns atomic.Int32
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	srv.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		if s == http.StateNew {
			conns.Add(1)
		}
	}
	srv.Start()
	defer srv.Close()
	g := webhooks.NewGuard(nil, true)
	for range 3 {
		r := g.Post(context.Background(), srv.URL+"/hook", nil, nil)
		require.Equal(t, http.StatusNoContent, r.Status, "%+v", r)
	}
	assert.Equal(t, int32(3), conns.Load())
}

// Deterministic form of the above at the dialer: the resolver fails with
// its own error (not ctx.Err()) after the request context ended.
func TestDialResolveFailureAfterContextEnd(t *testing.T) {
	g := webhooks.NewGuard(nil, false)
	g.Lookup = func(context.Context, string) ([]netip.Addr, error) {
		return nil, &net.DNSError{Err: "i/o timeout", Name: "x", IsTimeout: true}
	}
	past, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	defer cancel()
	_, err := g.DialForTest(past, "https://x.example.com/", "x.example.com:443")
	assert.ErrorIs(t, err, context.DeadlineExceeded)
	assert.Equal(t, webhooks.KindTimeout, webhooks.Classify(err).ErrKind)

	stopped, stop := context.WithCancel(context.Background())
	stop()
	_, err = g.DialForTest(stopped, "https://x.example.com/", "x.example.com:443")
	assert.ErrorIs(t, err, context.Canceled)
	assert.Equal(t, webhooks.KindConnect, webhooks.Classify(err).ErrKind)

	_, err = g.DialForTest(context.Background(), "https://x.example.com/", "x.example.com:443")
	assert.ErrorIs(t, err, webhooks.ErrBlocked)
	assert.Equal(t, webhooks.KindBlocked, webhooks.Classify(err).ErrKind)
}
