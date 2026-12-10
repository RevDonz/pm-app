// Package projects implements projects, default statuses, labels, membership,
// private-project access and the board snapshot.
package projects

import (
	"context"
	"errors"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

func notFoundErr() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "project_not_found", Message: "Proyek tidak ditemukan"}
}

func internalErr() *httpx.Error {
	return &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"}
}

// CanView reports whether the user may see the project: it is public, or the
// user is in project_members. Admins get no bypass for private projects. A
// missing project is not viewable.
func CanView(ctx context.Context, q *dbq.Queries, userID, projectID uuid.UUID) (bool, error) {
	return q.CanViewProject(ctx, dbq.CanViewProjectParams{ProjectID: projectID, UserID: userID})
}

// Require returns nil when user can view the project, 404 project_not_found
// when not (so private projects do not leak their existence), 500 on DB error.
func Require(ctx context.Context, q *dbq.Queries, user auth.User, projectID uuid.UUID) *httpx.Error {
	ok, err := CanView(ctx, q, user.ID, projectID)
	if err != nil {
		return internalErr()
	}
	if !ok {
		return notFoundErr()
	}
	return nil
}

// RequireWrite is Require for mutating transactions. It MUST be the first
// statement of the tx: it locks the project row (FOR NO KEY UPDATE) and only
// then checks visibility, so a concurrent privacy flip or member removal
// cannot land between the check and the write, and mutations of one project
// serialise. Lock order for all callers: the project row first, then any item
// rows. Emit's later UPDATE of the same row reuses the lock.
func RequireWrite(ctx context.Context, tx pgx.Tx, user auth.User, projectID uuid.UUID) *httpx.Error {
	q := dbq.New(tx)
	if _, err := q.LockProject(ctx, projectID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return notFoundErr()
		}
		return internalErr()
	}
	return Require(ctx, q, user, projectID)
}

// ViewersAmong returns the subset of userIDs that may view the project, by the
// same rule as CanView, in one query. A missing project yields none.
func ViewersAmong(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, userIDs []uuid.UUID) ([]uuid.UUID, error) {
	return q.FilterProjectViewers(ctx, dbq.FilterProjectViewersParams{ProjectID: projectID, UserIds: userIDs})
}
