package realtime

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
)

func TestPresenceFrameCappedAndDeduplicated(t *testing.T) {
	cfg := connConfig{t: defaultTimings, l: defaultLimits}
	r := &room{subs: make(map[*conn]*subscription), presence: make(map[*conn]*uuid.UUID)}
	add := func(c *conn, item *uuid.UUID, pending bool) {
		r.subs[c] = &subscription{pending: pending}
		r.presence[c] = item
	}
	item := uuid.New()
	same := newConn(uuid.New(), "", cfg)
	twin := newConn(same.userID, "", cfg)
	add(same, &item, false)
	add(twin, &item, false) // two tabs, same item
	assert.Len(t, presenceUsers(r), 1, "one entry per (user, item)")

	hidden := newConn(uuid.New(), "", cfg)
	add(hidden, nil, true)
	for _, u := range presenceUsers(r) {
		assert.NotEqual(t, hidden.userID, u.UserID, "a pending subscription's presence is hidden")
	}

	for i := 0; i < 80; i++ {
		add(newConn(uuid.New(), "", cfg), nil, false)
	}
	assert.Len(t, presenceUsers(r), maxPresenceUsers)
}
