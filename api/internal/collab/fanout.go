package collab

import "github.com/google/uuid"

// Fanout hands a disconnect to every member in order (the realtime hub, then
// the Notifier). It implements members.Disconnector and
// auth.SessionDisconnector. Members must not block: the callers are a commit
// hook and the logout request.
type Fanout []interface {
	DisconnectUser(uuid.UUID)
	DisconnectSession(uuid.UUID)
}

// DisconnectUser closes every connection of the user.
func (f Fanout) DisconnectUser(id uuid.UUID) {
	for _, m := range f {
		m.DisconnectUser(id)
	}
}

// DisconnectSession closes the connections of one session.
func (f Fanout) DisconnectSession(id uuid.UUID) {
	for _, m := range f {
		m.DisconnectSession(id)
	}
}
