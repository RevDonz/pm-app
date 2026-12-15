package taskshare

// Anonymous file transfers are bounded, so that strangers cannot fill the api
// with slow downloads: some run at once, fewer per address, and a bounded
// number waits a little for its turn (a page asks for all its previews at
// once). A transfer also has a write deadline.

import (
	"context"
	"sync"
	"time"

	"pmapp/internal/pages"
)

const (
	// activeTransfers files are sent at once, activePerIP of them to one
	// address.
	activeTransfers = 32
	activePerIP     = 4
	// heldTransfers requests are in the gate at once (sending or waiting),
	// heldPerIP of them from one address: a task's 50 previews and some.
	heldTransfers = 128
	heldPerIP     = 64

	transferWait     = 10 * time.Second
	fileWriteTimeout = 5 * time.Minute
)

type gate struct {
	mu     sync.Mutex
	held   int
	byIP   map[string]*address
	active chan struct{}
	wait   time.Duration
}

type address struct {
	held   int
	active chan struct{}
}

func newGate() *gate {
	return &gate{byIP: map[string]*address{}, active: make(chan struct{}, activeTransfers), wait: transferWait}
}

// acquire takes a turn for the address ip, waiting at most g.wait; release
// gives it back. pages.ErrShareBusy when there is no room.
func (g *gate) acquire(ctx context.Context, ip string) (release func(), err error) {
	g.mu.Lock()
	a := g.byIP[ip]
	if a == nil {
		a = &address{active: make(chan struct{}, activePerIP)}
	}
	if g.held >= heldTransfers || a.held >= heldPerIP {
		g.mu.Unlock()
		return nil, pages.ErrShareBusy
	}
	g.byIP[ip] = a
	g.held++
	a.held++
	g.mu.Unlock()

	leave := func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.held--
		if a.held--; a.held == 0 {
			delete(g.byIP, ip)
		}
	}
	timer := time.NewTimer(g.wait)
	defer timer.Stop()
	// The address's turn first: one waiting on it holds no shared slot.
	select {
	case a.active <- struct{}{}:
	case <-timer.C:
		leave()
		return nil, pages.ErrShareBusy
	case <-ctx.Done():
		leave()
		return nil, ctx.Err()
	}
	select {
	case g.active <- struct{}{}:
	case <-timer.C:
		<-a.active
		leave()
		return nil, pages.ErrShareBusy
	case <-ctx.Done():
		<-a.active
		leave()
		return nil, ctx.Err()
	}
	return func() {
		<-g.active
		<-a.active
		leave()
	}, nil
}
