package auth

import (
	"crypto/sha256"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

func TestKnownTokensBoundedByCapacityAndTTL(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	k := newKnownTokens(2, 10*time.Minute)
	k.now = func() time.Time { return now }
	a, b, c := sha256.Sum256([]byte("a")), sha256.Sum256([]byte("b")), sha256.Sum256([]byte("c"))

	k.add(a)
	k.add(b)
	k.add(a) // refresh: b is now the least recent
	k.add(c) // evicts b
	assert.True(t, k.has(a))
	assert.False(t, k.has(b))
	assert.True(t, k.has(c))
	assert.Equal(t, 2, k.order.Len())

	now = now.Add(10 * time.Minute)
	assert.False(t, k.has(a), "older than the TTL")
	assert.Equal(t, 1, k.order.Len(), "an expired entry is removed when seen")

	k.drop(c)
	assert.False(t, k.has(c))
	assert.Empty(t, k.byKey)
}

func TestIPLimitKey(t *testing.T) {
	assert.Equal(t, "192.0.2.1", ipLimitKey("192.0.2.1"))
	assert.Equal(t, "2001:db8:1:2::/64", ipLimitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"))
	assert.Equal(t, "::ffff:192.0.2.1", ipLimitKey("::ffff:192.0.2.1"), "4-in-6 is not grouped")
	assert.Equal(t, "not-an-ip", ipLimitKey("not-an-ip"))
}
