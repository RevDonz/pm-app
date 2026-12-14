package search

import (
	"context"
	"sync"
	"time"

	"github.com/google/uuid"
)

const (
	// maxInFlight searches of one user run at once (per process): a search
	// holds a database connection for up to its timeout, and the palette
	// cancels its old request when it sends a new one.
	maxInFlight = 2
	// inFlightWait is how long one more waits for a place, so that a cancelled
	// request has time to end.
	inFlightWait = time.Second
)

// inFlight counts the running searches per user. Users without one take no
// memory.
type inFlight struct {
	mu    sync.Mutex
	users map[uuid.UUID]*places
}

type places struct {
	taken chan struct{}
	refs  int // running or waiting
}

// enter takes a place for user, waiting at most inFlightWait; false when
// there is none (or ctx ended). After true, the caller must call leave.
func (f *inFlight) enter(ctx context.Context, user uuid.UUID) (leave func(), ok bool) {
	f.mu.Lock()
	p := f.users[user]
	if p == nil {
		p = &places{taken: make(chan struct{}, maxInFlight)}
		f.users[user] = p
	}
	p.refs++
	f.mu.Unlock()
	done := func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		if p.refs--; p.refs == 0 {
			delete(f.users, user)
		}
	}
	t := time.NewTimer(inFlightWait)
	defer t.Stop()
	select {
	case p.taken <- struct{}{}:
		return func() { <-p.taken; done() }, true
	case <-t.C:
	case <-ctx.Done():
	}
	done()
	return nil, false
}
