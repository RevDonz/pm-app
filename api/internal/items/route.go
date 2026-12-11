package items

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/events"
)

// Place is where an item lives, which decides the event a change emits
// (spec §5.0.5). "On the board" means not deleted, not archived, and
// intake_state null or accepted.
type Place string

const (
	PlaceBoard    Place = "board"
	PlaceIntake   Place = "intake"
	PlaceArchived Place = "archived"
	PlaceDeleted  Place = "deleted"
)

// PlaceOf returns where d lives. A DTO from Removed is deleted, and that check
// comes first: deleting an archived item is item.deleted reason "deleted",
// deleting an intake request intake.deleted. Load never returns a deleted
// item; a DTO with archived_at is archived, one with intake_state pending,
// snoozed or declined is in intake, every other one (intake_state null or
// accepted) is on the board.
func PlaceOf(d DTO) Place {
	if d.removed {
		return PlaceDeleted
	}
	if d.ArchivedAt != nil {
		return PlaceArchived
	}
	if InIntake(d.IntakeState) {
		return PlaceIntake
	}
	return PlaceBoard
}

// Intake states (work_items.intake_state; NULL for an ordinary item).
const (
	IntakePending  = "pending"
	IntakeSnoozed  = "snoozed"
	IntakeDeclined = "declined"
	IntakeAccepted = "accepted"
)

// InIntake reports whether an intake_state keeps the item off the board
// (pending, snoozed or declined). Null and accepted are on the board.
func InIntake(state *string) bool {
	return state != nil && *state != IntakeAccepted
}

// InIntakeQueue reports whether an intake_state is in the screening queue
// (pending or snoozed): what snapshot.intake lists and accept takes.
func InIntakeQueue(state *string) bool {
	return state != nil && (*state == IntakePending || *state == IntakeSnoozed)
}

// Removed returns a copy of d marked deleted: the after of a soft delete. The
// mark is not serialised.
func Removed(d DTO) DTO {
	d.removed = true
	return d
}

// RouteEvent is the routing table of spec §5.0.5: the event a move from
// before (nil: the item is new) to after emits, and for item.deleted its
// reason. An empty eventType means the change emits nothing (an archived
// item stays archived: archived items are read-only for clients). Moves the
// spec does not allow (board → intake, intake → archived, archive → intake,
// anything out of deleted, a new item that is archived or deleted) are an
// error, so a bug cannot slip an item into a place no client expects.
func RouteEvent(before *Place, after Place) (eventType, reason string, err error) {
	if !after.valid() || (before != nil && !before.valid()) {
		return "", "", routeErr(before, after)
	}
	if before == nil {
		switch after {
		case PlaceBoard:
			return events.ItemCreated, "", nil
		case PlaceIntake:
			return events.IntakeCreated, "", nil
		}
		return "", "", routeErr(before, after)
	}
	switch *before {
	case PlaceBoard:
		switch after {
		case PlaceBoard:
			return events.ItemUpdated, "", nil
		case PlaceArchived:
			return events.ItemDeleted, events.ReasonArchived, nil
		case PlaceDeleted:
			return events.ItemDeleted, events.ReasonDeleted, nil
		}
	case PlaceArchived:
		switch after {
		case PlaceBoard:
			return events.ItemCreated, "", nil
		case PlaceArchived:
			return "", "", nil
		case PlaceDeleted:
			return events.ItemDeleted, events.ReasonDeleted, nil
		}
	case PlaceIntake:
		switch after {
		case PlaceBoard:
			return events.ItemCreated, "", nil
		case PlaceIntake:
			return events.IntakeUpdated, "", nil
		case PlaceDeleted:
			return events.IntakeDeleted, "", nil
		}
	}
	return "", "", routeErr(before, after)
}

func (p Place) valid() bool {
	switch p {
	case PlaceBoard, PlaceIntake, PlaceArchived, PlaceDeleted:
		return true
	}
	return false
}

func routeErr(before *Place, after Place) error {
	from := "new"
	if before != nil {
		from = string(*before)
	}
	return fmt.Errorf("items: no event route from %s to %s", from, after)
}

// EmitItemChange is the only writer of item.* and intake.* events. before is
// the item before the change (nil for a new item), after the item after it;
// RouteEvent picks the event from their places. Payloads: the lean DTO for
// *.created and *.updated, {"id","reason"} for item.deleted, {"id"} for
// intake.deleted. The envelope version is after.Version, so the client's
// deletedItems tombstone never holds back a later item.created. cmid is the
// client's X-Client-Mutation-Id, echoed in the event.
//
// A change that keeps the item where it is (field edits, column moves,
// version bumps) passes before = &after: only the place of before is read.
// Like events.Emit it must run inside the mutation's tx, after the project
// lock, and it does not wake the dispatcher.
func EmitItemChange(ctx context.Context, tx pgx.Tx, before *DTO, after DTO, actor *uuid.UUID, cmid string) error {
	bp, err := placeOfBefore(before, after)
	if err != nil {
		return err
	}
	return emitPlaced(ctx, tx, bp, PlaceOf(after), after, actor, cmid)
}

func placeOfBefore(before *DTO, after DTO) (*Place, error) {
	if before == nil {
		return nil, nil
	}
	if before.ID != after.ID {
		return nil, fmt.Errorf("items: emit change: before is item %s, after is item %s", before.ID, after.ID)
	}
	p := PlaceOf(*before)
	return &p, nil
}

// emitPlaced emits the event for a move between explicit places.
func emitPlaced(ctx context.Context, tx pgx.Tx, before *Place, after Place, d DTO, actor *uuid.UUID, cmid string) error {
	typ, reason, err := RouteEvent(before, after)
	if err != nil || typ == "" {
		return err
	}
	var payload []byte
	switch typ {
	case events.ItemDeleted:
		payload, err = json.Marshal(struct {
			ID     uuid.UUID `json:"id"`
			Reason string    `json:"reason"`
		}{d.ID, reason})
	case events.IntakeDeleted:
		payload, err = json.Marshal(struct {
			ID uuid.UUID `json:"id"`
		}{d.ID})
	default:
		payload, err = json.Marshal(d)
	}
	if err != nil {
		return fmt.Errorf("items: marshal %s: %w", typ, err)
	}
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: d.ProjectID, Type: typ, EntityID: d.ID, Version: d.Version,
		ClientMutationID: cmid, ActorUserID: actor, Payload: payload,
	})
	return err
}
