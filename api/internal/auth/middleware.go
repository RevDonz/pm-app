package auth

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"pmapp/internal/httpx"
)

type userKey struct{}

// UserFrom returns the authenticated user placed by RequireUser.
func UserFrom(ctx context.Context) (User, bool) {
	u, ok := ctx.Value(userKey{}).(User)
	return u, ok
}

// WithUser returns ctx carrying u. Handlers' tests and websocket upgrades use it.
func WithUser(ctx context.Context, u User) context.Context {
	return context.WithValue(ctx, userKey{}, u)
}

func unauthenticated() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnauthorized, Code: "unauthenticated", Message: "Silakan masuk terlebih dahulu"}
}

func internalError() *httpx.Error {
	return &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"}
}

// RequireUser authenticates a route group. A token principal (placed by
// Principal) is bound to the token route table: chi's matched route pattern
// plus method must be in s's TokenPolicy (else 403 token_not_allowed) with a
// scope the token has (else 403 token_read_only). A request made InProcess is
// bound to the table it carries instead. Chi runs group middleware
// after the route matched, so the pattern is complete here. Any other request
// resolves the pm_session cookie and is rejected with 401 when it is not
// valid; a user already in the context without a token grant is ignored.
func RequireUser(s *Sessions) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if u, ok := UserFrom(r.Context()); ok && u.Token != nil {
				policy := s.tokenPolicy
				if in, ok := inProcessFrom(r.Context()); ok {
					policy = in.policy
				}
				if e := policy.authorize(u.Token, r); e != nil {
					httpx.WriteError(w, e)
					return
				}
				next.ServeHTTP(w, r)
				return
			}
			c, err := r.Cookie(CookieName)
			if err != nil {
				httpx.WriteError(w, unauthenticated())
				return
			}
			u, sid, slid, err := s.LookupSession(r.Context(), c.Value)
			if errors.Is(err, ErrUnauthenticated) {
				httpx.WriteError(w, unauthenticated())
				return
			}
			if err != nil {
				slog.Error("session lookup failed", "err", err)
				httpx.WriteError(w, internalError())
				return
			}
			if slid {
				s.SetCookie(w, c.Value, int(sessionTTL.Seconds())) // keep the cookie as fresh as the DB row
			}
			u.SessionID = sid // P8: the session this request authenticated with
			next.ServeHTTP(w, r.WithContext(WithUser(r.Context(), u)))
		})
	}
}

// RequireAdmin must run after RequireUser. A token principal is refused with
// 403 token_not_allowed, even when its owner is an admin.
func RequireAdmin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, ok := UserFrom(r.Context())
		if !ok {
			httpx.WriteError(w, unauthenticated())
			return
		}
		if u.Token != nil { // second layer: admin routes are never in the token table
			httpx.WriteError(w, TokenNotAllowed(""))
			return
		}
		if u.Role != "admin" {
			httpx.WriteError(w, &httpx.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Anda tidak punya akses"})
			return
		}
		next.ServeHTTP(w, r)
	})
}
