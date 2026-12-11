package items

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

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
}

// RecordStatus appends an item_status_history row at now(), copying the target
// status's name and category. It must run in the transaction that changes the
// status and emits its event: items.Insert, workflow's transition() and
// workflow.ReassignStatus are the only callers.
func RecordStatus(ctx context.Context, tx pgx.Tx, c StatusChange) error {
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	n, err := dbq.New(tx).InsertStatusHistory(ctx, dbq.InsertStatusHistoryParams{
		ID: id, ProjectID: c.ProjectID, ItemID: c.ItemID, FromStatusID: c.From,
		ToStatusID: c.To, ActorUserID: c.ActorUserID, Source: c.Source,
	})
	if err != nil {
		return fmt.Errorf("items: record status: %w", err)
	}
	if n != 1 {
		return fmt.Errorf("items: record status: status %s not found", c.To)
	}
	return nil
}
