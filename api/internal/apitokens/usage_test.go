package apitokens

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
)

func TestRecordUseThrottlesAndNeverBlocks(t *testing.T) {
	s := NewStore(nil) // RecordUse never touches the pool
	now := time.Unix(1_000_000, 0)
	s.usage.now = func() time.Time { return now }

	id := uuid.Must(uuid.NewV7())
	for range 10 {
		s.RecordUse(id, "203.0.113.1")
	}
	assert.Len(t, s.usage.queue, 1, "once per token per minute")
	now = now.Add(59 * time.Second)
	s.RecordUse(id, "203.0.113.1")
	assert.Len(t, s.usage.queue, 1)
	now = now.Add(time.Second)
	s.RecordUse(id, "203.0.113.1")
	assert.Len(t, s.usage.queue, 2, "a minute later it is queued again")

	// A full queue drops instead of blocking, and a dropped use is not
	// marked, so the token's next request may queue it.
	for range usageBuffer + 50 {
		s.RecordUse(uuid.Must(uuid.NewV7()), "203.0.113.2")
	}
	assert.Equal(t, usageBuffer, len(s.usage.queue))
	// id (queued twice, remembered once) + the 254 new tokens that fit
	assert.Equal(t, usageBuffer-1, len(s.usage.queued), "only queued uses are remembered")

	// The memory of queued tokens is swept after a minute.
	now = now.Add(2 * time.Minute)
	<-s.usage.queue
	s.RecordUse(uuid.Must(uuid.NewV7()), "203.0.113.3")
	assert.Equal(t, 1, len(s.usage.queued))
}
