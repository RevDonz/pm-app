package token_test

import (
	"crypto/sha256"
	"regexp"
	"strings"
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

var apiPattern = regexp.MustCompile(`^pm_[A-Za-z0-9_-]{43}[A-Za-z0-9]{6}$`)

func TestNewAPIMatchesPattern(t *testing.T) {
	seen := map[string]bool{}
	for range 200 {
		raw, hash := token.NewAPI()
		require.Regexp(t, apiPattern, raw)
		assert.True(t, token.ValidAPI(raw), raw)
		assert.Equal(t, token.Hash(raw), hash, "hash is SHA-256 of the whole token")
		assert.Equal(t, raw[:9], token.APIPrefix(raw))
		assert.True(t, strings.HasPrefix(token.APIPrefix(raw), "pm_"))
		require.False(t, seen[raw], "tokens repeat")
		assert.Len(t, token.APIPrefix(raw), 9)
		seen[raw] = true
	}
}

// change returns s with the byte at i replaced by a different character of the
// same alphabet (so only the checksum can tell).
func change(s string, i int) string {
	b := []byte(s)
	if b[i] == 'a' {
		b[i] = 'b'
	} else {
		b[i] = 'a'
	}
	return string(b)
}

func TestValidAPIRejectsBadChecksum(t *testing.T) {
	raw, _ := token.NewAPI()
	require.True(t, token.ValidAPI(raw))
	for _, i := range []int{3, 20, 45} { // body: first, middle, last
		assert.False(t, token.ValidAPI(change(raw, i)), "body char %d changed", i)
	}
	for _, i := range []int{46, 49, 51} { // checksum: first, middle, last
		assert.False(t, token.ValidAPI(change(raw, i)), "checksum char %d changed", i)
	}
	assert.False(t, token.ValidAPI(raw[:51]), "length 51")
	assert.False(t, token.ValidAPI(raw+"0"), "length 53")
	assert.False(t, token.ValidAPI("Pm_"+raw[3:]), "Pm_ prefix")
	assert.False(t, token.ValidAPI("pm-"+raw[3:]), "pm- prefix")
	assert.False(t, token.ValidAPI(""), "empty")
	assert.False(t, token.ValidAPI("pm_x"), "short")
	// a body character outside base64url, or '_'/'-' in the base62 checksum
	assert.False(t, token.ValidAPI(raw[:10]+"+"+raw[11:]), "'+' in body")
	assert.False(t, token.ValidAPI(raw[:50]+"_"), "'_' in checksum")
	// a session token (no prefix, no checksum) is not an API token
	sess, _ := token.New()
	assert.False(t, token.ValidAPI(sess))
}

func TestValidAPIAllocatesAtMostTheCRC(t *testing.T) {
	raw, _ := token.NewAPI()
	allocs := testing.AllocsPerRun(100, func() { token.ValidAPI(raw) })
	assert.LessOrEqual(t, allocs, 1.0)
	bad := "Pm_" + raw[3:]
	assert.Zero(t, testing.AllocsPerRun(100, func() { token.ValidAPI(bad) }), "a pattern miss never reaches the CRC")
}

func TestAPIPrefixOfShortInputIsEmpty(t *testing.T) {
	for _, s := range []string{"", "pm_", "pm_abcde"} {
		assert.Empty(t, token.APIPrefix(s), "%q", s)
	}
	assert.Equal(t, "pm_abcdef", token.APIPrefix("pm_abcdef"))
}
