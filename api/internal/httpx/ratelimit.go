package httpx

import (
	"sync"
	"time"
)

const rateWindow = time.Minute

// RateLimiter is an in-memory sliding-window limiter, per process. Each key keeps
// at most perMinute timestamps; keys with no hits in the last window are swept, so
// memory stays proportional to recently active keys.
type RateLimiter struct {
	perMinute int
	now       func() time.Time

	mu        sync.Mutex
	hits      map[string][]time.Time
	lastSweep time.Time
}

func NewRateLimiter(perMinute int) *RateLimiter {
	return &RateLimiter{perMinute: perMinute, now: time.Now, hits: make(map[string][]time.Time)}
}

// Allow records a hit for key and reports whether it is within the limit.
// Rejected hits are not recorded, so hammering does not extend the lockout.
func (l *RateLimiter) Allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	l.sweep(now)
	h := prune(l.hits[key], now)
	if len(h) >= l.perMinute {
		l.hits[key] = h
		return false
	}
	l.hits[key] = append(h, now)
	return true
}

func prune(h []time.Time, now time.Time) []time.Time {
	cutoff := now.Add(-rateWindow)
	i := 0
	for i < len(h) && !h[i].After(cutoff) {
		i++
	}
	return h[i:]
}

// sweep drops keys whose newest hit is outside the window. It runs at most once per
// window, so Allow stays O(1) amortised.
func (l *RateLimiter) sweep(now time.Time) {
	if now.Sub(l.lastSweep) < rateWindow {
		return
	}
	l.lastSweep = now
	cutoff := now.Add(-rateWindow)
	for k, h := range l.hits {
		if len(h) == 0 || !h[len(h)-1].After(cutoff) {
			delete(l.hits, k)
		}
	}
}

func (l *RateLimiter) size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.hits)
}
