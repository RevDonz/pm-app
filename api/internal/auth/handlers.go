package auth

import (
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"strings"
	"sync"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

const loginsPerMinute = 10

// dummyHash is verified when the email does not exist, so a miss costs the same as a
// wrong password and response time does not reveal which emails are registered.
var dummyHash = sync.OnceValue(func() string {
	h, err := HashPassword("dummy-password-for-timing")
	if err != nil {
		panic(err)
	}
	return h
})

type Handlers struct {
	pool         *pgxpool.Pool
	sessions     *Sessions
	limiter      *httpx.RateLimiter
	trusted      []netip.Prefix
	cookieSecure bool
}

func NewHandlers(pool *pgxpool.Pool, sessions *Sessions, trusted []netip.Prefix, cookieSecure bool) *Handlers {
	dummyHash() // warm up outside the request path
	return &Handlers{pool: pool, sessions: sessions, limiter: httpx.NewRateLimiter(loginsPerMinute), trusted: trusted, cookieSecure: cookieSecure}
}

// Mount registers POST /auth/login, POST /auth/logout and GET /me on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Post("/auth/login", h.login)
	r.Post("/auth/logout", h.logout)
	r.With(RequireUser(h.sessions)).Get("/me", h.me)
}

func (h *Handlers) setCookie(w http.ResponseWriter, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name: CookieName, Value: value, Path: "/", MaxAge: maxAge,
		HttpOnly: true, Secure: h.cookieSecure, SameSite: http.SameSiteLaxMode,
	})
}

func invalidCredentials() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnauthorized, Code: "invalid_credentials", Message: "Email atau password salah"}
}

func (h *Handlers) login(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if e := httpx.DecodeJSON(r, &in); e != nil {
		httpx.WriteError(w, e)
		return
	}
	email := strings.ToLower(strings.TrimSpace(in.Email))
	if !h.limiter.Allow(httpx.ClientIP(r, h.trusted) + "|" + email) {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "Terlalu banyak percobaan. Coba lagi sebentar lagi."})
		return
	}
	row, err := dbq.New(h.pool).GetUserByEmail(r.Context(), email)
	if errors.Is(err, pgx.ErrNoRows) {
		_, _ = VerifyPassword(dummyHash(), in.Password)
		httpx.WriteError(w, invalidCredentials())
		return
	}
	if err != nil {
		slog.Error("login: user lookup failed", "err", err)
		httpx.WriteError(w, internalError())
		return
	}
	ok, verr := VerifyPassword(row.PasswordHash, in.Password)
	if verr != nil {
		slog.Error("login: stored hash unreadable", "user_id", row.ID, "err", verr)
	}
	if !ok || row.DeactivatedAt.Valid {
		httpx.WriteError(w, invalidCredentials())
		return
	}
	raw, err := h.sessions.Create(r.Context(), row.ID)
	if err != nil {
		slog.Error("login: create session failed", "err", err)
		httpx.WriteError(w, internalError())
		return
	}
	h.setCookie(w, raw, int(sessionTTL.Seconds()))
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"user": User{
		ID: row.ID, Email: row.Email, Name: row.Name, Handle: row.Handle, Role: row.Role,
		AvatarColor: row.AvatarColor, Theme: row.Theme, EmailNotifications: row.EmailNotifications,
	}})
}

func (h *Handlers) logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(CookieName); err == nil {
		if err := h.sessions.Revoke(r.Context(), c.Value); err != nil {
			slog.Error("logout: revoke failed", "err", err)
		}
	}
	h.setCookie(w, "", -1)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handlers) me(w http.ResponseWriter, r *http.Request) {
	u, _ := UserFrom(r.Context())
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"user": u})
}
