package apitokens

import (
	"context"
	"log/slog"
	"net/netip"
	"sync"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/db/dbq"
)

const (
	// usageBuffer is the queue between requests and the one usage writer;
	// a full queue drops the use (last_used_at is informational).
	usageBuffer = 256
	// usageEvery is the most often one token's last use is written.
	usageEvery = time.Minute
)

type tokenUse struct {
	id uuid.UUID
	ip string
}

// usageState is the in-memory side of RecordUse: the queue and when each
// token was last queued.
type usageState struct {
	queue chan tokenUse

	mu        sync.Mutex
	queued    map[uuid.UUID]time.Time
	lastSweep time.Time
	now       func() time.Time
}

func newUsageState() *usageState {
	return &usageState{queue: make(chan tokenUse, usageBuffer), queued: make(map[uuid.UUID]time.Time), now: time.Now}
}

// RecordUse queues a last-use write for the token, at most once a minute per
// token, without blocking: when the queue is full the use is dropped (and may
// be queued again by the next request). RunUsage performs the writes.
func (s *Store) RecordUse(tokenID uuid.UUID, ip string) {
	u := s.usage
	u.mu.Lock()
	defer u.mu.Unlock()
	now := u.now()
	if now.Sub(u.lastSweep) >= usageEvery { // keep the map to recently used tokens
		u.lastSweep = now
		for id, at := range u.queued {
			if now.Sub(at) >= usageEvery {
				delete(u.queued, id)
			}
		}
	}
	if at, ok := u.queued[tokenID]; ok && now.Sub(at) < usageEvery {
		return
	}
	select {
	case u.queue <- tokenUse{id: tokenID, ip: ip}:
		u.queued[tokenID] = now
	default: // full: drop
	}
}

const (
	// usageWriteTimeout bounds one last-use write.
	usageWriteTimeout = 5 * time.Second
	// usageDrainTimeout bounds the final writes after RunUsage is stopped.
	usageDrainTimeout = 2 * time.Second
)

// RunUsage writes queued uses until ctx ends, then writes what is still
// queued within usageDrainTimeout (main closes the pool only after the
// workers return). A write never runs on ctx itself, so stopping does not
// abort one in flight. Run exactly one per process (main's workers
// errgroup). A failed write is logged with the token id only.
func (s *Store) RunUsage(ctx context.Context) {
	q := dbq.New(s.pool)
	write := func(wctx context.Context, use tokenUse) {
		var ip *netip.Addr
		if a, err := netip.ParseAddr(use.ip); err == nil {
			ip = &a
		}
		if err := q.TouchTokenUsage(wctx, dbq.TouchTokenUsageParams{ID: use.id, Ip: ip}); err != nil {
			slog.Warn("token last-use write failed", "token_id", use.id, "err", err)
		}
	}
	for {
		select {
		case use := <-s.usage.queue:
			wctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), usageWriteTimeout)
			write(wctx, use)
			cancel()
		case <-ctx.Done():
			drainCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), usageDrainTimeout)
			defer cancel()
			for drainCtx.Err() == nil {
				select {
				case use := <-s.usage.queue:
					write(drainCtx, use)
				default:
					return
				}
			}
			return
		}
	}
}
