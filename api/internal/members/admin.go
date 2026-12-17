package members

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/webhooks"
)

// Errors returned by the admin CLI helpers (`api admin reset-password`,
// `api admin reactivate`), the account-recovery path when no admin can log in.
var (
	ErrUserNotFound     = errors.New("no user with that email")
	ErrUserDeactivated  = errors.New("user is deactivated: run `api admin reactivate --email ...` first")
	ErrPasswordTooShort = errors.New("password must be at least 8 characters")
)

// CLILabel is the actor label of the operator commands (`api admin ...`): they
// run on the server with no user logged in.
const CLILabel = "admin CLI"

func userByEmail(ctx context.Context, q *dbq.Queries, email string) (dbq.GetUserByEmailAnyRow, error) {
	u, err := q.GetUserByEmailAny(ctx, strings.ToLower(strings.TrimSpace(email)))
	if errors.Is(err, pgx.ErrNoRows) {
		return u, ErrUserNotFound
	}
	return u, err
}

// AdminResetPassword sets an active user's password and revokes all their
// sessions (with their collab grants), API tokens and pending reset links;
// their webhooks are paused. Open WebSockets close at their next session
// re-check, collab connections at collab's (60 s): the CLI runs outside the
// api process and cannot push.
func AdminResetPassword(ctx context.Context, pool *pgxpool.Pool, email, password string) error {
	if !auth.ValidPassword(password) {
		return ErrPasswordTooShort
	}
	hash, err := auth.HashPasswordCtx(ctx, password)
	if err != nil {
		return err
	}
	return db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		u, err := userByEmail(ctx, q, email)
		if err != nil {
			return err
		}
		if u.Deactivated {
			return ErrUserDeactivated
		}
		if _, err := q.SetUserPassword(ctx, dbq.SetUserPasswordParams{ID: u.ID, PasswordHash: hash}); err != nil {
			return err
		}
		if err := q.ExpireUnusedResets(ctx, u.ID); err != nil {
			return err
		}
		if err := auth.NewSessions(pool).RevokeAllForUser(ctx, tx, u.ID, auth.RevokedPassword); err != nil {
			return err
		}
		if err := audit.LogIfAvailable(ctx, tx, audit.Event{Action: "auth.password_changed", ActorLabel: CLILabel, TargetType: "user", TargetID: u.ID,
			Data: map[string]any{"source": "cli"}}); err != nil {
			return err
		}
		return webhooks.PauseForReset(ctx, tx, u.ID)
	})
}

// Reactivate clears a user's deactivation. It reports false when the user
// was already active (nothing changes then). Project memberships were kept
// while deactivated. API tokens still active, because the Fase 2 image
// deactivated the user without knowing about them, are revoked: they must
// not come back to life with the account (G72). Webhooks of the user still
// active or failing are paused for the same reason.
func Reactivate(ctx context.Context, pool *pgxpool.Pool, email string) (bool, error) {
	var changed bool
	err := db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		u, err := userByEmail(ctx, q, email)
		if err != nil {
			return err
		}
		n, err := q.ReactivateUser(ctx, u.ID)
		if err != nil || n == 0 {
			return err
		}
		changed = true
		if err := auth.NewSessions(pool).RevokeAllForUser(ctx, tx, u.ID, auth.RevokedDeactivated); err != nil {
			return err
		}
		if err := audit.LogIfAvailable(ctx, tx, audit.Event{Action: "member.reactivated", ActorLabel: CLILabel, TargetType: "user", TargetID: u.ID,
			Data: map[string]any{"source": "cli"}}); err != nil {
			return err
		}
		return webhooks.PauseForReset(ctx, tx, u.ID)
	})
	return changed, err
}
