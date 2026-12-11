package workflow

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
	"pmapp/internal/projects"
)

// ResyncReasonStatusDeleted is the project.resync reason of a quiet
// ReassignStatus (more than items.BulkThreshold live items).
const ResyncReasonStatusDeleted = "status_deleted"

// ValidReassignTarget reports whether the items of a status of category from
// may be reassigned to a status of category to (spec §5.1 "Tujuan hapus"):
// the same category, or both open (projects.IsOpenCategory). A reassign
// never moves an item into or out of awaiting_confirmation, done or
// cancelled, so no requester rule applies (ruling F7).
func ValidReassignTarget(from, to string) bool {
	return from == to || (projects.IsOpenCategory(from) && projects.IsOpenCategory(to))
}

// ReassignStatus moves every work_items row of status from to status to, as
// the first step of deleting from (spec §5.1). It returns the number of rows
// moved, soft-deleted ones included.
//
// The caller's tx holds the project lock (RequireWrite) and the from status
// row (LockStatus); the items are locked here in id order (lock order:
// project → status → items by id → confirmation). The caller checked that
// from may be deleted (no pending confirmation in an awaiting status, the
// project keeps its required categories). to must be another status of the
// same project and ValidReassignTarget, else an error (the caller maps the
// rule to 422 first; this is the backstop).
//
// Every row, soft-deleted ones included, goes through MoveItemStatus (the
// only writer of work_items.status_id) with its own sort key and
// completion_note kept, which bumps its version once, and gets an
// item_status_history row with source reassign. Live items (board, archived
// and intake) also get the activity status_changed with data.reason
// "status_deleted" and their event through a BulkEmitter: item.updated for a
// board item, intake.updated for an intake request, nothing for an archived
// one; above items.BulkThreshold live items one project.resync
// {"reason":"status_deleted"} instead (spec §5.0.5a). The events carry no
// client mutation id; the caller's status.updated does.
//
// No requester rule, round, notification or email: the category does not
// change meaningfully. intake_state is never touched (ruling F22b), so an
// intake request reassigned here is accepted later with AcceptIntake's single
// version bump.
//
// There is no item cap (Ruling §5.1): status delete is a rare admin
// operation, and one transaction keeps it consistent; the project's board
// waits on the lock meanwhile (2,000 items are measured by
// TestReassign2000ItemsTiming).
func (s *Service) ReassignStatus(ctx context.Context, tx pgx.Tx, from, to uuid.UUID, actor items.Actor) (moved int, err error) {
	q := dbq.New(tx)
	fromSt, err := q.GetStatus(ctx, from)
	if err != nil {
		return 0, fmt.Errorf("workflow: reassign: from status: %w", err)
	}
	toSt, err := q.GetStatus(ctx, to)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, fmt.Errorf("workflow: reassign: target status %s not found", to)
	}
	if err != nil {
		return 0, fmt.Errorf("workflow: reassign: target status: %w", err)
	}
	if from == to || toSt.ProjectID != fromSt.ProjectID || !ValidReassignTarget(fromSt.Category, toSt.Category) {
		return 0, fmt.Errorf("workflow: reassign: %s (%s) cannot take the items of %s (%s)", to, toSt.Category, from, fromSt.Category)
	}
	projectID := fromSt.ProjectID

	locked, err := q.ListItemsInStatusForUpdate(ctx, from)
	if err != nil {
		return 0, fmt.Errorf("workflow: reassign: lock items: %w", err)
	}
	if len(locked) == 0 {
		return 0, nil
	}
	// ListItemsInStatusForUpdate returns the lean items.Row columns, which
	// have no deleted_at (the lean row is shared with the board queries, which
	// never see deleted rows), so the soft-deleted ids come from this second
	// query; read under the locks just taken, they cannot change in between.
	deletedIDs, err := q.ListDeletedItemIDsInStatus(ctx, from)
	if err != nil {
		return 0, fmt.Errorf("workflow: reassign: deleted items: %w", err)
	}
	deleted := make(map[uuid.UUID]bool, len(deletedIDs))
	for _, id := range deletedIDs {
		deleted[id] = true
	}
	var live []items.Row
	for _, r := range locked {
		if !deleted[r.ID] {
			live = append(live, items.Row(r))
		}
	}
	// The real before of every live item, in a handful of batched queries.
	befores, err := items.LoadRows(ctx, q, projectID, live)
	if err != nil {
		return 0, err
	}
	before := make(map[uuid.UUID]items.DTO, len(befores))
	for _, d := range befores {
		before[d.ID] = d
	}
	db.OnCommit(ctx, s.dispatcher.Notify)

	label := actor.Label
	if actor.Kind == kindSystem {
		label = systemLabel
	}
	data := map[string]any{"from": statusRef(fromSt), "to": statusRef(toSt), "reason": ResyncReasonStatusDeleted}
	b := items.NewBulkEmitter(projectID, len(befores))
	for _, r := range locked {
		// The version is bumped here, before the emitter sees the change
		// (ruling F18).
		res, err := q.MoveItemStatus(ctx, dbq.MoveItemStatusParams{ID: r.ID, StatusID: to, SortKey: r.SortKey, SetNote: false})
		if err != nil {
			return 0, fmt.Errorf("workflow: reassign: move item: %w", err)
		}
		if err := items.RecordStatus(ctx, tx, items.StatusChange{
			ProjectID: projectID, ItemID: r.ID, From: &from, To: to,
			ActorUserID: actor.UserID, Source: items.SourceReassign,
		}); err != nil {
			return 0, err
		}
		bf, ok := before[r.ID]
		if !ok {
			continue // soft-deleted: the move and the history row only
		}
		if err := b.LogActivity(ctx, tx, r.ID, actor.UserID, label, "status_changed", data); err != nil {
			return 0, err
		}
		// MoveItemStatus changed only status_id, version and updated_at here.
		after := bf
		after.StatusID, after.Version, after.UpdatedAt = to, res.Version, res.UpdatedAt.Time
		if err := b.Change(ctx, tx, &bf, after, actor.UserID, ""); err != nil {
			return 0, err
		}
	}
	if err := b.Finish(ctx, tx, actor.UserID, "", ResyncReasonStatusDeleted); err != nil {
		return 0, err
	}
	return len(locked), nil
}
