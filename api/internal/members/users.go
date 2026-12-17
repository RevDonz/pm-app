package members

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/audit"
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
		// Lock order: private projects (above), then the admin set.
		if e := guardLastAdmin(ctx, tx, id); e != nil {
			return e
		}
		if e := requireActiveAdmin(ctx, tx, me.ID); e != nil {
			return e
		}
		n, err := dbq.New(tx).DeactivateUser(ctx, id)
		if err != nil {
			return err
		}
		if n == 0 {
			return notFound
		}
		if err := h.sessions.RevokeAllForUser(ctx, tx, id, auth.RevokedDeactivated); err != nil {
			return err
		}
		// Pending invites from a deactivated admin must not stay usable.
		if err := dbq.New(tx).ExpireInvitesBy(ctx, id); err != nil {
			return err
		}
		if err := audit.Log(ctx, tx, audit.Event{Action: "member.deactivated", ActorID: me.ID, TargetType: "user", TargetID: id}); err != nil {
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
// deactivations or a removal cannot both pass the check. The 409 gives the
// number of such projects, never their names: the acting admin is not an
// active member of any of them (else the user would not be the only one),
// and a private project's name is not shown to a non-member (product ruling,
// Fase 1.1 AppSec m9).
func guardLastPrivateMember(ctx context.Context, tx pgx.Tx, userID uuid.UUID) error {
	q := dbq.New(tx)
	ids, err := q.LockPrivateProjectsOfUser(ctx, userID)
	if err != nil || len(ids) == 0 {
		return err
	}
	n, err := q.CountPrivateProjectsSolelyHeldBy(ctx, dbq.CountPrivateProjectsSolelyHeldByParams{ProjectIds: ids, UserID: userID})
	if err != nil || n == 0 {
		return err
	}
	return apiErr(http.StatusConflict, "last_private_member",
		fmt.Sprintf("Pengguna ini satu-satunya anggota aktif di %d proyek privat. Tambahkan anggota lain dulu.", n))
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
		AvatarColor: row.AvatarColor, Theme: row.Theme, EmailNotifications: auth.LegacyEmailFlag(row.EmailNotifyKinds), EmailNotifyKinds: auth.NonNilKinds(row.EmailNotifyKinds),
	}})
}

// lockAdminSet is the transaction-scoped advisory-lock key that serialises
// every change to the set of active admins (role changes, deactivation) and
// invite creation, so the in-tx actor re-check is ordered against all of them.
const lockAdminSet int64 = 0x706d_0010

// requireActiveAdmin re-checks, inside the transaction and after the admin-set
// lock, that the actor is still an active admin: RequireAdmin ran before the
// tx, so a demotion committed since then must not be bypassed.
func requireActiveAdmin(ctx context.Context, tx pgx.Tx, actor uuid.UUID) error {
	u, err := dbq.New(tx).GetActiveUserRole(ctx, actor)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && u.Role != "admin") {
		return apiErr(http.StatusForbidden, "forbidden", "Anda tidak punya akses")
	}
	return err
}

func lastAdminErr() *httpx.Error {
	return apiErr(http.StatusConflict, "last_admin", "Harus ada minimal satu admin aktif.")
}

// guardLastAdmin takes the admin-set lock and refuses (409 last_admin) when
// userID is an active admin and no other active admin exists. Advisory lock,
// not FOR UPDATE on user rows: those conflict with the FK KEY SHARE locks of
// concurrent inserts and can deadlock. Call it after any project locks.
func guardLastAdmin(ctx context.Context, tx pgx.Tx, userID uuid.UUID) error {
	q := dbq.New(tx)
	if err := q.LockAdminSet(ctx, lockAdminSet); err != nil {
		return err
	}
	u, err := q.GetActiveUserRole(ctx, userID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && u.Role != "admin") {
		return nil
	}
	if err != nil {
		return err
	}
	others, err := q.CountActiveAdminsExcept(ctx, userID)
	if err != nil {
		return err
	}
	if others == 0 {
		return lastAdminErr()
	}
	return nil
}

// changeRole handles PATCH /api/users/{id} {"role": "admin"|"member"}.
func (h *Handlers) changeRole(w http.ResponseWriter, r *http.Request) {
	notFound := apiErr(http.StatusNotFound, "user_not_found", "Pengguna tidak ditemukan")
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, notFound)
		return
	}
	var in struct {
		Role string `json:"role"`
	}
	if e := httpx.DecodeJSON(r, &in); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if in.Role != "admin" && in.Role != "member" {
		httpx.WriteError(w, apiErr(http.StatusUnprocessableEntity, "invalid_role", "Peran harus admin atau member"))
		return
	}
	me, _ := auth.UserFrom(r.Context())
	var row dbq.GetActiveUserRoleRow
	var old string
	err = db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		// The admin-set lock is taken on promote and demote alike, so the actor
		// check below is ordered against every role change and deactivation.
		if in.Role == "member" {
			if e := guardLastAdmin(ctx, tx, id); e != nil {
				return e
			}
		} else if err := q.LockAdminSet(ctx, lockAdminSet); err != nil {
			return err
		}
		if e := requireActiveAdmin(ctx, tx, me.ID); e != nil {
			return e
		}
		cur, err := q.GetActiveUserRole(ctx, id)
		if errors.Is(err, pgx.ErrNoRows) {
			return notFound
		}
		if err != nil {
			return err
		}
		row, old = cur, cur.Role
		if cur.Role == in.Role {
			return nil
		}
		set, err := q.SetUserRole(ctx, dbq.SetUserRoleParams{ID: id, Role: in.Role})
		if errors.Is(err, pgx.ErrNoRows) {
			return notFound
		}
		if err != nil {
			return err
		}
		row = dbq.GetActiveUserRoleRow(set)
		if err := audit.Log(ctx, tx, audit.Event{Action: "member.role_changed", ActorID: me.ID, TargetType: "user", TargetID: id,
			Data: map[string]any{"from": cur.Role, "to": in.Role}}); err != nil {
			return err
		}
		// A demoted admin's pending invites must not stay usable (same as
		// deactivation): an admin invite would hand the role straight back.
		if cur.Role == "admin" && in.Role == "member" {
			return q.ExpireInvitesBy(ctx, id)
		}
		return nil
	})
	var ae *httpx.Error
	switch {
	case errors.As(err, &ae):
		httpx.WriteError(w, ae)
	case err != nil:
		slog.Error("change role failed", "err", err)
		httpx.WriteError(w, internalErr())
	default:
		if old != in.Role {
			slog.Info("members: role changed", "by", me.ID, "user_id", id, "from", old, "to", in.Role)
		}
		httpx.WriteJSON(w, http.StatusOK, row)
	}
}
