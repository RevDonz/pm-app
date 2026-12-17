package auth

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/audit"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

const (
	loginsPerMinute      = 10 // per IP+email
	loginsPerMinutePerIP = 30 // per IP, any email
	maxEmailLen          = 254
	logoutTimeout        = 5 * time.Second
)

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
	pool        *pgxpool.Pool
	sessions    *Sessions
	pairLimiter *httpx.RateLimiter // per IP+email
	ipLimiter   *httpx.RateLimiter // per IP across all emails
	noteLimiter *httpx.RateLimiter // one audit row per IP and minute for "rate limited"
	trusted     []netip.Prefix
	disconnect  SessionDisconnector
}

// SessionDisconnector closes the live connections of one session (websockets
// and, through collab.Fanout, its collab connections). It must not block: the
// logout request calls it.
type SessionDisconnector interface{ DisconnectSession(sessionID uuid.UUID) }

// WithSessionDisconnector makes logout close the logged-out session's sockets.
func (h *Handlers) WithSessionDisconnector(d SessionDisconnector) *Handlers {
	h.disconnect = d
	return h
}

func NewHandlers(pool *pgxpool.Pool, sessions *Sessions, trusted []netip.Prefix) *Handlers {
	dummyHash() // warm up outside the request path
	return &Handlers{pool: pool, sessions: sessions, pairLimiter: httpx.NewRateLimiter(loginsPerMinute), ipLimiter: httpx.NewRateLimiter(loginsPerMinutePerIP), noteLimiter: httpx.NewRateLimiter(1), trusted: trusted}
}

// Mount registers POST /auth/login, POST /auth/logout and GET /me on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	// Public (no session): closed to API tokens, so they never run without
	// the Origin check.
	r.With(NoToken).Post("/auth/login", h.login)
	r.With(NoToken).Post("/auth/logout", h.logout)
	r.With(RequireUser(h.sessions)).Get("/me", h.me)
}

func serverBusy() *httpx.Error {
	return &httpx.Error{Status: http.StatusServiceUnavailable, Code: "server_busy", Message: "Server sedang sibuk, coba lagi"}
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
	if len(email) > maxEmailLen { // keeps rate-limit keys bounded
		h.auditFailed(r, email, "bad_email", uuid.Nil)
		httpx.WriteError(w, invalidCredentials())
		return
	}
	ip := httpx.ClientIP(r, h.trusted)
	if !h.ipLimiter.Allow(ip) || !h.pairLimiter.Allow(ip+"|"+email) {
		if h.noteLimiter.Allow(httpx.RateKey(ip)) { // a flood must not become a flood of rows
			h.auditFailed(r, email, "rate_limited", uuid.Nil)
		}
		httpx.WriteError(w, &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "Terlalu banyak percobaan. Coba lagi sebentar lagi."})
		return
	}
	row, err := dbq.New(h.pool).GetUserByEmail(r.Context(), email)
	if errors.Is(err, pgx.ErrNoRows) {
		if _, err := VerifyPasswordCtx(r.Context(), dummyHash(), in.Password); errors.Is(err, ErrBusy) {
			httpx.WriteError(w, serverBusy())
			return
		}
		h.auditFailed(r, email, "unknown_user", uuid.Nil)
		httpx.WriteError(w, invalidCredentials())
		return
	}
	if err != nil {
		slog.Error("login: user lookup failed", "err", err)
		httpx.WriteError(w, internalError())
		return
	}
	ok, verr := VerifyPasswordCtx(r.Context(), row.PasswordHash, in.Password)
	if errors.Is(verr, ErrBusy) {
		httpx.WriteError(w, serverBusy())
		return
	}
	if verr != nil {
		slog.Error("login: stored hash unreadable", "user_id", row.ID, "err", verr)
	}
	if !ok || row.DeactivatedAt.Valid {
		reason := "bad_password"
		if ok {
			reason = "deactivated"
		}
		h.auditFailed(r, email, reason, row.ID)
		httpx.WriteError(w, invalidCredentials())
		return
	}
	var raw string
	err = db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		if raw, err = h.sessions.CreateTx(ctx, tx, row.ID); err != nil {
			return err
		}
		return audit.Log(ctx, tx, audit.Event{Action: "auth.login_ok", ActorID: row.ID, IP: ip, TargetType: "user", TargetID: row.ID})
	})
	if err != nil {
		slog.Error("login: create session failed", "err", err)
		httpx.WriteError(w, internalError())
		return
	}
	h.sessions.SetCookie(w, raw, int(sessionTTL.Seconds()))
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"user": User{
		ID: row.ID, Email: row.Email, Name: row.Name, Handle: row.Handle, Role: row.Role,
		AvatarColor: row.AvatarColor, Theme: row.Theme, EmailNotifications: LegacyEmailFlag(row.EmailNotifyKinds), EmailNotifyKinds: nonNil(row.EmailNotifyKinds),
	}})
}

// auditFailed records a refused sign-in: the email that was tried (only when it
// is an address, so a password typed into the wrong box is never stored), the
// reason and the client IP, never the password.
func (h *Handlers) auditFailed(r *http.Request, email, reason string, user uuid.UUID) {
	if !ValidEmail(email) {
		email = "(bukan email)"
	}
	err := audit.LogPool(r.Context(), h.pool, audit.Event{
		Action: "auth.login_failed", ActorLabel: email, IP: httpx.ClientIP(r, h.trusted),
		TargetType: "user", TargetID: user, Data: map[string]any{"email": email, "reason": reason},
	})
	if err != nil {
		slog.Error("audit: login_failed not written", "err", err)
	}
}

func (h *Handlers) logout(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(CookieName); err == nil {
		// Not bound to the request: closing the tab must not undo a logout.
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), logoutTimeout)
		defer cancel()
		id, err := h.sessions.RevokeAudited(ctx, c.Value, httpx.ClientIP(r, h.trusted))
		if err != nil {
			slog.Error("logout: revoke failed", "err", err)
		} else if id != uuid.Nil && h.disconnect != nil {
			h.disconnect.DisconnectSession(id)
		}
	}
	h.sessions.SetCookie(w, "", -1)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handlers) me(w http.ResponseWriter, r *http.Request) {
	u, _ := UserFrom(r.Context())
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"user": u})
}
