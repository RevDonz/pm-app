// Package access decides what a principal (a session user or a personal API
// token) may read and write. It is a leaf package: projects, mutation and the
// handlers call it; it imports only auth and the generated queries.
package access

import (
	"github.com/google/uuid"

	"pmapp/internal/auth"
)

// TokenID is the token id to pass to pm_principal_project_ids (the sqlc
// param named token_id): nil for a session, the grant's id for a token. It is
// the only source of that argument; server/principal_scan_test.go rejects a
// NULL literal or any other TokenID value in the api's code, because a
// wrong NULL would turn a project-limited token into the owner's full view.
func TokenID(u auth.User) *uuid.UUID {
	if u.Token == nil {
		return nil
	}
	id := u.Token.ID
	return &id
}
