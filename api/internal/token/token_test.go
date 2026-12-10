package token_test

import (
	"crypto/sha256"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/token"
)

func TestNewReturnsRawAndMatchingHash(t *testing.T) {
	raw, hash := token.New()
	assert.Len(t, raw, 43, "32 bytes in unpadded base64url")
	assert.Len(t, hash, sha256.Size)
	assert.Equal(t, hash, token.Hash(raw))

	raw2, hash2 := token.New()
	require.NotEqual(t, raw, raw2)
	assert.NotEqual(t, hash, hash2)
}
