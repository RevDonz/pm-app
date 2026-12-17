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
)

var errInviteInvalid = apiErr(http.StatusNotFound, "invite_invalid", inviteInvalidMsg)

func (h *Handlers) createInvite(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Email string `json:"email"`
		Role  string `json:"role"`
	}
	if e := httpx.DecodeJSON(r, &in); e != nil {
		httpx.WriteError(w, e)
		return
	}
	email := strings.ToLower(strings.TrimSpace(in.Email))
	if len(email) > maxEmailLen || !auth.ValidEmail(email) {
		httpx.WriteError(w, apiErr(http.StatusUnprocessableEntity, "invalid_email", "Format email tidak valid"))
		return
	}
	if in.Role != "admin" && in.Role != "member" {
		httpx.WriteError(w, apiErr(http.StatusUnprocessableEntity, "invalid_role", "Role harus admin atau member"))
		return
	}
	admin, _ := auth.UserFrom(r.Context())
	err := db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		// RequireAdmin ran before the tx: re-check under the admin-set lock so an
		// invite cannot outlive a demotion or deactivation that committed meanwhile
		// (those expire the actor's invites under the same lock).
		if err := q.LockAdminSet(ctx, lockAdminSet); err != nil {
			return err
		}
		if e := requireActiveAdmin(ctx, tx, admin.ID); e != nil {
			return e
		}
		if taken, err := q.UserEmailExists(ctx, email); err != nil {
			return err
		} else if taken {
			return errEmailTaken
		}
		// Only the newest link may work.
		if err := q.ExpirePendingInvites(ctx, email); err != nil {
			return err
		}
		id, err := uuid.NewV7()
		if err != nil {
			return err
		}
		raw, hash := token.New()
		if err := q.CreateInvite(ctx, dbq.CreateInviteParams{ID: id, Email: email, Role: in.Role, TokenHash: hash, InvitedBy: admin.ID}); err != nil {
			return err
		}
		if err := audit.Log(ctx, tx, audit.Event{Action: "member.invite_created", ActorID: admin.ID, TargetType: "invite", TargetID: id,
			Data: map[string]any{"email": email, "role": in.Role}}); err != nil {
			return err
		}
		return mail.Enqueue(ctx, tx, h.mail, mail.Message{
			Kind: "invite", To: email, DedupeKey: "invite:" + id.String(),
			Data: mail.InviteData{Link: h.baseURL + "/invite/" + raw},
		})
	})
	var ae *httpx.Error
	switch {
	case errors.As(err, &ae):
		httpx.WriteError(w, ae)
	case err != nil:
		slog.Error("create invite failed", "err", err)
		httpx.WriteError(w, internalErr())
	default:
		httpx.WriteJSON(w, http.StatusCreated, map[string]string{"email": email, "role": in.Role})
	}
}

var errEmailTaken = apiErr(http.StatusConflict, "email_taken", "Email sudah terdaftar")

func (h *Handlers) getInvite(w http.ResponseWriter, r *http.Request) {
	raw := tokenParam(r)
	inv, err := dbq.New(h.pool).GetPendingInvite(r.Context(), token.Hash(raw))
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, errInviteInvalid)
		return
	}
	if err != nil {
		slog.Error("get invite failed", "err", err)
		httpx.WriteError(w, internalErr())
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"email": inv.Email})
}

func (h *Handlers) acceptInvite(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name     string `json:"name"`
		Password string `json:"password"`
	}
	if e := httpx.DecodeJSON(r, &in); e != nil {
		httpx.WriteError(w, e)
		return
	}
	name, ok := cleanName(in.Name)
	if !ok {
		httpx.WriteError(w, invalidName())
		return
	}
	if !auth.ValidPassword(in.Password) {
		httpx.WriteError(w, passwordTooShort())
		return
	}
	tokHash := token.Hash(tokenParam(r))
	// Cheap early exit so garbage tokens never cost an argon2 run.
	if _, err := dbq.New(h.pool).GetPendingInvite(r.Context(), tokHash); errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, errInviteInvalid)
		return
	} else if err != nil {
		slog.Error("accept invite: lookup failed", "err", err)
		httpx.WriteError(w, internalErr())
		return
	}
	pwHash, err := auth.HashPasswordCtx(r.Context(), in.Password)
	if err != nil {
		httpx.WriteError(w, hashErr("accept invite", err))
		return
	}

	var user auth.User
	var rawSession string
	err = db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		// The consume is the gate: concurrent accepts of one token serialise on the row lock
		// and all but one see zero rows.
		inv, err := q.ConsumeInvite(ctx, tokHash)
		if errors.Is(err, pgx.ErrNoRows) {
			return errInviteInvalid
		}
		if err != nil {
			return err
		}
		newID, err := auth.CreateUser(ctx, tx, auth.NewUser{Email: inv.Email, Name: name, PasswordHash: pwHash, Role: inv.Role})
		if err != nil {
			return err
		}
		if err := audit.Log(ctx, tx, audit.Event{Action: "member.invite_accepted", ActorID: newID, TargetType: "user", TargetID: newID,
			Data: map[string]any{"email": inv.Email, "role": inv.Role}}); err != nil {
			return err
		}
		row, err := q.GetUserByEmail(ctx, inv.Email)
		if err != nil {
			return err
		}
		user = auth.User{ID: row.ID, Email: row.Email, Name: row.Name, Handle: row.Handle, Role: row.Role,
			AvatarColor: row.AvatarColor, Theme: row.Theme, EmailNotifications: auth.LegacyEmailFlag(row.EmailNotifyKinds),
			EmailNotifyKinds: auth.NonNilKinds(row.EmailNotifyKinds)}
		sid, err := uuid.NewV7()
		if err != nil {
			return err
		}
		var sessHash []byte
		rawSession, sessHash = token.New()
		return q.CreateSession(ctx, dbq.CreateSessionParams{ID: sid, UserID: user.ID, TokenHash: sessHash})
	})
	switch {
	case errors.Is(err, errInviteInvalid):
		httpx.WriteError(w, errInviteInvalid)
	case errors.Is(err, auth.ErrEmailTaken):
		httpx.WriteError(w, errEmailTaken)
	case err != nil:
		slog.Error("accept invite failed", "err", err)
		httpx.WriteError(w, internalErr())
	default:
		h.sessions.SetCookie(w, rawSession, auth.SessionMaxAge)
		httpx.WriteJSON(w, http.StatusCreated, map[string]any{"user": user})
	}
}
