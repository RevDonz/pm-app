// Package events is the per-project sync event log. Every mutation writes one
// event inside its own transaction (Emit); a single Dispatcher goroutine fans
// committed events out to a Publisher in seq order. Clients resume with
// since=<seq>, so per-project seqs are gap-free and strictly ordered.
package events

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

// ProtocolVersion is the sync protocol the api speaks. It is sent in the
// snapshot and in the subscribed frame; a client that knows a lower version
// asks the user to reload (web PROTOCOL_VERSION). 2: lean item DTO with
// has_description/description_rev, description writes need
// expected_description_rev. 3 (Fase 2): items leave and re-enter the board
// (archive, intake; item.deleted carries a reason), the intake.*, status,
// relation, attachment, cycle, module and view events, and the snapshot's
// intake/relations/cycles/modules/views arrays. 4 (Fase 3): snapshot pages,
// page.* events.
const ProtocolVersion = 4

// Event types.
const (
	ItemCreated           = "item.created"
	ItemUpdated           = "item.updated"
	ItemDeleted           = "item.deleted"
	CommentCreated        = "comment.created"
	CommentUpdated        = "comment.updated"
	CommentDeleted        = "comment.deleted"
	LabelCreated          = "label.created"
	LabelUpdated          = "label.updated"
	LabelDeleted          = "label.deleted"
	ProjectUpdated        = "project.updated"
	ProjectMembersChanged = "project.members_changed"
	ProjectResync         = "project.resync"
	ActivityCreated       = "activity.created"

	// Fase 2 (protocol 3). A protocol-2 tab ignores every type it does not
	// know, so these never break an old tab. The intake.* and item.* events
	// are written only by items.EmitItemChange.
	StatusUpdated     = "status.updated" // payload {"statuses":[…]}, the full ordered list
	RelationCreated   = "relation.created"
	RelationDeleted   = "relation.deleted"
	AttachmentCreated = "attachment.created"
	AttachmentDeleted = "attachment.deleted"
	CycleCreated      = "cycle.created"
	CycleUpdated      = "cycle.updated"
	CycleDeleted      = "cycle.deleted"
	ModuleCreated     = "module.created"
	ModuleUpdated     = "module.updated"
	ModuleDeleted     = "module.deleted"
	ViewCreated       = "view.created" // shared views only; personal views are never events
	ViewUpdated       = "view.updated"
	ViewDeleted       = "view.deleted"
	IntakeCreated     = "intake.created"
	IntakeUpdated     = "intake.updated"
	IntakeDeleted     = "intake.deleted"

	// Fase 3 (protocol 4). A protocol-3 tab ignores them. page.created and
	// page.restored carry the page metadata (pages.Meta, never the content);
	// page.updated carries Meta plus "fields" ⊆ title, parent, order,
	// content, share; page.deleted carries {"id"}. Every one carries the page's new
	// version in the event's version.
	PageCreated  = "page.created"
	PageUpdated  = "page.updated"
	PageDeleted  = "page.deleted"
	PageRestored = "page.restored"
)

// The reason of an item.deleted payload {"id","reason"}. Since Fase 2 every
// item.deleted carries one; an older event without it means ReasonDeleted.
// Clients drop relations touching the id only for ReasonDeleted.
const (
	ReasonArchived = "archived"
	ReasonDeleted  = "deleted"
)

// Who acted (project_events.actor_kind) and through what (actor_via, "" = the
// app). Only webhooks use them (G62).
const (
	ActorMember    = "member"
	ActorRequester = "requester"
	ActorSystem    = "system"

	ViaAPI = "api" // a personal API token
)

// Event is one row of project_events. Zero EntityID, Version and
// ClientMutationID are stored as NULL and read back as zero.
//
// ActorKind and ActorVia are normally left empty: Emit fills them from the
// context (WithActorKind, WithActorVia) or derives the kind from ActorUserID,
// and LoadSince always returns a kind. They are never part of an event's
// JSON, so WebSocket frames keep their shape.
type Event struct {
	ProjectID        uuid.UUID       `json:"project_id"`
	Seq              int64           `json:"seq"`
	Type             string          `json:"type"`
	EntityID         uuid.UUID       `json:"entity_id"`
	Version          int64           `json:"version"`
	ClientMutationID string          `json:"client_mutation_id"`
	ActorUserID      *uuid.UUID      `json:"actor_user_id"`
	Payload          json.RawMessage `json:"payload"`
	CreatedAt        time.Time       `json:"created_at"`
	ActorKind        string          `json:"-"`
	ActorVia         string          `json:"-"`
}

// Publisher delivers committed events. Implementations must not block or
// panic: the Dispatcher calls them synchronously from its single goroutine
// (it recovers a panic, logs it and skips that event).
type Publisher interface {
	PublishProject(projectID uuid.UUID, e Event)
	PublishUser(userID uuid.UUID, msg any)
}
