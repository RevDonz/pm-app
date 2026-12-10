package httpx_test

import (
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"

	"github.com/stretchr/testify/assert"

	"pmapp/internal/httpx"
)

func okHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
}

func TestRequireOriginRejectsForeign(t *testing.T) {
	h := httpx.RequireOrigin("http://localhost:8780/")(okHandler())
	cases := []struct {
		name, method, origin string
		set                  bool
		want                 int
	}{
		{"foreign POST", http.MethodPost, "http://evil", true, 403},
		{"missing POST", http.MethodPost, "", false, 403},
		{"null POST", http.MethodDelete, "null", true, 403},
		{"matching POST", http.MethodPost, "http://localhost:8780", true, 200},
		{"matching PATCH", http.MethodPatch, "http://localhost:8780", true, 200},
		{"prefix trick", http.MethodPost, "http://localhost:8780.evil.com", true, 403},
		{"foreign GET", http.MethodGet, "http://evil", true, 200},
		{"GET no origin", http.MethodGet, "", false, 200},
		{"HEAD", http.MethodHead, "http://evil", true, 200},
		{"OPTIONS", http.MethodOptions, "http://evil", true, 200},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, "/api/x", nil)
			if tc.set {
				req.Header.Set("Origin", tc.origin)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			assert.Equal(t, tc.want, rec.Code)
			if tc.want == 403 {
				assert.JSONEq(t, `{"error":{"code":"bad_origin","message":"Permintaan ditolak"}}`, rec.Body.String())
			}
		})
	}
}

func TestRequireOriginEmptyBaseFailsClosed(t *testing.T) {
	h := httpx.RequireOrigin("")(okHandler())
	req := httptest.NewRequest(http.MethodPost, "/api/x", nil)
	req.Header.Set("Origin", "")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	assert.Equal(t, 403, rec.Code)
}

func TestClientIPTrustsOnlyConfiguredProxies(t *testing.T) {
	trusted := []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32"), netip.MustParsePrefix("172.16.0.0/12")}
	ip := func(remote string, xff ...string) string {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.RemoteAddr = remote
		for _, v := range xff {
			req.Header.Add("X-Forwarded-For", v)
		}
		return httpx.ClientIP(req, trusted)
	}
	// untrusted peer: header ignored
	assert.Equal(t, "203.0.113.9", ip("203.0.113.9:5555", "1.2.3.4"))
	// trusted peer: rightmost untrusted hop
	assert.Equal(t, "198.51.100.7", ip("127.0.0.1:1", "198.51.100.7"))
	assert.Equal(t, "198.51.100.7", ip("127.0.0.1:1", "6.6.6.6, 198.51.100.7"))
	assert.Equal(t, "198.51.100.7", ip("127.0.0.1:1", "6.6.6.6, 198.51.100.7, 172.18.0.3"))
	assert.Equal(t, "198.51.100.7", ip("172.18.0.2:1", "6.6.6.6", "198.51.100.7"))
	// no header, or only trusted hops: falls back to leftmost hop / peer
	assert.Equal(t, "127.0.0.1", ip("127.0.0.1:1"))
	assert.Equal(t, "172.18.0.9", ip("127.0.0.1:1", "172.18.0.9"))
	// garbage hop: do not trust it
	assert.Equal(t, "127.0.0.1", ip("127.0.0.1:1", "198.51.100.7, garbage"))
	// IPv6 and ipv4-mapped peers
	assert.Equal(t, "2001:db8::1", ip("[2001:db8::1]:80"))
	assert.Equal(t, "198.51.100.7", ip("[::ffff:127.0.0.1]:1", "198.51.100.7"))
	// no trusted list: never trust
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.RemoteAddr = "127.0.0.1:1"
	req.Header.Set("X-Forwarded-For", "1.1.1.1")
	assert.Equal(t, "127.0.0.1", httpx.ClientIP(req, nil))
}
