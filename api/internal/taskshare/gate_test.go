package taskshare

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/pages"
)

func TestGateBoundsTransfers(t *testing.T) {
	g := newGate()
	g.wait = 10 * time.Millisecond
	ctx := context.Background()
	var releases []func()
	take := func(ip string) error {
		release, err := g.acquire(ctx, ip)
		if err == nil {
			releases = append(releases, release)
		}
		return err
	}
	for range activePerIP {
		require.NoError(t, take("a"))
	}
	assert.ErrorIs(t, take("a"), pages.ErrShareBusy, "one address's turns")
	require.NoError(t, take("b"), "another address is not held up")
	for i := len(releases); i < activeTransfers; i++ {
		require.NoError(t, take(string(rune('c'+i))))
	}
	assert.ErrorIs(t, take("z"), pages.ErrShareBusy, "all turns")

	// A waiter gets the turn that is given back.
	g.wait = time.Second
	got := make(chan error, 1)
	go func() { got <- take("z") }()
	time.Sleep(20 * time.Millisecond)
	releases[0]()
	require.NoError(t, <-got)
	for _, release := range releases[1:] {
		release()
	}
	assert.Zero(t, g.held)
	assert.Empty(t, g.byIP, "nothing kept per address")

	gone, cancel := context.WithCancel(ctx)
	cancel()
	full := newGate()
	for range activeTransfers {
		full.active <- struct{}{}
	}
	_, err := full.acquire(gone, "a")
	assert.ErrorIs(t, err, context.Canceled)
	assert.Zero(t, full.held)
}
