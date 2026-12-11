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
// in for it). Later tasks append their columns here and to the three
// converters below.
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
}

func rowFromGet(r dbq.GetItemRow) Row {
	return Row{
		ID: r.ID, ProjectID: r.ProjectID, Number: r.Number, Type: r.Type, Title: r.Title,
		HasDescription: r.HasDescription, DescriptionRev: r.DescriptionRev, StatusID: r.StatusID,
		Priority: r.Priority, SortKey: r.SortKey, DueDate: r.DueDate, CreatedBy: r.CreatedBy,
		RequesterName: r.RequesterName, RequesterEmail: r.RequesterEmail, CompletionNote: r.CompletionNote,
		BugSeverity: r.BugSeverity, BugAppVersion: r.BugAppVersion, BugEnvironment: r.BugEnvironment,
		BugSteps: r.BugSteps, Version: r.Version, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

func rowFromList(r dbq.ListProjectItemsRow) Row {
	return Row{
		ID: r.ID, ProjectID: r.ProjectID, Number: r.Number, Type: r.Type, Title: r.Title,
		HasDescription: r.HasDescription, DescriptionRev: r.DescriptionRev, StatusID: r.StatusID,
		Priority: r.Priority, SortKey: r.SortKey, DueDate: r.DueDate, CreatedBy: r.CreatedBy,
		RequesterName: r.RequesterName, RequesterEmail: r.RequesterEmail, CompletionNote: r.CompletionNote,
		BugSeverity: r.BugSeverity, BugAppVersion: r.BugAppVersion, BugEnvironment: r.BugEnvironment,
		BugSteps: r.BugSteps, Version: r.Version, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
}

func rowFromLockLean(r dbq.LockItemLeanRow) Row {
	return Row{
		ID: r.ID, ProjectID: r.ProjectID, Number: r.Number, Type: r.Type, Title: r.Title,
		HasDescription: r.HasDescription, DescriptionRev: r.DescriptionRev, StatusID: r.StatusID,
		Priority: r.Priority, SortKey: r.SortKey, DueDate: r.DueDate, CreatedBy: r.CreatedBy,
		RequesterName: r.RequesterName, RequesterEmail: r.RequesterEmail, CompletionNote: r.CompletionNote,
		BugSeverity: r.BugSeverity, BugAppVersion: r.BugAppVersion, BugEnvironment: r.BugEnvironment,
		BugSteps: r.BugSteps, Version: r.Version, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}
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
