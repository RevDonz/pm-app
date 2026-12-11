package members

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

func (h *Handlers) listUsers(w http.ResponseWriter, r *http.Request) {
	rows, err := dbq.New(h.pool).ListActiveUsers(r.Context())
	if err != nil {
		slog.Error("list users failed", "err", err)
		httpx.WriteError(w, internalErr())
		return
	}
	if rows == nil {
		rows = []dbq.ListActiveUsersRow{}
	}
	httpx.WriteJSON(w, http.StatusOK, rows)
}

func (h *Handlers) deactivateUser(w http.ResponseWriter, r *http.Request) {
	notFound := apiErr(http.StatusNotFound, "user_not_found", "Pengguna tidak ditemukan")
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, notFound)
		return
	}
	me, _ := auth.UserFrom(r.Context())
	if id == me.ID {
		httpx.WriteError(w, apiErr(http.StatusUnprocessableEntity, "cannot_deactivate_self", "Anda tidak bisa menonaktifkan akun sendiri"))
		return
	}
	err = db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		if e := guardLastPrivateMember(ctx, tx, id); e != nil {
			return e
		}
		n, err := dbq.New(tx).DeactivateUser(ctx, id)
		if err != nil {
			return err
		}
		if n == 0 {
			return notFound
		}
		if err := h.sessions.RevokeAllForUser(ctx, tx, id); err != nil {
			return err
		}
		// Pending invites from a deactivated admin must not stay usable.
		if err := dbq.New(tx).ExpireInvitesBy(ctx, id); err != nil {
			return err
		}
		if h.disconnector != nil {
			db.OnCommit(ctx, func() { h.disconnector.DisconnectUser(id) })
		}
		return nil
	})
	var ae *httpx.Error
	switch {
	case errors.As(err, &ae):
		httpx.WriteError(w, ae)
	case err != nil:
		slog.Error("deactivate user failed", "err", err)
		httpx.WriteError(w, internalErr())
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// guardLastPrivateMember refuses to deactivate the only active member of a
// private project: nobody (not even an admin) could reach it afterwards. The
// project rows are locked first, like every member change, so two concurrent
// deactivations or a removal cannot both pass the check.
func guardLastPrivateMember(ctx context.Context, tx pgx.Tx, userID uuid.UUID) error {
	q := dbq.New(tx)
	ids, err := q.LockPrivateProjectsOfUser(ctx, userID)
	if err != nil || len(ids) == 0 {
		return err
	}
	names, err := q.PrivateProjectsSolelyHeldBy(ctx, dbq.PrivateProjectsSolelyHeldByParams{ProjectIds: ids, UserID: userID})
	if err != nil || len(names) == 0 {
		return err
	}
	return apiErr(http.StatusConflict, "last_private_member",
		"Pengguna ini satu-satunya anggota aktif di proyek privat: "+strings.Join(names, ", ")+". Tambahkan anggota lain dulu.")
}

// EmailKinds are the notification kinds a user can get email for, in canonical
// storage order. DefaultEmailKinds is what "email on" means for the legacy flag.
var (
	EmailKinds        = []string{"assigned", "mentioned", "commented", "requester_replied", "status_changed"}
	DefaultEmailKinds = []string{"assigned", "mentioned", "requester_replied"}
)

// normalizeEmailKinds drops duplicates, orders canonically and rejects unknown
// kinds. The result is never nil.
func normalizeEmailKinds(in []string) ([]string, bool) {
	for _, k := range in {
		if !slices.Contains(EmailKinds, k) {
			return nil, false
		}
	}
	out := []string{}
	for _, k := range EmailKinds {
		if slices.Contains(in, k) {
			out = append(out, k)
		}
	}
	return out, true
}

func (h *Handlers) patchMe(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name               *string   `json:"name"`
		Theme              *string   `json:"theme"`
		EmailNotifications *bool     `json:"email_notifications"` // legacy alias
		EmailNotifyKinds   *[]string `json:"email_notify_kinds"`
	}
	if e := httpx.DecodeJSON(r, &in); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if in.Name != nil {
		name, ok := cleanName(*in.Name)
		if !ok {
			httpx.WriteError(w, invalidName())
			return
		}
		in.Name = &name
	}
	if in.Theme != nil {
		switch *in.Theme {
		case "light", "dark", "system":
		default:
			httpx.WriteError(w, apiErr(http.StatusUnprocessableEntity, "invalid_theme", "Tema harus light, dark, atau system"))
			return
		}
	}
	var kinds []string // nil = leave unchanged
	switch {
	case in.EmailNotifyKinds != nil:
		var ok bool
		if kinds, ok = normalizeEmailKinds(*in.EmailNotifyKinds); !ok {
			httpx.WriteError(w, apiErr(http.StatusUnprocessableEntity, "invalid_email_notify_kinds", "Jenis notifikasi email tidak dikenal"))
			return
		}
	case in.EmailNotifications != nil:
		kinds = []string{}
		if *in.EmailNotifications {
			kinds = slices.Clone(DefaultEmailKinds)
		}
	}
	me, _ := auth.UserFrom(r.Context())
	row, err := dbq.New(h.pool).UpdateMyPreferences(r.Context(), dbq.UpdateMyPreferencesParams{
		ID: me.ID, Name: in.Name, Theme: in.Theme, EmailNotifyKinds: kinds,
	})
	if err != nil {
		slog.Error("patch me failed", "err", err)
		httpx.WriteError(w, internalErr())
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"user": auth.User{
		ID: row.ID, Email: row.Email, Name: row.Name, Handle: row.Handle, Role: row.Role,
		AvatarColor: row.AvatarColor, Theme: row.Theme, EmailNotifications: row.EmailNotifications, EmailNotifyKinds: auth.NonNilKinds(row.EmailNotifyKinds),
	}})
}
