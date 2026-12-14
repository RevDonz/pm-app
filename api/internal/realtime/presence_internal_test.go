package realtime

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"

	"pmapp/internal/events"
)

func TestPresenceFrameCappedAndDeduplicated(t *testing.T) {
	cfg := connConfig{t: defaultTimings, l: defaultLimits}
	r := &room{subs: make(map[*conn]*subscription), presence: make(map[*conn]presenceEntry)}
	add := func(c *conn, item *uuid.UUID, pending bool) {
		r.subs[c] = &subscription{pending: pending}
		r.presence[c] = presenceEntry{item: item}
	}
	item := uuid.New()
	same := newConn(uuid.New(), "", cfg)
	twin := newConn(same.userID, "", cfg)
	add(same, &item, false)
	add(twin, &item, false) // two tabs, same item
	assert.Len(t, presenceUsers(r), 1, "one entry per (user, item, page)")

	// The same item with a page open beside it is another entry.
	page := uuid.New()
	r.presence[twin] = presenceEntry{item: &item, page: &page}
	assert.Equal(t, []presenceUser{{UserID: same.userID, ItemID: &item}, {UserID: same.userID, ItemID: &item, PageID: &page}}, presenceUsers(r))
	r.presence[twin] = presenceEntry{item: &item}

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

// The database check of a page_id can be overtaken by the page's deletion:
// once that is published the id is refused, until the page is restored.
func TestPresenceRefusesPageDeletedAfterTheCheck(t *testing.T) {
	h := NewHub(nil)
	c := newConn(uuid.New(), "", connConfig{t: defaultTimings, l: defaultLimits})
	project, page := uuid.New(), uuid.New()
	sub, code := h.beginSubscribe(c, project)
	assert.Empty(t, code)
	sub.pending = false
	assert.Empty(t, h.setPresence(c, project, nil, &page))
	h.PublishProject(project, events.Event{Seq: 1, Type: events.PageDeleted, EntityID: page})
	assert.Equal(t, presenceEntry{}, h.rooms[project].presence[c])
	assert.Equal(t, errBadRequest, h.setPresence(c, project, nil, &page))
	assert.Equal(t, presenceEntry{}, h.rooms[project].presence[c])
	h.PublishProject(project, events.Event{Seq: 2, Type: events.PageRestored, EntityID: page})
	assert.Empty(t, h.setPresence(c, project, nil, &page))
}
