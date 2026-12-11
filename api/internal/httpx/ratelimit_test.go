package httpx

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

func TestRateLimiterSlidingWindow(t *testing.T) {
	now := time.Unix(1000, 0)
	rl := NewRateLimiter(3)
	rl.now = func() time.Time { return now }

	for i := 0; i < 3; i++ {
		assert.True(t, rl.Allow("k"), "hit %d", i+1)
	}
	assert.False(t, rl.Allow("k"))
	assert.True(t, rl.Allow("other"), "keys are independent")

	now = now.Add(30 * time.Second)
	assert.False(t, rl.Allow("k"), "window not yet slid")
	now = now.Add(31 * time.Second)
	assert.True(t, rl.Allow("k"), "old hits fell out of the window")
}

func TestRateLimiterRejectedHitsDoNotExtendLockout(t *testing.T) {
	now := time.Unix(1000, 0)
	rl := NewRateLimiter(1)
	rl.now = func() time.Time { return now }
	assert.True(t, rl.Allow("k"))
	for i := 0; i < 5; i++ {
		now = now.Add(5 * time.Second)
		assert.False(t, rl.Allow("k"))
	}
	now = now.Add(40 * time.Second) // 65s after the only counted hit
	assert.True(t, rl.Allow("k"))
}

func TestRateLimiterEvictsStaleKeys(t *testing.T) {
	now := time.Unix(1000, 0)
	rl := NewRateLimiter(5)
	rl.now = func() time.Time { return now }
	for i := 0; i < 1000; i++ {
		rl.Allow(string(rune('a'+i%26)) + string(rune(i)))
	}
	assert.Equal(t, 1000, rl.size())
	now = now.Add(3 * time.Minute)
	rl.Allow("fresh")
	assert.Equal(t, 1, rl.size(), "stale keys are swept")
}

func TestWindowLimiterRetryAfter(t *testing.T) {
	now := time.Unix(1000, 0)
	rl := NewWindowLimiter(2, 10*time.Minute)
	rl.now = func() time.Time { return now }
	ok, _ := rl.Reserve("u")
	assert.True(t, ok)
	now = now.Add(4 * time.Minute)
	ok, _ = rl.Reserve("u")
	assert.True(t, ok)
	now = now.Add(time.Minute)
	ok, wait := rl.Reserve("u")
	assert.False(t, ok)
	assert.Equal(t, 5*time.Minute, wait, "until the first hit leaves the 10-minute window")
	now = now.Add(5 * time.Minute)
	ok, _ = rl.Reserve("u")
	assert.True(t, ok)
}
