package items

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/events"
)

// BulkThreshold is the most items one operation may change with an event per
// item (spec §5.0.5a). A bigger operation (status reassign, archive a column,
// auto-archive, carry-over, cycle delete) still writes history, activity and
// a version bump per item, but emits one project.resync at the end instead:
// the hub closes a connection after 256 queued frames, and protocol-2 tabs
// reload correctly on project.resync.
const BulkThreshold = 100

// BulkEmitter routes the events of one operation over n items: per item
// through EmitItemChange when n <= BulkThreshold, else one project.resync
// from Finish. n is announced up front (the number of items the operation
// locked), so the choice is made once for the whole operation.
type BulkEmitter struct {
	projectID uuid.UUID
	n, seen   int
}

// NewBulkEmitter returns the emitter for an operation that changes n items of
// the project.
func NewBulkEmitter(projectID uuid.UUID, n int) *BulkEmitter {
	return &BulkEmitter{projectID: projectID, n: n}
}

// Quiet reports whether the operation is above BulkThreshold, i.e. Change
// emits nothing and Finish emits project.resync.
func (b *BulkEmitter) Quiet() bool { return b.n > BulkThreshold }

// Change records one item's change. It emits like EmitItemChange unless the
// operation is quiet; the route is checked either way, so an illegal move
// fails the same at 5 and at 5000 items. More calls than announced are an
// error (they could push a per-item operation past the threshold).
func (b *BulkEmitter) Change(ctx context.Context, tx pgx.Tx, before *DTO, after DTO, actor *uuid.UUID, cmid string) error {
	b.seen++
	if b.seen > b.n {
		return fmt.Errorf("items: bulk emitter: more than the %d announced changes", b.n)
	}
	if after.ProjectID != b.projectID {
		return fmt.Errorf("items: bulk emitter: item %s is not in project %s", after.ID, b.projectID)
	}
	if !b.Quiet() {
		return EmitItemChange(ctx, tx, before, after, actor, cmid)
	}
	bp, err := placeOfBefore(before, after)
	if err != nil {
		return err
	}
	_, _, err = RouteEvent(bp, PlaceOf(after))
	return err
}

// Finish ends the operation: when it is quiet it emits one project.resync
// with payload {"reason":reason,"items":n}; otherwise nothing (the items
// already emitted). Like events.Emit it does not wake the dispatcher.
func (b *BulkEmitter) Finish(ctx context.Context, tx pgx.Tx, actor *uuid.UUID, cmid, reason string) error {
	if !b.Quiet() {
		return nil
	}
	payload, err := json.Marshal(struct {
		Reason string `json:"reason"`
		Items  int    `json:"items"`
	}{reason, b.n})
	if err != nil {
		return err
	}
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: b.projectID, Type: events.ProjectResync,
		ClientMutationID: cmid, ActorUserID: actor, Payload: payload,
	})
	return err
}
