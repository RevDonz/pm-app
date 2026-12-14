package events

import (
	"log/slog"

	"github.com/google/uuid"
)

// MultiPublisher fans every committed event and user frame out to several
// Publishers in order (the realtime hub, the collab notifier, ...). Each
// member runs under its own recover, so a panicking member neither stops the
// members after it nor reaches the Dispatcher.
type MultiPublisher []Publisher

// PublishProject hands e to every member.
func (m MultiPublisher) PublishProject(projectID uuid.UUID, e Event) {
	for i, p := range m {
		func() {
			defer func() {
				if r := recover(); r != nil {
					slog.Error("events: publisher panic", "member", i, "type", e.Type, "panic", r)
				}
			}()
			p.PublishProject(projectID, e)
		}()
	}
}

// PublishUser hands msg to every member. The log line carries the frame type
// only when msg is an Event (user frames are arbitrary structs).
func (m MultiPublisher) PublishUser(userID uuid.UUID, msg any) {
	typ := ""
	if e, ok := msg.(Event); ok {
		typ = e.Type
	}
	for i, p := range m {
		func() {
			defer func() {
				if r := recover(); r != nil {
					slog.Error("events: publisher panic", "member", i, "type", typ, "panic", r)
				}
			}()
			p.PublishUser(userID, msg)
		}()
	}
}
