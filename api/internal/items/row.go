package items

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
)

// Row is the lean work_items row: every column the snapshot and the workflow
// need, without the description doc (HasDescription and DescriptionRev stand
// in for it). Later tasks append their columns here AND to every lean query
// (GetItem, ListProjectItems, LockItemLean, ListChildrenForUpdate,
// ListProjectIntake, ListAnalyticsItems, ListDeclinedIntake, archive's ListArchivedItems,
// LockArchivableInStatus, LockAutoArchiveCandidates and
// LockReconcileCandidates, search's ListSearchItems, workflow's ListItemsInStatusForUpdate, and cycles'
// ListCycleLiveItems and LockCarryOverItems), which must select exactly
// these columns in this order; the converters below are struct conversions, so a
// mismatch is a compile error.
type Row struct {
	ID             uuid.UUID
	ProjectID      uuid.UUID
	Number         int32
	Type           string
	Title          string
	HasDescription bool
	DescriptionRev int32
	StatusID       uuid.UUID
	Priority       string
	SortKey        string
	DueDate        pgtype.Date
	CreatedBy      uuid.UUID
	RequesterName  *string
	RequesterEmail *string
	CompletionNote *string
	BugSeverity    *string
	BugAppVersion  *string
	BugEnvironment *string
	BugSteps       *string
	Version        int64
	CreatedAt      pgtype.Timestamptz
	UpdatedAt      pgtype.Timestamptz
	ArchivedAt     pgtype.Timestamptz // set: archived (PlaceArchived), read-only for members
	UnarchivedAt   pgtype.Timestamptz // last restore; restarts the auto-archive clock
	// IntakeState is nil for an ordinary item; pending, snoozed and declined
	// are off the board (PlaceIntake), accepted is on it again.
	IntakeState        *string
	IntakeSnoozedUntil pgtype.Date // the WIB date a snoozed request comes back
	StartDate          pgtype.Date // WIB calendar date, <= DueDate when both are set (checked in Go)
	EstimatePoints     *int16      // 0-100
	// ParentID is set on a sub-task: one level, same project (subtasks.go).
	ParentID *uuid.UUID
	// CycleID is the item's cycle (spec §5.7), always NULL for an intake
	// request; every change of it writes a scope row (scope.go).
	CycleID *uuid.UUID
}

// The converters use Go struct conversion (tags ignored): a column added to
// Row but missing from one lean query, or the reverse, fails to compile.
func rowFromGet(r dbq.GetItemRow) Row                 { return Row(r) }
func rowFromList(r dbq.ListProjectItemsRow) Row       { return Row(r) }
func rowFromLockLean(r dbq.LockItemLeanRow) Row       { return Row(r) }
func rowFromIntake(r dbq.ListProjectIntakeRow) Row    { return Row(r) }
func rowFromChild(r dbq.ListChildrenForUpdateRow) Row { return Row(r) }

// rowFromAnalytics converts ListAnalyticsItems (3a T7) the same way.
func rowFromAnalytics(r dbq.ListAnalyticsItemsRow) Row { return Row(r) }

// GetRow reads the lean row of a live item without locking it (archived and
// intake items included). ErrNotFound when the item does not exist or is
// deleted. A gate decided on it holds while the caller holds the project
// lock: every writer of archived_at and intake_state takes it first.
func GetRow(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) (Row, error) {
	r, err := q.GetItem(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Row{}, ErrNotFound
	}
	if err != nil {
		return Row{}, fmt.Errorf("items: get item: %w", err)
	}
	return rowFromGet(r), nil
}

// LockLean locks the item row (FOR UPDATE) and returns it without the
// description doc. ErrNotFound when the item does not exist or is deleted.
// The caller holds the project lock first (lock order project, item).
func LockLean(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) (Row, error) {
	r, err := q.LockItemLean(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Row{}, ErrNotFound
	}
	if err != nil {
		return Row{}, fmt.Errorf("items: lock item: %w", err)
	}
	return rowFromLockLean(r), nil
}
