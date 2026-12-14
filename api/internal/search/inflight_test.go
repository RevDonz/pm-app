package search

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A search cancelled while it waits for a place leaves the queue without
// taking one, and nothing of the user is kept once all have left.
func TestInFlightCancelledWaiting(t *testing.T) {
	f := &inFlight{users: map[uuid.UUID]*places{}}
	user := uuid.New()
	var leave []func()
	for range maxInFlight {
		l, ok := f.enter(context.Background(), user)
		require.True(t, ok)
		leave = append(leave, l)
	}
	ctx, cancel := context.WithCancel(context.Background())
	const typed = 5
	refused := make(chan bool, typed)
	for range typed {
		go func() {
			_, ok := f.enter(ctx, user)
			refused <- !ok
		}()
	}
	cancel()
	for range typed {
		assert.True(t, <-refused)
	}
	f.mu.Lock()
	assert.Equal(t, maxInFlight, f.users[user].refs, "only the running ones count")
	f.mu.Unlock()

	leave[0]()
	l, ok := f.enter(context.Background(), user)
	require.True(t, ok, "the cancelled ones hold no place")
	l()
	leave[1]()
	assert.Empty(t, f.users)
}
