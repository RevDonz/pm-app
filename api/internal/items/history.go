package items

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
)

// Sources of an item_status_history row.
const (
	SourceCreate    = "create"     // items.Insert
	SourceMove      = "move"       // a member move
	SourceRequester = "requester"  // requester confirm or reject
	SourceAutoClose = "auto_close" // the 7-day confirmation expiry
	SourceImport    = "import"     // items.Insert from the importer
	SourceReassign  = "reassign"   // workflow.ReassignStatus, deleting a status
)

// StatusChange is one status an item enters. From is nil for the initial status.
type StatusChange struct {
	ProjectID, ItemID uuid.UUID
	From              *uuid.UUID
	To                uuid.UUID
	ActorUserID       *uuid.UUID
	Source            string
	// At is when the item entered To; nil is now(). Only prepareInsert sets
	// it, for an import with original dates (G46).
	At *time.Time
}

// RecordStatus appends an item_status_history row at c.At (nil: now()),
// copying the target status's name and category. It must run in the transaction that changes the
// status and emits its event: items.Insert, workflow's transition() and
// workflow.ReassignStatus are the only callers. ImportBatch.Insert writes
// the same rows for many items (InsertImportedStatusHistory).
func RecordStatus(ctx context.Context, tx pgx.Tx, c StatusChange) error {
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	n, err := dbq.New(tx).InsertStatusHistory(ctx, dbq.InsertStatusHistoryParams{
		ID: id, ProjectID: c.ProjectID, ItemID: c.ItemID, FromStatusID: c.From,
		ToStatusID: c.To, ActorUserID: c.ActorUserID, Source: c.Source, At: tsOf(c.At),
	})
	if err != nil {
		return fmt.Errorf("items: record status: %w", err)
	}
	if n != 1 {
		return fmt.Errorf("items: record status: status %s not found", c.To)
	}
	return nil
}

// tsOf is t as a nullable timestamptz (nil: NULL).
func tsOf(t *time.Time) pgtype.Timestamptz {
	if t == nil {
		return pgtype.Timestamptz{}
	}
	return pgtype.Timestamptz{Time: *t, Valid: true}
}
