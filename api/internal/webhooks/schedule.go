package webhooks

import (
	"time"

	"github.com/google/uuid"
)

// WorkerConfig tunes the delivery worker; main uses DefaultWorkerConfig.
type WorkerConfig struct {
	Slots       int             // webhooks delivered to at the same time, at most projectSlots of one project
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

const (
	// slowMs is the mean answer time from which a webhook counts as slow.
	slowMs = 1000
	// projectSlots is how many slots the webhooks of one project may take.
	projectSlots = 2
)

// isFast reports whether a webhook may take a slot kept for fast ones (G71):
// its last attempt succeeded and the mean is below slowMs. One that never had
// an attempt counts as fast. One that is being retried does not, however fast
// it used to be: it may well time out again.
func isFast(avgMs *int32, attempt int32) bool {
	return attempt == 0 && (avgMs == nil || *avgMs < slowMs)
}

// running is a round under way.
type running struct {
	project uuid.UUID
	fast    bool
}

// slotFor reports whether a round of a webhook of project may start beside
// the ones under way. Of all slots, and of the two one project may take, slow
// webhooks never take the last, so they cannot keep a fast one waiting.
func (c WorkerConfig) slotFor(under map[uuid.UUID]running, project uuid.UUID, fast bool) bool {
	var all, allSlow, own, ownSlow int
	for _, r := range under {
		slow := 0
		if !r.fast {
			slow = 1
		}
		all, allSlow = all+1, allSlow+slow
		if r.project == project {
			own, ownSlow = own+1, ownSlow+slow
		}
	}
	free := func(limit, taken, slow int) bool {
		return taken < limit && (fast || slow < max(1, limit-1)) // of a single slot nothing is kept
	}
	return free(c.Slots, all, allSlow) && free(min(projectSlots, c.Slots), own, ownSlow)
}
