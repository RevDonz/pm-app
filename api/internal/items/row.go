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
// (GetItem, ListProjectItems, LockItemLean), which must select exactly these
// columns in this order; the converters below are struct conversions, so a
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
}

// The converters use Go struct conversion (tags ignored): a column added to
// Row but missing from one lean query, or the reverse, fails to compile.
func rowFromGet(r dbq.GetItemRow) Row           { return Row(r) }
func rowFromList(r dbq.ListProjectItemsRow) Row { return Row(r) }
func rowFromLockLean(r dbq.LockItemLeanRow) Row { return Row(r) }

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
