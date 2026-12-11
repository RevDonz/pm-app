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
// a per-item operation sends about 2 frames per item (the item event and
// activity.created), the hub closes a connection after 1024 queued frames
// (realtime sendQueueSize, sized for several such bursts at once), and
// protocol-2 tabs reload correctly on project.resync.
const BulkThreshold = 100

// BulkEmitter routes the events of one operation over n items: per item
// through EmitItemChange when n <= BulkThreshold, else one project.resync
// from Finish. n is announced up front (the number of items the operation
// locked), so the choice is made once for the whole operation.
type BulkEmitter struct {
	projectID uuid.UUID
	n, seen   int
	finished  bool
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
// error (they could push a per-item operation past the threshold), and so is
// a call after Finish.
//
// The emitter never writes the item: the caller must already have bumped the
// item's version (BumpItemVersion, MoveItemStatus or the operation's own
// UPDATE … version + 1) and pass after with that version, so every item's
// version rises even when the operation is quiet (ruling F18).
func (b *BulkEmitter) Change(ctx context.Context, tx pgx.Tx, before *DTO, after DTO, actor *uuid.UUID, cmid string) error {
	if b.finished {
		return fmt.Errorf("items: bulk emitter: change after finish")
	}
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

// LogActivity logs one item's activity row for the operation. Like
// items.LogActivity it emits activity.created, except when the operation is
// quiet: the per-item activity events would flood the same send queues the
// project.resync protects; clients reload the project on project.resync.
func (b *BulkEmitter) LogActivity(ctx context.Context, tx pgx.Tx, itemID uuid.UUID, actorUserID *uuid.UUID, actorLabel, kind string, data any) error {
	return logActivity(ctx, tx, b.projectID, &itemID, actorUserID, actorLabel, kind, data, !b.Quiet())
}

// Finish ends the operation: when it is quiet it emits one project.resync
// with payload {"reason":reason,"items":n}; otherwise nothing (the items
// already emitted). It is an error to finish twice or with a number of
// changes other than the n announced. Like events.Emit it does not wake the
// dispatcher.
func (b *BulkEmitter) Finish(ctx context.Context, tx pgx.Tx, actor *uuid.UUID, cmid, reason string) error {
	if b.finished {
		return fmt.Errorf("items: bulk emitter: finished twice")
	}
	b.finished = true
	if b.seen != b.n {
		return fmt.Errorf("items: bulk emitter: %d changes, %d announced", b.seen, b.n)
	}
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
