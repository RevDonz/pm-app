package realtime

import (
	"bytes"
	"slices"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/events"
)

// presenceInterval is the minimum gap between two presence broadcasts of one
// project: changes inside it are coalesced into one broadcast of the latest
// state, so a client flipping item_id cannot flood other subscribers' queues.
const presenceInterval = 100 * time.Millisecond

// maxPresenceUsers caps the users list of one presence frame.
const maxPresenceUsers = 50

// presenceEntry is what one connection has open in a project (nil: none).
type presenceEntry struct{ item, page *uuid.UUID }

func (a presenceEntry) equal(b presenceEntry) bool {
	return compareID(a.item, b.item) == 0 && compareID(a.page, b.page) == 0
}

// setPresence records which item and page c has open in the project and
// broadcasts the change. Presence is in memory only and requires a
// subscription to the project; it returns an error code otherwise. The caller
// has checked pageID against the database; a page whose deletion was
// published since then is refused here, so it is never broadcast again.
//
// While the subscription is pending (its access check has not passed yet)
// the entry is only recorded: presenceUsers hides it and nothing is
// broadcast, so a non-member cannot appear to members. takePending
// broadcasts it once the subscription goes live.
func (h *Hub) setPresence(c *conn, projectID uuid.UUID, itemID, pageID *uuid.UUID) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[projectID]
	if r == nil || r.subs[c] == nil {
		return errNotSubscribed
	}
	if pageID != nil && r.deletedPages[*pageID] {
		return errBadRequest
	}
	entry := presenceEntry{item: itemID, page: pageID}
	if old, had := r.presence[c]; had && old.equal(entry) {
		return ""
	}
	r.presence[c] = entry
	if !r.subs[c].pending {
		h.schedulePresenceLocked(projectID, r)
	}
	return ""
}

// presencePage reports whether c has a subscription to the project, pending
// or live, and the page recorded for it there (nil: none). That page passed
// its check when it was recorded, and its deletion would have removed it.
func (h *Hub) presencePage(c *conn, projectID uuid.UUID) (page *uuid.UUID, subscribed bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[projectID]
	if r == nil || r.subs[c] == nil {
		return nil, false
	}
	return r.presence[c].page, true
}

// presencePagesLocked keeps the room's presence free of deleted pages. The
// deleted ids are remembered for a setPresence whose database check ran just
// before the deletion.
func (h *Hub) presencePagesLocked(projectID uuid.UUID, r *room, e events.Event) {
	switch e.Type {
	case events.PageRestored:
		delete(r.deletedPages, e.EntityID)
	case events.PageDeleted:
		if r.deletedPages == nil {
			r.deletedPages = map[uuid.UUID]bool{}
		}
		r.deletedPages[e.EntityID] = true
		changed := false
		for c, entry := range r.presence {
			if entry.page != nil && *entry.page == e.EntityID {
				r.presence[c] = presenceEntry{item: entry.item}
				changed = true
			}
		}
		if changed {
			h.schedulePresenceLocked(projectID, r)
		}
	}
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

// presenceUsers lists the room's (user, item, page) triples of live subscriptions
// only (a pending one has not passed its access check), deduplicated across a
// user's tabs, in a stable order, at most maxPresenceUsers of them.
func presenceUsers(r *room) []presenceUser {
	users := make([]presenceUser, 0, len(r.presence))
	for c, entry := range r.presence {
		if s := r.subs[c]; s == nil || s.pending {
			continue
		}
		users = append(users, presenceUser{UserID: c.userID, ItemID: entry.item, PageID: entry.page})
	}
	slices.SortFunc(users, func(a, b presenceUser) int {
		if n := bytes.Compare(a.UserID[:], b.UserID[:]); n != 0 {
			return n
		}
		if n := compareID(a.ItemID, b.ItemID); n != 0 {
			return n
		}
		return compareID(a.PageID, b.PageID)
	})
	users = slices.CompactFunc(users, func(a, b presenceUser) bool {
		return a.UserID == b.UserID && compareID(a.ItemID, b.ItemID) == 0 && compareID(a.PageID, b.PageID) == 0
	})
	return users[:min(len(users), maxPresenceUsers)]
}

// compareID orders nil first.
func compareID(a, b *uuid.UUID) int {
	switch {
	case a == nil && b == nil:
		return 0
	case a == nil:
		return -1
	case b == nil:
		return 1
	}
	return bytes.Compare(a[:], b[:])
}
