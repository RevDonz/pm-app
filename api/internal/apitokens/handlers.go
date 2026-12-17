package apitokens

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/mail"
)

// passwordTriesPerMinute bounds current_password checks per user, the rate
// of the login form.
const passwordTriesPerMinute = 10

// Handlers serves token management (spec §5.8.5): /me/tokens for the owner,
// /admin/tokens for admins. Session only: none of these routes is in
// server.TokenRoutes, so a token can never create, list or revoke tokens.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	renderer *mail.Renderer
	trusted  []netip.Prefix
	tries    *httpx.RateLimiter // current_password checks, keyed by user id
	now      func() time.Time
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, renderer *mail.Renderer, trusted []netip.Prefix) *Handlers {
	return &Handlers{pool: pool, sessions: sessions, renderer: renderer, trusted: trusted,
		tries: httpx.NewRateLimiter(passwordTriesPerMinute), now: time.Now}
}

// WithClock sets the clock creation and expiry use (tests).
func (h *Handlers) WithClock(now func() time.Time) *Handlers {
	h.now = now
	return h
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/me/tokens", h.listMine)
		r.Post("/me/tokens", h.createToken)
		r.Delete("/me/tokens/{id}", h.revokeMine)
		r.Group(func(r chi.Router) {
			r.Use(auth.RequireAdmin)
			r.Get("/admin/tokens", h.listAll)
			r.Delete("/admin/tokens/{id}", h.revokeAny)
		})
	})
}

type createReq struct {
	Name            string                 `json:"name"`
	Scope           string                 `json:"scope"`
	ProjectIDs      httpx.Opt[[]uuid.UUID] `json:"project_ids"` // null: all projects; required
	ExpiresInDays   int                    `json:"expires_in_days"`
	CurrentPassword string                 `json:"current_password"`
}

// fail writes err: its own *httpx.Error, else a logged 500. Nothing logged
// here contains a token or a password.
func fail(w http.ResponseWriter, op string, err error) {
	if he := asHTTP(err); he != nil {
		httpx.WriteError(w, he)
		return
	}
	slog.Error("api tokens: "+op, "err", err)
	httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
}

// createToken serves POST /me/tokens. The raw token is in this one answer
// and nowhere else.
func (h *Handlers) createToken(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	var req createReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	in, e := req.validate(httpx.ClientIP(r, h.trusted))
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	email, hash, err := h.verifyPassword(w, r, user.ID, req.CurrentPassword)
	if err != nil {
		fail(w, "verify password", err)
		return
	}
	dto, raw, err := h.create(r.Context(), user.ID, email, hash, in)
	if err != nil {
		fail(w, "create", err)
		return
	}
	slog.Info("api token created", "token_id", dto.ID, "user_id", user.ID)
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusCreated, struct {
		Token  TokenDTO `json:"token"`
		Secret string   `json:"secret"`
	}{dto, raw})
}

// verifyPassword checks pw against the user's current password_hash, at most
// passwordTriesPerMinute times a minute, and returns the very hash it
// checked together with the user's email.
func (h *Handlers) verifyPassword(w http.ResponseWriter, r *http.Request, userID uuid.UUID, pw string) (email, hash string, err error) {
	if ok, wait := h.tries.Reserve(userID.String()); !ok {
		w.Header().Set("Retry-After", strconv.Itoa(int((wait+time.Second-1)/time.Second)))
		return "", "", &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "Terlalu banyak percobaan. Coba lagi sebentar lagi."}
	}
	if pw == "" {
		return "", "", errWrongPassword()
	}
	row, err := dbq.New(h.pool).GetUserForTokenCreate(r.Context(), userID)
	if errors.Is(err, pgx.ErrNoRows) { // deactivated since the session was read
		return "", "", errWrongPassword()
	}
	if err != nil {
		return "", "", err
	}
	ok, err := auth.VerifyPasswordCtx(r.Context(), row.PasswordHash, pw)
	if errors.Is(err, auth.ErrBusy) {
		return "", "", &httpx.Error{Status: http.StatusServiceUnavailable, Code: "server_busy", Message: "Server sedang sibuk, coba lagi"}
	}
	if err != nil {
		return "", "", err
	}
	if !ok {
		return "", "", errWrongPassword()
	}
	return row.Email, row.PasswordHash, nil
}

func (h *Handlers) listMine(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	tokens, active, err := listMine(r.Context(), dbq.New(h.pool), user.ID)
	if err != nil {
		fail(w, "list", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"tokens": tokens, "active_count": active, "max": MaxActive})
}

func (h *Handlers) listAll(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	tokens, err := listAll(r.Context(), dbq.New(h.pool), user.ID)
	if err != nil {
		fail(w, "list all", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"tokens": tokens})
}

func (h *Handlers) revokeMine(w http.ResponseWriter, r *http.Request) {
	h.revoke(w, r, revokeOwn, false)
}

func (h *Handlers) revokeAny(w http.ResponseWriter, r *http.Request) {
	h.revoke(w, r, revokeAsAdmin, true)
}

func (h *Handlers) revoke(w http.ResponseWriter, r *http.Request, do func(ctx context.Context, q *dbq.Queries, actor, id uuid.UUID) (bool, error), byAdmin bool) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, errTokenNotFound())
		return
	}
	err = db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		changed, err := do(ctx, dbq.New(tx), user.ID, id)
		if err != nil || !changed {
			return err
		}
		var name string
		var owner uuid.UUID
		if err := tx.QueryRow(ctx, `SELECT name, user_id FROM api_tokens WHERE id = $1`, id).Scan(&name, &owner); err != nil {
			return err
		}
		return audit.Log(ctx, tx, audit.Event{Action: "token.revoked", ActorID: user.ID, TargetType: "token", TargetID: id,
			Data: map[string]any{"name": name, "user_id": owner, "kind": map[bool]string{true: "admin", false: "pemilik"}[byAdmin]}})
	})
	if err != nil {
		fail(w, "revoke", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
