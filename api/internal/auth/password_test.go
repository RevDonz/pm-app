package auth_test

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
)

func TestHashAndVerifyPassword(t *testing.T) {
	enc, err := auth.HashPassword("rahasia123")
	require.NoError(t, err)
	assert.True(t, strings.HasPrefix(enc, "$argon2id$v=19$m=65536,t=3,p=2$"), enc)

	ok, err := auth.VerifyPassword(enc, "rahasia123")
	require.NoError(t, err)
	assert.True(t, ok)

	ok, err = auth.VerifyPassword(enc, "salah")
	require.NoError(t, err)
	assert.False(t, ok)
}

func TestHashPasswordUsesFreshSalt(t *testing.T) {
	a, err := auth.HashPassword("sama")
	require.NoError(t, err)
	b, err := auth.HashPassword("sama")
	require.NoError(t, err)
	assert.NotEqual(t, a, b)
}

func TestVerifyPasswordRejectsMalformed(t *testing.T) {
	for _, enc := range []string{"", "plain", "$argon2id$v=19$m=1,t=1,p=1$bad", "$bcrypt$v=19$m=65536,t=3,p=2$AAAA$AAAA"} {
		ok, err := auth.VerifyPassword(enc, "x")
		assert.False(t, ok, enc)
		assert.Error(t, err, enc)
	}
}
