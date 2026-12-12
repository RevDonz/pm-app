package webhooks

import (
	"time"
)

// WorkerConfig tunes the delivery worker; main uses DefaultWorkerConfig.
type WorkerConfig struct {
	Slots       int             // webhooks delivered to at the same time
	RoundEvents int             // most events of one round of a webhook
	RoundTime   time.Duration   // a round starts no new event after this long
	Poll        time.Duration   // the safety net behind the Notifier
	LeaderRetry time.Duration   // how often a worker that does not lead tries to
	FailAfter   time.Duration   // failing this long in a row ends as state failing
	Backoff     []time.Duration // delays after the 1st, 2nd, … failed attempt
	BackoffTail time.Duration   // the delay after that
	Jitter      float64         // each delay varies by ± this fraction
	// Now is the clock of everything stored or signed: retries, failing_since,
	// the signature's t. How long a round, a poll or a POST takes is measured
	// in real time.
	Now func() time.Time
}

// DefaultWorkerConfig is the schedule of spec §5.9.3 and G39.
func DefaultWorkerConfig() WorkerConfig {
	return WorkerConfig{
		Slots: 4, RoundEvents: 20, RoundTime: 15 * time.Second, Poll: 5 * time.Second, LeaderRetry: 5 * time.Second,
		FailAfter:   24 * time.Hour,
		Backoff:     []time.Duration{10 * time.Second, 30 * time.Second, 2 * time.Minute, 10 * time.Minute, 30 * time.Minute, time.Hour},
		BackoffTail: 2 * time.Hour, Jitter: 0.2, Now: time.Now,
	}
}

// NextAttempt is when to try again after attempt (1 for the first) failed at
// now. rnd returns a number in [0, 1).
func NextAttempt(attempt int, now time.Time, cfg WorkerConfig, rnd func() float64) time.Time {
	d := cfg.BackoffTail
	if i := max(attempt, 1) - 1; i < len(cfg.Backoff) {
		d = cfg.Backoff[i]
	}
	return now.Add(time.Duration(float64(d) * (1 + cfg.Jitter*(2*rnd()-1))))
}

// slowMs is the mean answer time from which a webhook counts as slow. Slow
// ones never take the last slot, so a few slow receivers cannot keep a fast
// one waiting (G71). One that never had an attempt counts as fast.
const slowMs = 1000

func isFast(avgMs *int32) bool { return avgMs == nil || *avgMs < slowMs }

// maxSlow is how many slots slow webhooks may take. With one slot there is
// nothing to reserve.
func (c WorkerConfig) maxSlow() int { return max(1, c.Slots-1) }
