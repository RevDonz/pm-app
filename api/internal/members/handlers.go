// Package members implements invites, password reset, user administration and
// per-user preferences.
package members

import (
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"strings"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/httpx"
	"pmapp/internal/mail"
)

const (
	maxEmailLen      = 254
	maxNameLen       = 100
	resetsPerMinute  = 5 // per IP
	maxTokenLen      = 128
	inviteInvalidMsg = "Undangan tidak berlaku atau sudah kedaluwarsa"
)

// Disconnector drops a user's live connections (the realtime hub and, through
// collab.Fanout, collab). It must not block: it runs right after the commit.
type Disconnector interface{ DisconnectUser(userID uuid.UUID) }

type Handlers struct {
	pool         *pgxpool.Pool
	sessions     *auth.Sessions
	mail         *mail.Renderer
	disconnector Disconnector // nil means no-op
	baseURL      string
	trusted      []netip.Prefix
	resetLimiter *httpx.RateLimiter
	// webhooksChanged runs after the commit of a reset that paused webhooks
	// (nil: no-op); the server wires the webhook notifier.
	webhooksChanged func()
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, renderer *mail.Renderer, disc Disconnector, baseURL string, trusted []netip.Prefix) *Handlers {
	return &Handlers{
		pool: pool, sessions: sessions, mail: renderer, disconnector: disc,
		baseURL: strings.TrimRight(baseURL, "/"), trusted: trusted,
		resetLimiter: httpx.NewRateLimiter(resetsPerMinute),
	}
}

// WithWebhooksChanged sets the hook a password reset calls after its commit.
func (h *Handlers) WithWebhooksChanged(f func()) *Handlers {
	h.webhooksChanged = f
	return h
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	// Public (no session): closed to API tokens.
	r.Group(func(r chi.Router) {
		r.Use(auth.NoToken)
		r.Get("/invites/{token}", h.getInvite)
		r.Post("/invites/{token}/accept", h.acceptInvite)
		r.Post("/auth/password-reset", h.requestReset)
		r.Post("/auth/password-reset/{token}", h.consumeReset)
	})

	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/users", h.listUsers)
		r.Patch("/me", h.patchMe)
		r.Group(func(r chi.Router) {
			r.Use(auth.RequireAdmin)
			r.Post("/invites", h.createInvite)
			r.Delete("/users/{id}", h.deactivateUser)
			r.Patch("/users/{id}", h.changeRole)
		})
	})
}

func apiErr(status int, code, msg string) *httpx.Error {
	return &httpx.Error{Status: status, Code: code, Message: msg}
}

func internalErr() *httpx.Error {
	return apiErr(http.StatusInternalServerError, "internal", "Terjadi kesalahan pada server")
}

func busyErr() *httpx.Error {
	return apiErr(http.StatusServiceUnavailable, "server_busy", "Server sedang sibuk, coba lagi")
}

func passwordTooShort() *httpx.Error {
	return apiErr(http.StatusUnprocessableEntity, "password_too_short", "Password minimal 8 karakter")
}

func invalidName() *httpx.Error {
	return apiErr(http.StatusUnprocessableEntity, "invalid_name", "Nama harus 1 sampai 100 karakter")
}

// cleanName trims name and reports whether it is 1..100 characters.
func cleanName(name string) (string, bool) {
	name = strings.TrimSpace(name)
	n := utf8.RuneCountInString(name)
	return name, n >= 1 && n <= maxNameLen
}

// hashErr maps a password hashing failure to an API error.
func hashErr(op string, err error) *httpx.Error {
	if errors.Is(err, auth.ErrBusy) {
		return busyErr()
	}
	slog.Error(op+": hash password failed", "err", err)
	return internalErr()
}

// tokenParam returns the {token} URL parameter, or "" when it is implausibly long.
func tokenParam(r *http.Request) string {
	t := chi.URLParam(r, "token")
	if len(t) > maxTokenLen {
		return ""
	}
	return t
}
