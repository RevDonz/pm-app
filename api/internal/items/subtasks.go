package items

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

// Start date, estimate and one-level sub-tasks (spec §5.2). Every rule that
// relates two rows (parent and child) or a stored value (the due date) is
// checked in Go while the caller holds the project lock, so two requests
// cannot interleave around a check: every writer of parent_id, archived_at,
// intake_state, start_date and due_date takes that lock first.

// Activity kinds of the new fields. start_changed and estimate_changed carry
// {"from","to"} (YYYY-MM-DD or null; a number or null); parent_changed
// carries {"from":{"id","key"}|null,"to":{"id","key"}|null} and is logged on
// the sub-task only.
const (
	KindStartChanged    = "start_changed"
	KindEstimateChanged = "estimate_changed"
	KindParentChanged   = "parent_changed"
)

// ResyncReasonParentDeleted is the project.resync reason when deleting a
// parent detaches more than BulkThreshold sub-tasks.
const ResyncReasonParentDeleted = "parent_deleted"

// Messages of 422 invalid_parent, one per case (spec §5.2).
const (
	MsgParentSelf      = "Task tidak bisa menjadi induk dirinya sendiri."
	MsgParentNotActive = "Induk harus task aktif di proyek yang sama."
	MsgParentIsSubtask = "Sub-task tidak bisa punya sub-task."
	MsgItemHasSubtasks = "Task yang punya sub-task tidak bisa dijadikan sub-task."
)

const maxEstimatePoints = 100

func errInvalidParent(msg string) *httpx.Error { return unprocessable("invalid_parent", msg) }

// ErrParentArchived answers an archived task chosen as a parent (ruling F5):
// 409 item_archived, like every other write that would touch an archived
// task, with its own message.
func ErrParentArchived() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "item_archived", Message: "Task arsip tidak bisa dijadikan induk."}
}

func errInvalidDates() *httpx.Error {
	return unprocessable("invalid_dates", "Tanggal mulai harus sebelum atau sama dengan tenggat.")
}

func errInvalidEstimate() *httpx.Error {
	return unprocessable("invalid_estimate", "Estimasi harus angka 0–100.")
}

func parseStartDate(s string) (*time.Time, *httpx.Error) {
	t, err := time.Parse(time.DateOnly, s)
	if err != nil {
		return nil, unprocessable("invalid_start_date", "Tanggal mulai harus berformat YYYY-MM-DD")
	}
	return &t, nil
}

// validEstimate checks an estimate in points (0-100).
func validEstimate(v int) (*int16, *httpx.Error) {
	if v < 0 || v > maxEstimatePoints {
		return nil, errInvalidEstimate()
	}
	p := int16(v)
	return &p, nil
}

// checkDates refuses a start date after the due date when both are set.
func checkDates(start, due pgtype.Date) *httpx.Error {
	if start.Valid && due.Valid && start.Time.After(due.Time) {
		return errInvalidDates()
	}
	return nil
}

func dateString(d pgtype.Date) *string {
	if !d.Valid {
		return nil
	}
	s := d.Time.Format(time.DateOnly)
	return &s
}

func int16PtrEq(a, b *int16) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func uuidPtrEq(a, b *uuid.UUID) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

// checkParent validates parentID as the parent of an item of projectID:
// itemID is the item (uuid.Nil for one being created) and inIntake whether
// it is (or is created as) an intake request. It returns the parent's lean
// row. The caller holds the project lock. In order:
//   - an intake request takes no parent: 409 item_in_intake;
//   - the item itself: 422 MsgParentSelf;
//   - a missing, deleted, other-project or intake parent: 422 MsgParentNotActive;
//   - an archived parent: 409 item_archived (ErrParentArchived, ruling F5);
//   - a parent that is itself a sub-task: 422 MsgParentIsSubtask;
//   - an item that has sub-tasks (deleted ones aside): 422 MsgItemHasSubtasks.
func checkParent(ctx context.Context, q *dbq.Queries, itemID, projectID uuid.UUID, inIntake bool, parentID uuid.UUID) (Row, error) {
	if inIntake {
		return Row{}, ErrItemInIntake()
	}
	if parentID == itemID {
		return Row{}, errInvalidParent(MsgParentSelf)
	}
	parent, err := GetRow(ctx, q, parentID)
	if errors.Is(err, ErrNotFound) {
		return Row{}, errInvalidParent(MsgParentNotActive)
	}
	if err != nil {
		return Row{}, err
	}
	if parent.ProjectID != projectID || InIntake(parent.IntakeState) {
		return Row{}, errInvalidParent(MsgParentNotActive)
	}
	if parent.ArchivedAt.Valid {
		return Row{}, ErrParentArchived()
	}
	if parent.ParentID != nil {
		gp, err := liveParent(ctx, q, parent.ParentID)
		if err != nil {
			return Row{}, err
		}
		if gp != nil {
			return Row{}, errInvalidParent(MsgParentIsSubtask)
		}
	}
	if itemID != uuid.Nil {
		has, err := q.HasLiveChildren(ctx, &itemID)
		if err != nil {
			return Row{}, fmt.Errorf("items: has children: %w", err)
		}
		if has {
			return Row{}, errInvalidParent(MsgItemHasSubtasks)
		}
	}
	return parent, nil
}

// liveParents returns which parent ids of rows are live (not deleted), in at
// most one query. A parent_id pointing at a soft-deleted row (the parent was
// deleted by a Fase 1.1 api, which does not detach sub-tasks) reads as no
// parent: assemble omits it from the DTO.
func liveParents(ctx context.Context, q *dbq.Queries, rows []Row) (map[uuid.UUID]bool, error) {
	var ids []uuid.UUID
	for _, r := range rows {
		if r.ParentID != nil {
			ids = append(ids, *r.ParentID)
		}
	}
	return liveIDs(ctx, q, ids)
}

func liveIDs(ctx context.Context, q *dbq.Queries, ids []uuid.UUID) (map[uuid.UUID]bool, error) {
	out := map[uuid.UUID]bool{}
	if len(ids) == 0 {
		return out, nil
	}
	live, err := q.ListLiveItemIDs(ctx, uniqueIDs(ids))
	if err != nil {
		return nil, fmt.Errorf("items: live parents: %w", err)
	}
	for _, id := range live {
		out[id] = true
	}
	return out, nil
}

// liveParent returns parentID when it names a live item, else nil (see
// liveParents).
func liveParent(ctx context.Context, q *dbq.Queries, parentID *uuid.UUID) (*uuid.UUID, error) {
	if parentID == nil {
		return nil, nil
	}
	live, err := liveIDs(ctx, q, []uuid.UUID{*parentID})
	if err != nil || !live[*parentID] {
		return nil, err
	}
	return parentID, nil
}

// itemRef is an item as named in activity data.
type itemRef struct {
	ID  uuid.UUID `json:"id"`
	Key string    `json:"key"`
}

// refOf returns the {id, key} of the item, or nil for a nil id. Deleted and
// archived items resolve too.
func refOf(ctx context.Context, q *dbq.Queries, id *uuid.UUID) (*itemRef, error) {
	if id == nil {
		return nil, nil
	}
	r, err := q.GetItemRef(ctx, *id)
	if err != nil {
		return nil, fmt.Errorf("items: item ref: %w", err)
	}
	return &itemRef{ID: r.ID, Key: r.Key}, nil
}

// detachChildren releases the live sub-tasks of parent, which is being
// deleted in the caller's tx (project lock and parent lock held): each one
// gets parent_id NULL and a version bump, a parent_changed activity
// {from: parent, to: null} by the actor, and its event through a
// BulkEmitter (item.updated per child, or one project.resync above
// BulkThreshold; an archived child emits nothing). Sub-tasks are never
// deleted with their parent.
func detachChildren(ctx context.Context, tx pgx.Tx, parent DTO, actorID uuid.UUID, actorLabel, cmid string) error {
	q := dbq.New(tx)
	locked, err := q.ListChildrenForUpdate(ctx, &parent.ID)
	if err != nil {
		return fmt.Errorf("items: lock children: %w", err)
	}
	if len(locked) == 0 {
		return nil
	}
	rows := make([]Row, len(locked))
	for i, r := range locked {
		rows[i] = rowFromChild(r)
	}
	befores, err := LoadRows(ctx, q, parent.ProjectID, rows)
	if err != nil {
		return err
	}
	// The version of every child is bumped here, before the emitter sees the
	// change (ruling F18).
	detached, err := q.DetachChildren(ctx, &parent.ID)
	if err != nil {
		return fmt.Errorf("items: detach children: %w", err)
	}
	if len(detached) != len(befores) {
		return fmt.Errorf("items: detach children: %d locked, %d detached", len(befores), len(detached))
	}
	after := make(map[uuid.UUID]dbq.DetachChildrenRow, len(detached))
	for _, d := range detached {
		after[d.ID] = d
	}
	from := &itemRef{ID: parent.ID, Key: parent.Key}
	b := NewBulkEmitter(parent.ProjectID, len(befores))
	for _, before := range befores {
		d, ok := after[before.ID]
		if !ok {
			return fmt.Errorf("items: detach children: %s locked but not detached", before.ID)
		}
		if err := b.LogActivity(ctx, tx, before.ID, &actorID, actorLabel, KindParentChanged,
			map[string]any{"from": from, "to": nil}); err != nil {
			return err
		}
		// DetachChildren changes only parent_id, version and updated_at.
		next := before
		next.ParentID, next.Version, next.UpdatedAt = nil, d.Version, d.UpdatedAt.Time
		if err := b.Change(ctx, tx, &before, next, &actorID, cmid); err != nil {
			return err
		}
	}
	return b.Finish(ctx, tx, &actorID, cmid, ResyncReasonParentDeleted)
}
