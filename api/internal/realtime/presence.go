package realtime

import (
	"bytes"
	"slices"
	"time"

	"github.com/google/uuid"
)

// presenceInterval is the minimum gap between two presence broadcasts of one
// project: changes inside it are coalesced into one broadcast of the latest
// state, so a client flipping item_id cannot flood other subscribers' queues.
const presenceInterval = 100 * time.Millisecond

// maxPresenceUsers caps the users list of one presence frame.
const maxPresenceUsers = 50

// setPresence records which item c has open in the project (nil: none) and
// broadcasts the change. Presence is in memory only and requires a
// subscription to the project; it returns an error code otherwise.
//
// While the subscription is pending (its access check has not passed yet)
// the entry is only recorded: presenceUsers hides it and nothing is
// broadcast, so a non-member cannot appear to members. takePending
// broadcasts it once the subscription goes live.
func (h *Hub) setPresence(c *conn, projectID uuid.UUID, itemID *uuid.UUID) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[projectID]
	if r == nil || r.subs[c] == nil {
		return errNotSubscribed
	}
	old, had := r.presence[c]
	if had && equalItem(old, itemID) {
		return ""
	}
	r.presence[c] = itemID
	if !r.subs[c].pending {
		h.schedulePresenceLocked(projectID, r)
	}
	return ""
}

func equalItem(a, b *uuid.UUID) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// removePresenceLocked drops c's presence in the room and broadcasts the
// change. The broadcast also goes out for an entry that was hidden (pending):
// its content never includes pending entries, and a re-subscribe that fails
// must still retract the entry members saw before it.
func (h *Hub) removePresenceLocked(projectID uuid.UUID, r *room, c *conn) {
	if _, ok := r.presence[c]; !ok {
		return
	}
	delete(r.presence, c)
	h.schedulePresenceLocked(projectID, r)
}

// schedulePresenceLocked broadcasts now, or once presenceInterval has passed
// since the last broadcast.
func (h *Hub) schedulePresenceLocked(projectID uuid.UUID, r *room) {
	if r.presenceDue {
		return // the scheduled broadcast will carry this change
	}
	wait := presenceInterval - time.Since(r.lastPresence)
	if wait <= 0 {
		h.broadcastPresenceLocked(projectID, r)
		return
	}
	r.presenceDue = true
	time.AfterFunc(wait, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		r.presenceDue = false
		if h.rooms[projectID] == r { // a deleted room has no one left to tell
			h.broadcastPresenceLocked(projectID, r)
		}
	})
}

func (h *Hub) broadcastPresenceLocked(projectID uuid.UUID, r *room) {
	r.lastPresence = time.Now()
	b := encode(presenceMsg{Type: "presence", ProjectID: projectID, Users: presenceUsers(r)})
	for c, s := range r.subs {
		if !s.pending {
			c.send(b)
		}
	}
}

// sendPresenceLocked sends the room's current presence to c alone, if any.
func (h *Hub) sendPresenceLocked(projectID uuid.UUID, r *room, c *conn) {
	if users := presenceUsers(r); len(users) > 0 {
		c.send(encode(presenceMsg{Type: "presence", ProjectID: projectID, Users: users}))
	}
}

// presenceUsers lists the room's (user, item) pairs of live subscriptions
// only (a pending one has not passed its access check), deduplicated across a
// user's tabs, in a stable order, at most maxPresenceUsers of them.
func presenceUsers(r *room) []presenceUser {
	users := make([]presenceUser, 0, len(r.presence))
	for c, item := range r.presence {
		if s := r.subs[c]; s == nil || s.pending {
			continue
		}
		users = append(users, presenceUser{UserID: c.userID, ItemID: item})
	}
	slices.SortFunc(users, func(a, b presenceUser) int {
		if n := bytes.Compare(a.UserID[:], b.UserID[:]); n != 0 {
			return n
		}
		switch {
		case a.ItemID == nil && b.ItemID == nil:
			return 0
		case a.ItemID == nil:
			return -1
		case b.ItemID == nil:
			return 1
		}
		return bytes.Compare(a.ItemID[:], b.ItemID[:])
	})
	users = slices.CompactFunc(users, func(a, b presenceUser) bool {
		return a.UserID == b.UserID && equalItem(a.ItemID, b.ItemID)
	})
	return users[:min(len(users), maxPresenceUsers)]
}
