package access_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/access"
	"pmapp/internal/auth"
)

func TestTokenIDIsNilOnlyForSessions(t *testing.T) {
	assert.Nil(t, access.TokenID(auth.User{ID: uuid.Must(uuid.NewV7()), Role: "admin"}))

	grant := &auth.TokenGrant{ID: uuid.Must(uuid.NewV7()), Scope: auth.ScopeRead}
	u := auth.User{ID: uuid.Must(uuid.NewV7()), Role: "member", Token: grant}
	id := access.TokenID(u)
	require.NotNil(t, id)
	assert.Equal(t, grant.ID, *id)
	*id = uuid.Nil
	assert.NotEqual(t, uuid.Nil, grant.ID, "the result does not alias the grant")
}
