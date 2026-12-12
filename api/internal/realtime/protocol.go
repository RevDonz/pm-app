// Package realtime is the WebSocket hub: per-project resumable event streams,
// per-user messages and ephemeral presence.
//
// Protocol (JSON text frames, at most maxMessageSize bytes inbound):
//
//	client → server
//	  {"type":"subscribe","project_id":"…","since":<int|null>}
//	  {"type":"unsubscribe","project_id":"…"}
//	  {"type":"presence","project_id":"…","item_id":"…|null"[,"page_id":"…|null"]}
//	  {"type":"ping"}
//	server → client
//	  {"type":"subscribed","project_id","seq","protocol"}
//	  {"type":"event","project_id","event":{seq,type,entity_id,version,client_mutation_id,actor_user_id,payload}}
//	  {"type":"resync_required","project_id"}
//	  {"type":"presence","project_id","users":[{"user_id","item_id","page_id"}]}
//	  {"type":"notification","notification":{…}}
//	  {"type":"session_revoked"}
//	  {"type":"error","code"[,"project_id"]}
//	  {"type":"projects_changed"}
//	  {"type":"pong"}
//
// A subscription delivers each project event exactly once and in seq order.
// Exactly these messages END the project's subscription (or a subscribe that
// was in progress for it):
//   - resync_required: resubscribe with since=null and reload the snapshot.
//   - error internal (with project_id): same, preferably after a backoff.
//   - error forbidden (with project_id): no access; do not retry.
//
// error too_many_subscriptions (with project_id) refuses that subscribe only;
// existing subscriptions are unaffected. error bad_request (bad since or
// item_id, or a page_id that is not a live page of the project; nothing is
// recorded then) and error not_subscribed (presence without a subscription) may
// carry a project_id too, but change no subscription.
//
// Presence sent right after subscribe is held back until the subscription has
// passed its access check (goes live); it is then broadcast. page_id is the
// page the user has open (since Fase 3); without it there is none. It goes
// back to null when that page is deleted.
//
// Limits: 10 sockets per user and 1000 per process (429 too_many_connections
// before the upgrade); 20 subscriptions per socket; inbound messages at 5/s
// with a burst of 20, beyond which the socket is closed with 1008; a send
// queue of 1024 frames, beyond which it is closed with 1013.
package realtime

import (
	"encoding/json"
	"log/slog"

	"github.com/google/uuid"

	"pmapp/internal/events"
)

// Inbound message types.
const (
	inSubscribe   = "subscribe"
	inUnsubscribe = "unsubscribe"
	inPresence    = "presence"
	inPing        = "ping"
)

// Error codes sent in {"type":"error"}.
const (
	errBadRequest           = "bad_request"
	errForbidden            = "forbidden"
	errNotSubscribed        = "not_subscribed"
	errTooManySubscriptions = "too_many_subscriptions"
	errInternal             = "internal"
)

// inbound is any client message; fields not used by its type are ignored.
type inbound struct {
	Type      string  `json:"type"`
	ProjectID string  `json:"project_id"`
	Since     *int64  `json:"since"`
	ItemID    *string `json:"item_id"`
	PageID    *string `json:"page_id"` // absent from a Fase 2 client
}

// wireEvent is the "event" field of an event message. Zero entity id,
// version and client mutation id are sent as null.
type wireEvent struct {
	Seq              int64           `json:"seq"`
	Type             string          `json:"type"`
	EntityID         *uuid.UUID      `json:"entity_id"`
	Version          *int64          `json:"version"`
	ClientMutationID *string         `json:"client_mutation_id"`
	ActorUserID      *uuid.UUID      `json:"actor_user_id"`
	Payload          json.RawMessage `json:"payload"`
}

type eventMsg struct {
	Type      string    `json:"type"`
	ProjectID uuid.UUID `json:"project_id"`
	Event     wireEvent `json:"event"`
}

type projectMsg struct {
	Type      string    `json:"type"`
	ProjectID uuid.UUID `json:"project_id"`
}

type subscribedMsg struct {
	Type      string    `json:"type"`
	ProjectID uuid.UUID `json:"project_id"`
	Seq       int64     `json:"seq"`
	Protocol  int       `json:"protocol"` // events.ProtocolVersion
}

type errorMsg struct {
	Type      string     `json:"type"`
	Code      string     `json:"code"`
	ProjectID *uuid.UUID `json:"project_id,omitempty"`
}

type presenceUser struct {
	UserID uuid.UUID  `json:"user_id"`
	ItemID *uuid.UUID `json:"item_id"`
	PageID *uuid.UUID `json:"page_id"`
}

type presenceMsg struct {
	Type      string         `json:"type"`
	ProjectID uuid.UUID      `json:"project_id"`
	Users     []presenceUser `json:"users"`
}

var (
	msgPong            = []byte(`{"type":"pong"}`)
	msgSessionRevoked  = []byte(`{"type":"session_revoked"}`)
	msgProjectsChanged = []byte(`{"type":"projects_changed"}`)
)

// encodeEvent renders the event message once, shared by every subscriber.
// It fails only on an invalid payload.
func encodeEvent(projectID uuid.UUID, e events.Event) ([]byte, error) {
	w := wireEvent{Seq: e.Seq, Type: e.Type, ActorUserID: e.ActorUserID, Payload: e.Payload}
	if e.EntityID != uuid.Nil {
		w.EntityID = &e.EntityID
	}
	if e.Version != 0 {
		w.Version = &e.Version
	}
	if e.ClientMutationID != "" {
		w.ClientMutationID = &e.ClientMutationID
	}
	if len(w.Payload) == 0 {
		w.Payload = json.RawMessage(`{}`)
	}
	return json.Marshal(eventMsg{Type: "event", ProjectID: projectID, Event: w})
}

// encode marshals a server message built from the types above, which cannot
// fail; a failure is logged and yields nil, which conn.send ignores.
func encode(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		slog.Error("realtime: encode", "err", err)
		return nil
	}
	return b
}

func resyncMsg(projectID uuid.UUID) []byte {
	return encode(projectMsg{Type: "resync_required", ProjectID: projectID})
}

func errMsg(code string, projectID uuid.UUID) []byte {
	m := errorMsg{Type: "error", Code: code}
	if projectID != uuid.Nil {
		m.ProjectID = &projectID
	}
	return encode(m)
}
