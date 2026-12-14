package webhooks

import (
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
)

// The page.* events belong to Fase 3b; until that package's constants are on
// this branch the names are spelled here (spec §5.0.3).
const (
	pageCreated  = "page.created"
	pageUpdated  = "page.updated"
	pageDeleted  = "page.deleted"
	pageRestored = "page.restored"
)

// EventTypesV1 are the event types a webhook forwards (the table of spec
// §5.9.7, without the synthetic webhook.*), in display order. Anything else
// (activity.created, intake.*, view.*, project.members_changed) is never
// sent and cannot be selected.
var EventTypesV1 = []string{
	events.ItemCreated, events.ItemUpdated, events.ItemDeleted,
	events.CommentCreated, events.CommentUpdated, events.CommentDeleted,
	events.RelationCreated, events.RelationDeleted,
	events.AttachmentCreated, events.AttachmentDeleted,
	events.StatusUpdated,
	events.LabelCreated, events.LabelUpdated, events.LabelDeleted,
	events.CycleCreated, events.CycleUpdated, events.CycleDeleted,
	events.ModuleCreated, events.ModuleUpdated, events.ModuleDeleted,
	pageCreated, pageUpdated, pageDeleted, pageRestored,
	events.ProjectUpdated, events.ProjectResync,
}

// The states an admin can set (PATCH state).
const (
	stateActive = "active"
	statePaused = "paused"
)

// OwnerDTO is the member whose access decides what a webhook may send.
type OwnerDTO struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
}

// GapDTO is the last range of events that was not delivered.
type GapDTO struct {
	FromSeq int64      `json:"from_seq"`
	ToSeq   int64      `json:"to_seq"`
	Reason  string     `json:"reason"`
	At      *time.Time `json:"at"`
}

// WebhookDTO is a webhook as project admins see it (spec §5.9.8). It has no
// secret, and it is never built from dbq.Webhook, which has: the secret is
// only ever in the create and rotate answers.
//
// Pending is the number of events waiting, counted up to maxPending: 1000
// means "1000 or more". It is an upper bound (see pendingOf).
type WebhookDTO struct {
	ID              uuid.UUID  `json:"id"`
	ProjectID       uuid.UUID  `json:"project_id"`
	URL             string     `json:"url"`
	Description     *string    `json:"description"`
	EventTypes      []string   `json:"event_types"` // null: every type
	State           string     `json:"state"`
	PausedReason    *string    `json:"paused_reason"`
	Retrying        bool       `json:"retrying"`
	Owner           OwnerDTO   `json:"owner"`
	LastSeq         int64      `json:"last_seq"`
	ProjectSeq      int64      `json:"project_seq"`
	Pending         int64      `json:"pending"`
	LastStatus      *int32     `json:"last_status"`
	LastError       *string    `json:"last_error"`
	LastDeliveredAt *time.Time `json:"last_delivered_at"`
	FailingSince    *time.Time `json:"failing_since"`
	NextAttemptAt   *time.Time `json:"next_attempt_at"`
	Attempt         int32      `json:"attempt"`
	Gap             *GapDTO    `json:"gap"`
	CreatedAt       time.Time  `json:"created_at"`
}

// DeliveryDTO is one attempt of the delivery log.
type DeliveryDTO struct {
	ID         uuid.UUID `json:"id"`
	DeliveryID string    `json:"delivery_id"`
	Seq        *int64    `json:"seq"`
	EventType  string    `json:"event_type"`
	Attempt    int32     `json:"attempt"`
	Status     *int32    `json:"status"`
	ErrorKind  *string   `json:"error_kind"`
	Error      *string   `json:"error"`
	DurationMs int32     `json:"duration_ms"`
	At         time.Time `json:"at"`
}

func timePtr(t pgtype.Timestamptz) *time.Time {
	if !t.Valid {
		return nil
	}
	return &t.Time
}

func toDTO(r dbq.ListWebhooksRow) WebhookDTO {
	d := WebhookDTO{
		ID: r.ID, ProjectID: r.ProjectID, URL: r.Url, Description: r.Description, EventTypes: r.EventTypes,
		State: r.State, PausedReason: r.PausedReason, Retrying: r.State == stateActive && r.Attempt > 0,
		Owner:   OwnerDTO{ID: r.OwnerUserID, Name: r.OwnerName},
		LastSeq: r.LastSeq, ProjectSeq: r.ProjectSeq,
		LastStatus: r.LastStatus, LastError: r.LastError, LastDeliveredAt: timePtr(r.LastDeliveredAt),
		FailingSince: timePtr(r.FailingSince), NextAttemptAt: timePtr(r.NextAttemptAt), Attempt: r.Attempt,
		CreatedAt: r.CreatedAt.Time,
	}
	if r.GapFromSeq != nil && r.GapToSeq != nil && r.GapReason != nil {
		d.Gap = &GapDTO{FromSeq: *r.GapFromSeq, ToSeq: *r.GapToSeq, Reason: *r.GapReason, At: timePtr(r.GapAt)}
	}
	return d
}

// cleanEventTypes checks a selection against EventTypesV1 and returns it in
// that order without duplicates. nil (every type) stays nil; an empty
// selection, which would never send anything, is refused.
func cleanEventTypes(in []string) ([]string, bool) {
	if in == nil {
		return nil, true
	}
	for _, t := range in {
		if !slices.Contains(EventTypesV1, t) {
			return nil, false
		}
	}
	var out []string
	for _, t := range EventTypesV1 {
		if slices.Contains(in, t) {
			out = append(out, t)
		}
	}
	return out, len(out) > 0
}
