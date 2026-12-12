package access

import (
	"context"
	"log/slog"
	"net/http"
	"slices"

	"github.com/google/uuid"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

// ErrProjectNotFound is 404 project_not_found: the one answer for a missing
// project and for a project hidden from the principal's owner, byte for byte.
func ErrProjectNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "project_not_found", Message: "Proyek tidak ditemukan"}
}

func internalErr() *httpx.Error {
	return &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"}
}

// Check authorises principal p to read project projectID, in the order of
// spec §5.8.4 (the middleware already did step 1):
//
//	(2) the owner may view the project (public, or a member; admins get no
//	    bypass) — else 404 project_not_found, the same as a missing project;
//	(3) a per-project token covers it — else 403 token_project_forbidden
//	    (the owner can see the project, so nothing leaks).
//
// A database error is 500 (logged without the principal). Role and scope
// (step 4) are the handler's.
func Check(ctx context.Context, q *dbq.Queries, p auth.User, projectID uuid.UUID) *httpx.Error {
	refused, err := CheckErr(ctx, q, p, projectID)
	if err != nil {
		slog.Error("access: visibility check", "project_id", projectID, "err", err)
		return internalErr()
	}
	return refused
}

// CheckErr is Check for a caller that maps and logs database errors itself
// (analytics: a statement timeout is its 503, a client that went away is not
// an error): the refusal (404, 403 or nil), or the database error, unlogged.
func CheckErr(ctx context.Context, q *dbq.Queries, p auth.User, projectID uuid.UUID) (refused *httpx.Error, err error) {
	ok, err := q.CanViewProject(ctx, dbq.CanViewProjectParams{ProjectID: projectID, UserID: p.ID})
	if err != nil {
		return nil, err
	}
	if !ok {
		return ErrProjectNotFound(), nil
	}
	if !covers(p, projectID) {
		return auth.ErrTokenProjectForbidden(), nil
	}
	return nil, nil
}

// CanView reports whether p may read the project: its owner may view it and,
// for a per-project token, the token covers it. A missing project is not
// viewable.
func CanView(ctx context.Context, q *dbq.Queries, p auth.User, projectID uuid.UUID) (bool, error) {
	ok, err := q.CanViewProject(ctx, dbq.CanViewProjectParams{ProjectID: projectID, UserID: p.ID})
	if err != nil || !ok {
		return false, err
	}
	return covers(p, projectID), nil
}

// covers reports whether p's token (if any) reaches projectID. A session, and
// an all-projects token, reach every project their owner sees. The grant's
// project list is the one read with the token in this request.
func covers(p auth.User, projectID uuid.UUID) bool {
	return p.Token == nil || p.Token.AllProjects || slices.Contains(p.Token.ProjectIDs, projectID)
}
