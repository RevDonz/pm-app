package auth

import (
	"container/list"
	"context"
	"crypto/sha256"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/token"
)

// Limits of the token branch (spec §5.8.2, G34, G80), per process.
const (
	// InvalidTokenPerMinutePerIP bounds the lookups that find no live token
	// (unknown, revoked or expired) per client IP; IPv6 clients are keyed by
	// their /64.
	InvalidTokenPerMinutePerIP = 30
	TokenRequestsPerMinute     = 600  // requests per token
	UserTokenRequestsPerMinute = 1200 // requests per user over all their tokens

	// knownTokenTTL and knownTokenCap bound the set of tokens validated
	// recently: while an IP is limited, only those still get a lookup.
	knownTokenTTL = 10 * time.Minute
	knownTokenCap = 10000
)

// TokenLookup resolves personal API tokens (apitokens.Store).
type TokenLookup interface {
	// LookupToken returns the owner with effective role member and a non-nil
	// Token grant, or ErrTokenInvalid / ErrTokenExpired.
	LookupToken(ctx context.Context, raw string) (User, error)
	// RecordUse notes a use for last_used_at/last_used_ip; it must not block.
	RecordUse(tokenID uuid.UUID, ip string)
}

// TokenNotAllowed is 403 token_not_allowed; an empty msg is the default text.
func TokenNotAllowed(msg string) *httpx.Error {
	if msg == "" {
		msg = "Endpoint ini tidak tersedia lewat token API."
	}
	return &httpx.Error{Status: http.StatusForbidden, Code: "token_not_allowed", Message: msg}
}

// ErrTokenReadOnly is 403 token_read_only: a read token on a write route.
func ErrTokenReadOnly() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "token_read_only", Message: "Token ini hanya boleh membaca."}
}

// ErrTokenProjectForbidden is 403 token_project_forbidden: the owner may see
// the project, but the token is limited to other projects (spec §5.8.4).
func ErrTokenProjectForbidden() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "token_project_forbidden", Message: "Token ini tidak berlaku untuk proyek ini."}
}

// writeUnauthorized answers a 401 token error with the RFC 6750 challenge.
func writeUnauthorized(w http.ResponseWriter, e *httpx.Error) {
	w.Header().Set("WWW-Authenticate", `Bearer error="invalid_token"`)
	httpx.WriteError(w, e)
}

func errInvalidToken() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnauthorized, Code: "invalid_token", Message: "Token tidak valid atau sudah dicabut."}
}

func errTokenExpired() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnauthorized, Code: "token_expired", Message: "Token sudah kedaluwarsa. Buat token baru di Pengaturan."}
}

// writeRateLimited answers 429 rate_limited with Retry-After in whole
// seconds, rounded up.
func writeRateLimited(w http.ResponseWriter, wait time.Duration) {
	secs := int((wait + time.Second - 1) / time.Second)
	w.Header().Set("Retry-After", strconv.Itoa(max(1, secs)))
	httpx.WriteError(w, &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "Terlalu banyak permintaan. Coba lagi sebentar lagi."})
}

// BearerToken reports whether an Authorization header value uses the Bearer
// scheme (case-insensitive) and returns the credentials after it (one or
// more spaces or tabs, RFC 7235). Any other scheme (Basic from an office
// proxy, …) or an empty header is "no token". Principal and the /ws handler
// share it, so both read the header the same way.
func BearerToken(h string) (raw string, ok bool) {
	scheme, val := h, ""
	if i := strings.IndexAny(h, " \t"); i >= 0 {
		scheme, val = h[:i], strings.TrimLeft(h[i:], " \t")
	}
	if !strings.EqualFold(scheme, "Bearer") {
		return "", false
	}
	return val, true
}

// ipLimitKey is the per-IP limiter key: the address, or its /64 for IPv6
// (one client usually owns a whole /64).
func ipLimitKey(ip string) string {
	a, err := netip.ParseAddr(ip)
	if err != nil || !a.Is6() || a.Is4In6() {
		return ip
	}
	return netip.PrefixFrom(a, 64).Masked().String()
}

// Principal is the root middleware of /api (spec §5.8.2). It replaces
// httpx.RequireOrigin there and runs after requester.Headers.
//
// Without a Bearer Authorization header the request is handled exactly as
// before: a request that changes data must carry Origin == baseURL (403
// bad_origin), and the session cookie is read later by RequireUser.
//
// With a Bearer header the cookie is never read: the Cookie header is
// removed, so no code downstream can fall back to a session. A value that
// fails the token format or checksum is 401 invalid_token without a lookup
// (and is not counted: it costs nothing). A lookup that finds no live token
// is 401 invalid_token / token_expired and counts toward the client IP's
// limit (IPv6: its /64); a limited IP gets 429 without a lookup, except for
// tokens validated in the last 10 minutes, so one broken script behind a
// shared NAT does not lock out the working ones. Those still get their
// lookup, so a revocation applies at once. Live tokens are limited per token
// and per user (429 + Retry-After). A read token may only GET/HEAD (403
// token_read_only). The Origin check is skipped only here, after the token
// proved valid. The owner is placed in the context with role member and its
// Token grant; RequireUser then binds the request to the token route table.
// Events the request writes are marked as made through the API (G62).
// Neither the header nor the token is ever logged.
func Principal(tokens TokenLookup, baseURL string, trusted []netip.Prefix) func(http.Handler) http.Handler {
	origin := httpx.RequireOrigin(baseURL)
	invalidPerIP := httpx.NewRateLimiter(InvalidTokenPerMinutePerIP)
	known := newKnownTokens(knownTokenCap, knownTokenTTL)
	perToken := httpx.NewRateLimiter(TokenRequestsPerMinute)
	perUser := httpx.NewRateLimiter(UserTokenRequestsPerMinute)
	return func(next http.Handler) http.Handler {
		sessionPath := origin(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, ok := BearerToken(r.Header.Get("Authorization"))
			if !ok {
				sessionPath.ServeHTTP(w, r)
				return
			}
			r.Header.Del("Cookie") // never mixed with a session, whatever happens next
			if !token.ValidAPI(raw) {
				writeUnauthorized(w, errInvalidToken()) // no lookup, so not counted
				return
			}
			ip := httpx.ClientIP(r, trusted)
			ipKey := ipLimitKey(ip)
			digest := sha256.Sum256([]byte(raw))
			wasKnown := known.has(digest)
			if limited, wait := invalidPerIP.Exceeded(ipKey); limited && !wasKnown {
				writeRateLimited(w, wait)
				return
			}
			// refuse answers a lookup that found no live token: the token is
			// forgotten, and the miss counts toward the IP's limit. A token
			// that was live minutes ago (revoked or expired since) is told so
			// with its 401, even from a limited IP, and is not counted: its
			// client learns to stop instead of retrying a 429.
			refuse := func(e *httpx.Error) {
				known.drop(digest)
				if wasKnown {
					writeUnauthorized(w, e)
					return
				}
				if ok, wait := invalidPerIP.Reserve(ipKey); !ok {
					writeRateLimited(w, wait)
					return
				}
				writeUnauthorized(w, e)
			}
			u, err := tokens.LookupToken(r.Context(), raw)
			switch {
			case errors.Is(err, ErrTokenInvalid):
				refuse(errInvalidToken())
				return
			case errors.Is(err, ErrTokenExpired):
				refuse(errTokenExpired())
				return
			case err != nil:
				slog.Error("token lookup failed", "err", err)
				httpx.WriteError(w, internalError())
				return
			case u.Token == nil:
				slog.Error("token lookup returned no grant", "user_id", u.ID)
				httpx.WriteError(w, internalError())
				return
			}
			known.add(digest)
			u.Role = "member" // G80, whatever the lookup returned
			if ok, wait := perToken.Reserve(u.Token.ID.String()); !ok {
				writeRateLimited(w, wait)
				return
			}
			if ok, wait := perUser.Reserve(u.ID.String()); !ok {
				writeRateLimited(w, wait)
				return
			}
			tokens.RecordUse(u.Token.ID, ip)
			if u.Token.Scope != ScopeWrite && r.Method != http.MethodGet && r.Method != http.MethodHead {
				httpx.WriteError(w, ErrTokenReadOnly())
				return
			}
			next.ServeHTTP(w, r.WithContext(events.WithActorVia(WithUser(r.Context(), u), events.ViaAPI)))
		})
	}
}

// NoToken guards a route that runs without a session (login, logout, invites,
// password reset, the requester page, /api/healthz): a token principal gets
// 403 token_not_allowed, so such a route never runs without the Origin check.
func NoToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, ok := UserFrom(r.Context()); ok && u.Token != nil {
			httpx.WriteError(w, TokenNotAllowed(""))
			return
		}
		next.ServeHTTP(w, r)
	})
}

// knownTokens is a bounded LRU of SHA-256 digests of tokens a lookup found
// live within ttl. It only decides whether a request from a limited IP gets
// a lookup at all; the lookup still decides the request.
type knownTokens struct {
	mu    sync.Mutex
	cap   int
	ttl   time.Duration
	now   func() time.Time
	order *list.List // front = most recently validated
	byKey map[[sha256.Size]byte]*list.Element
}

type knownToken struct {
	digest [sha256.Size]byte
	at     time.Time
}

func newKnownTokens(capacity int, ttl time.Duration) *knownTokens {
	return &knownTokens{cap: capacity, ttl: ttl, now: time.Now, order: list.New(), byKey: make(map[[sha256.Size]byte]*list.Element)}
}

func (k *knownTokens) has(d [sha256.Size]byte) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	el, ok := k.byKey[d]
	if !ok {
		return false
	}
	if k.now().Sub(el.Value.(*knownToken).at) >= k.ttl {
		k.order.Remove(el)
		delete(k.byKey, d)
		return false
	}
	return true
}

func (k *knownTokens) add(d [sha256.Size]byte) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if el, ok := k.byKey[d]; ok {
		el.Value.(*knownToken).at = k.now()
		k.order.MoveToFront(el)
		return
	}
	k.byKey[d] = k.order.PushFront(&knownToken{digest: d, at: k.now()})
	for k.order.Len() > k.cap {
		oldest := k.order.Back()
		k.order.Remove(oldest)
		delete(k.byKey, oldest.Value.(*knownToken).digest)
	}
}

func (k *knownTokens) drop(d [sha256.Size]byte) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if el, ok := k.byKey[d]; ok {
		k.order.Remove(el)
		delete(k.byKey, d)
	}
}
