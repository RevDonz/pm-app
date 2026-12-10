package auth_test

import (
	"context"
	"strings"
	"testing"
	"time"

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

func TestVerifyPasswordRejectsUnboundedParams(t *testing.T) {
	salt, key := "AAAAAAAAAAAAAAAAAAAAAA", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" // 16 / 32 zero bytes
	for _, enc := range []string{
		"$argon2id$v=19$m=4294967295,t=3,p=2$" + salt + "$" + key,
		"$argon2id$v=19$m=65536,t=3,p=2junk$" + salt + "$" + key,
		"$argon2id$v=19$m=65536,t=4294967295,p=2$" + salt + "$" + key,
		"$argon2id$v=19$m=65536,t=3,p=2$AAAA$" + key,       // salt too short
		"$argon2id$v=19$m=65536,t=3,p=2$" + salt + "$AAAA", // key too short
	} {
		start := time.Now()
		ok, err := auth.VerifyPassword(enc, "x")
		assert.False(t, ok, enc)
		assert.Error(t, err, enc)
		assert.Less(t, time.Since(start), time.Second, "must fail before running argon2: %s", enc)
	}
}

func TestVerifyPasswordBusyDoesNotRunArgon(t *testing.T) {
	enc, err := auth.HashPassword("rahasia123")
	require.NoError(t, err)
	defer auth.SaturateArgon()()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	start := time.Now()
	ok, err := auth.VerifyPasswordCtx(ctx, enc, "rahasia123")
	assert.False(t, ok)
	assert.ErrorIs(t, err, auth.ErrBusy)
	assert.Less(t, time.Since(start), 500*time.Millisecond)

	_, err = auth.HashPasswordCtx(ctx, "x")
	assert.ErrorIs(t, err, auth.ErrBusy)
}
