package realtime

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// SetTimings overrides the keepalive and session re-validation periods for
// connections accepted afterwards.
func (h *Hub) SetTimings(ping, idle, sessionCheck time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.timings = timings{ping: ping, idle: idle, sessionCheck: sessionCheck}
}

// SetViewersFunc replaces the access re-check query.
func (h *Hub) SetViewersFunc(f func(ctx context.Context, projectID uuid.UUID, userIDs []uuid.UUID) ([]uuid.UUID, error)) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.viewers = f
}

// SubscriberCount returns the number of live (not pending) subscriptions of the project.
func (h *Hub) SubscriberCount(projectID uuid.UUID) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	if r := h.rooms[projectID]; r != nil {
		for _, s := range r.subs {
			if !s.pending {
				n++
			}
		}
	}
	return n
}

// SetAfterSnapshot sets a hook run by every subscribe right after it read its
// snapshot, while the subscription is still pending.
func (h *Hub) SetAfterSnapshot(f func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.afterSnapshot = f
}
