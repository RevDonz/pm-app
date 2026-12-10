package realtime

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
)

func TestPresenceFrameCappedAndDeduplicated(t *testing.T) {
	r := &room{presence: make(map[*conn]*uuid.UUID)}
	item := uuid.New()
	same := newConn(uuid.New(), "", connConfig{t: defaultTimings, l: defaultLimits})
	twin := newConn(same.userID, "", connConfig{t: defaultTimings, l: defaultLimits})
	r.presence[same], r.presence[twin] = &item, &item // two tabs, same item
	for i := 0; i < 80; i++ {
		r.presence[newConn(uuid.New(), "", connConfig{t: defaultTimings, l: defaultLimits})] = nil
	}
	assert.Len(t, presenceUsers(r), maxPresenceUsers)

	small := &room{presence: map[*conn]*uuid.UUID{same: &item, twin: &item}}
	assert.Len(t, presenceUsers(small), 1, "one entry per (user, item)")
}
