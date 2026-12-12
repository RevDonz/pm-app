package cycles

import (
	"context"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/db/dbq"
)

// VelocityCacheLen is the number of velocity entries in c (tests only).
func VelocityCacheLen(c *ProgressCache) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.vel)
}

// ProgressCacheLen is the number of progress entries in c (tests only).
func ProgressCacheLen(c *ProgressCache) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.m)
}

// VelocityPartsForTest is VelocityOf per cycle from loadHistory (full) or
// loadVelocityHistory.
func VelocityPartsForTest(ctx context.Context, q *dbq.Queries, cs []Cycle, now time.Time, full bool) (map[uuid.UUID]VelocityParts, int, error) {
	load := loadVelocityHistory
	if full {
		load = loadHistory
	}
	h, err := load(ctx, q, cs, now)
	if err != nil {
		return nil, 0, err
	}
	split := h.split()
	out := map[uuid.UUID]VelocityParts{}
	for _, c := range cs {
		in, err := inputOf(c, now, "", split[c.ID])
		if err != nil {
			return nil, 0, err
		}
		out[c.ID] = VelocityOf(in)
	}
	return out, len(h.status), nil
}
