package members

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/mail"
	"pmapp/internal/token"
	"pmapp/internal/webhooks"
)

const resetsPerAddressPerHour = 3

var errResetInvalid = apiErr(http.StatusNotFound, "reset_invalid", "Tautan atur ulang tidak berlaku atau sudah kedaluwarsa")

// requestReset always answers 202 so it cannot be used to discover which emails
// are registered. Failures after the rate limit are logged, not reported.
func (h *Handlers) requestReset(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Email string `json:"email"`
	}
	if e := httpx.DecodeJSON(r, &in); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !h.resetLimiter.Allow(httpx.ClientIP(r, h.trusted)) {
		httpx.WriteError(w, apiErr(http.StatusTooManyRequests, "rate_limited", "Terlalu banyak percobaan. Coba lagi sebentar lagi."))
		return
	}
	email := strings.ToLower(strings.TrimSpace(in.Email))
	if len(email) <= maxEmailLen && email != "" {
		if err := h.issueReset(r.Context(), email, httpx.ClientIP(r, h.trusted)); err != nil {
			slog.Error("password reset request failed", "err", err)
		}
	}
	httpx.WriteJSON(w, http.StatusAccepted, map[string]bool{"ok": true})
}

func (h *Handlers) issueReset(ctx context.Context, email, ip string) error {
	return db.WithTx(ctx, h.pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		u, err := q.GetActiveUserByEmail(ctx, email)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		// At most resetsPerAddressPerHour emails per address per hour: stops the
		// per-IP limit being sidestepped to mail-bomb one inbox. Silent, so the
		// response is identical to an unknown address.
		n, err := q.CountRecentPasswordResets(ctx, u.ID)
		if err != nil {
			return err
		}
		if n >= resetsPerAddressPerHour {
			return nil
		}
		// A newer request invalidates older unused ones.
		if err := q.ExpireUnusedResets(ctx, u.ID); err != nil {
			return err
		}
		id, err := uuid.NewV7()
		if err != nil {
			return err
		}
		raw, hash := token.New()
		if err := q.CreatePasswordReset(ctx, dbq.CreatePasswordResetParams{ID: id, UserID: u.ID, TokenHash: hash}); err != nil {
			return err
		}
		if err := audit.Log(ctx, tx, audit.Event{Action: "auth.password_reset_requested", ActorID: u.ID, IP: ip, TargetType: "user", TargetID: u.ID}); err != nil {
			return err
		}
		return mail.Enqueue(ctx, tx, h.mail, mail.Message{
			Kind: "password_reset", To: u.Email, DedupeKey: "password_reset:" + id.String(),
			Data: mail.PasswordResetData{Link: h.baseURL + "/reset-password/" + raw},
		})
	})
}

func (h *Handlers) consumeReset(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Password string `json:"password"`
	}
	if e := httpx.DecodeJSON(r, &in); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !auth.ValidPassword(in.Password) {
		httpx.WriteError(w, passwordTooShort())
		return
	}
	tokHash := token.Hash(tokenParam(r))
	// Cheap early exit so garbage tokens never cost an argon2 run.
	if _, err := dbq.New(h.pool).GetPendingPasswordReset(r.Context(), tokHash); errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, errResetInvalid)
		return
	} else if err != nil {
		slog.Error("password reset: lookup failed", "err", err)
		httpx.WriteError(w, internalErr())
		return
	}
	pwHash, err := auth.HashPasswordCtx(r.Context(), in.Password)
	if err != nil {
		httpx.WriteError(w, hashErr("password reset", err))
		return
	}
	err = db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		uid, err := q.ConsumePasswordReset(ctx, tokHash)
		if errors.Is(err, pgx.ErrNoRows) {
			return errResetInvalid
		}
		if err != nil {
			return err
		}
		n, err := q.SetUserPassword(ctx, dbq.SetUserPasswordParams{ID: uid, PasswordHash: pwHash})
		if err != nil {
			return err
		}
		if n == 0 { // user was deactivated after requesting the reset
			return errResetInvalid
		}
		if err := h.sessions.RevokeAllForUser(ctx, tx, uid, auth.RevokedPassword); err != nil {
			return err
		}
		if err := audit.Log(ctx, tx, audit.Event{Action: "auth.password_reset_done", ActorID: uid, IP: httpx.ClientIP(r, h.trusted), TargetType: "user", TargetID: uid}); err != nil {
			return err
		}
		if err := webhooks.PauseForReset(ctx, tx, uid); err != nil {
			return err
		}
		if h.webhooksChanged != nil {
			db.OnCommit(ctx, h.webhooksChanged)
		}
		if h.disconnector != nil {
			db.OnCommit(ctx, func() { h.disconnector.DisconnectUser(uid) })
		}
		return nil
	})
	switch {
	case errors.Is(err, errResetInvalid):
		httpx.WriteError(w, errResetInvalid)
	case err != nil:
		slog.Error("password reset failed", "err", err)
		httpx.WriteError(w, internalErr())
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}
