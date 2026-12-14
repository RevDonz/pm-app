// Package projects implements projects, default statuses, labels, membership,
// private-project access and the board snapshot.
package projects

import (
	"context"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/access"
	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/mutation"
)

// notFoundErr is access.ErrProjectNotFound: one constructor, so every
// project 404 (hidden and missing alike) is byte-identical.
var notFoundErr = access.ErrProjectNotFound

func internalErr() *httpx.Error {
	return &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"}
}

// CanView reports whether the principal may read the project: its owner may
// see it (public, or in project_members; admins get no bypass for private
// projects) and, for a per-project token, the token covers it. A missing
// project is not viewable. Code without a request principal passes a session
// principal, auth.User{ID: userID}.
func CanView(ctx context.Context, q *dbq.Queries, principal auth.User, projectID uuid.UUID) (bool, error) {
	return access.CanView(ctx, q, principal, projectID)
}

// Require returns nil when the principal may read the project, 404
// project_not_found when its owner cannot see it or it does not exist (so
// private projects do not leak their existence), 403 token_project_forbidden
// when a per-project token does not cover it, 500 on DB error (access.Check).
func Require(ctx context.Context, q *dbq.Queries, user auth.User, projectID uuid.UUID) *httpx.Error {
	return access.Check(ctx, q, user, projectID)
}

// RefuseSystemToken answers 403 system_project to a token on a project-level
// read of the system project: a session reads it for the general pages, a
// token only through the page routes (it is not a project of the API).
func RefuseSystemToken(user auth.User, projectID uuid.UUID) *httpx.Error {
	if user.Token != nil && projectID == SystemID {
		return mutation.ErrSystemProject()
	}
	return nil
}

// RequireWrite forwards to mutation.RequireWrite (kept for the importer and
// the callers in this package).
func RequireWrite(ctx context.Context, tx pgx.Tx, user auth.User, projectID uuid.UUID) *httpx.Error {
	return mutation.RequireWrite(ctx, tx, user, projectID)
}

// ViewersAmong returns the subset of userIDs that may view the project, by the
// same rule as CanView, in one query. A missing project yields none.
func ViewersAmong(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, userIDs []uuid.UUID) ([]uuid.UUID, error) {
	return q.FilterProjectViewers(ctx, dbq.FilterProjectViewersParams{ProjectID: projectID, UserIds: userIDs})
}
