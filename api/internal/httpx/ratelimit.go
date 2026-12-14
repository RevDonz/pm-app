package httpx

import (
	"sync"
	"time"
)

const rateWindow = time.Minute

// RateLimiter is an in-memory sliding-window limiter, per process. Each key keeps
// at most limit timestamps of the last window; keys with no hits in the last
// window are swept, so memory stays proportional to recently active keys.
type RateLimiter struct {
	limit  int
	window time.Duration
	now    func() time.Time

	mu        sync.Mutex
	hits      map[string][]time.Time
	lastSweep time.Time
}

// NewRateLimiter allows perMinute hits per key in any rolling minute.
func NewRateLimiter(perMinute int) *RateLimiter {
	return NewWindowLimiter(perMinute, rateWindow)
}

// NewWindowLimiter allows limit hits per key in any rolling window.
func NewWindowLimiter(limit int, window time.Duration) *RateLimiter {
	return &RateLimiter{limit: limit, window: window, now: time.Now, hits: make(map[string][]time.Time)}
}

// Allow records a hit for key and reports whether it is within the limit.
// Rejected hits are not recorded, so hammering does not extend the lockout.
func (l *RateLimiter) Allow(key string) bool {
	ok, _ := l.Reserve(key)
	return ok
}

// Reserve is Allow that also says, for a rejected hit, how long until the
// oldest counted hit leaves the window (a Retry-After), at least a second.
func (l *RateLimiter) Reserve(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	l.sweep(now)
	h := l.prune(l.hits[key], now)
	if len(h) >= l.limit {
		l.hits[key] = h
		return false, max(time.Second, h[0].Add(l.window).Sub(now))
	}
	l.hits[key] = append(h, now)
	return true, 0
}

func (l *RateLimiter) prune(h []time.Time, now time.Time) []time.Time {
	cutoff := now.Add(-l.window)
	i := 0
	for i < len(h) && !h[i].After(cutoff) {
		i++
	}
	return h[i:]
}

// sweep drops keys whose newest hit is outside the window. It runs at most once per
// window, so Allow stays O(1) amortised.
func (l *RateLimiter) sweep(now time.Time) {
	if now.Sub(l.lastSweep) < l.window {
		return
	}
	l.lastSweep = now
	cutoff := now.Add(-l.window)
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

// Exceeded reports, without recording a hit, whether key is at its limit
// and, if so, how long until a hit would be allowed again (at least a second).
func (l *RateLimiter) Exceeded(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	h := l.prune(l.hits[key], now)
	if len(h) == 0 {
		delete(l.hits, key)
		return false, 0
	}
	l.hits[key] = h
	if len(h) < l.limit {
		return false, 0
	}
	return true, max(time.Second, h[0].Add(l.window).Sub(now))
}
