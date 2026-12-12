package auth

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/httpx"
	"pmapp/internal/token"
)

// Limits of the token branch (spec §5.8.2, G34, G80), per process.
const (
	InvalidTokenPerMinutePerIP = 30   // 401 invalid_token answers per client IP
	TokenRequestsPerMinute     = 600  // requests per token
	UserTokenRequestsPerMinute = 1200 // requests per user over all their tokens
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

// bearerToken reports whether the Authorization header uses the Bearer
// scheme (case-insensitive) and returns its value. Any other scheme (Basic
// from an office proxy, …) or no header at all is "no token".
func bearerToken(h string) (raw string, ok bool) {
	scheme, val, _ := strings.Cut(h, " ")
	if !strings.EqualFold(scheme, "Bearer") {
		return "", false
	}
	return strings.TrimLeft(val, " "), true
}

// Principal is the root middleware of /api (spec §5.8.2). It replaces
// httpx.RequireOrigin there and runs after requester.Headers.
//
// Without a Bearer Authorization header the request is handled exactly as
// before: a request that changes data must carry Origin == baseURL (403
// bad_origin), and the session cookie is read later by RequireUser.
//
// With a Bearer header the cookie is never read: the Cookie header is
// removed, so no code downstream can fall back to a session. The value must
// pass the token format and checksum before any lookup, then resolve to a
// live token (401 invalid_token / token_expired). invalid_token answers are
// limited per client IP (a limited IP gets 429 without a lookup), live
// tokens per token and per user (429 + Retry-After). A read token may only
// GET/HEAD (403 token_read_only). The Origin check is skipped only here, after
// the token proved valid. The owner is placed in the context with role member
// and its Token grant; RequireUser then binds the request to the token route
// table. Neither the header nor the token is ever logged.
func Principal(tokens TokenLookup, baseURL string, trusted []netip.Prefix) func(http.Handler) http.Handler {
	origin := httpx.RequireOrigin(baseURL)
	invalidPerIP := httpx.NewRateLimiter(InvalidTokenPerMinutePerIP)
	perToken := httpx.NewRateLimiter(TokenRequestsPerMinute)
	perUser := httpx.NewRateLimiter(UserTokenRequestsPerMinute)
	return func(next http.Handler) http.Handler {
		sessionPath := origin(next)
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			raw, ok := bearerToken(r.Header.Get("Authorization"))
			if !ok {
				sessionPath.ServeHTTP(w, r)
				return
			}
			r.Header.Del("Cookie") // never mixed with a session, whatever happens next
			ip := httpx.ClientIP(r, trusted)
			if limited, wait := invalidPerIP.Exceeded(ip); limited {
				writeRateLimited(w, wait)
				return
			}
			refuse := func() {
				if ok, wait := invalidPerIP.Reserve(ip); !ok {
					writeRateLimited(w, wait)
					return
				}
				httpx.WriteError(w, errInvalidToken())
			}
			if !token.ValidAPI(raw) {
				refuse()
				return
			}
			u, err := tokens.LookupToken(r.Context(), raw)
			switch {
			case errors.Is(err, ErrTokenInvalid):
				refuse()
				return
			case errors.Is(err, ErrTokenExpired):
				httpx.WriteError(w, errTokenExpired())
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
			next.ServeHTTP(w, r.WithContext(WithUser(r.Context(), u)))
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
