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

// RequireUser resolves the pm_session cookie and rejects with 401 when it is not valid.
func RequireUser(s *Sessions) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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

// RequireAdmin must run after RequireUser.
func RequireAdmin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, ok := UserFrom(r.Context())
		if !ok {
			httpx.WriteError(w, unauthenticated())
			return
		}
		if u.Role != "admin" {
			httpx.WriteError(w, &httpx.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Anda tidak punya akses"})
			return
		}
		next.ServeHTTP(w, r)
	})
}
