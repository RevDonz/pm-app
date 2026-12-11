package items

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

// Sources of an item_scope_history row (spec §5.7).
const (
	ScopeCreate       = "create"        // items.Insert of an item in a cycle
	ScopePatch        = "patch"         // applyPatch changed cycle_id or estimate_points
	ScopeCycleDelete  = "cycle_delete"  // deleting a cycle detaches its items
	ScopeCarryOver    = "carry_over"    // unfinished items moved to another cycle
	ScopeItemDelete   = "item_delete"   // soft delete of an item in a cycle (Removed)
	ScopeIntakeAccept = "intake_accept" // an intake request accepted into a cycle
)

// ScopeChange is the scope state of an item AFTER a change: its cycle, its
// estimate and whether it was deleted. Every row carries the full state, so
// the state at any time T is the item's last row with at < T (ordered at,
// id), the same way the burndown reads item_status_history for the category
// (ruling F27).
type ScopeChange struct {
	ProjectID, ItemID uuid.UUID
	CycleID           *uuid.UUID
	EstimatePoints    *int16
	Removed           bool
	ActorUserID       *uuid.UUID
	Source            string
}

// RecordScope appends an item_scope_history row at now(), i.e. the start of
// the caller's transaction: rows written by one transaction share their at
// and are ordered by their UUIDv7 id. It must run in the transaction that
// changes the item and emits its event, whenever cycle_id or estimate_points
// changes, an item is created in a cycle, or an item in a cycle is soft
// deleted (Removed). It is the only writer of the table.
func RecordScope(ctx context.Context, tx pgx.Tx, c ScopeChange) error {
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	if err := dbq.New(tx).InsertScopeHistory(ctx, dbq.InsertScopeHistoryParams{
		ID: id, ProjectID: c.ProjectID, ItemID: c.ItemID, CycleID: c.CycleID, EstimatePoints: c.EstimatePoints,
		Removed: c.Removed, ActorUserID: c.ActorUserID, Source: c.Source,
	}); err != nil {
		return fmt.Errorf("items: record scope: %w", err)
	}
	return nil
}

// MsgInvalidCycle is the message of 422 invalid_cycle on an item's cycle_id.
const MsgInvalidCycle = "Siklus tidak valid."

// ErrInvalidCycle answers a cycle_id that is not a cycle of the item's project.
func ErrInvalidCycle() *httpx.Error { return unprocessable("invalid_cycle", MsgInvalidCycle) }

// CheckCycle refuses a cycle_id that does not name a cycle of projectID:
// 422 invalid_cycle. Any cycle of the project is accepted, ended ones
// included (the UI offers only current and upcoming ones; adding a task to
// an ended cycle never changes its burndown, which reads each day at its
// end). The caller holds the project lock, which every cycle writer takes.
func CheckCycle(ctx context.Context, q *dbq.Queries, projectID, cycleID uuid.UUID) error {
	pid, err := q.GetCycleProjectID(ctx, cycleID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && pid != projectID) {
		return ErrInvalidCycle()
	}
	if err != nil {
		return fmt.Errorf("items: check cycle: %w", err)
	}
	return nil
}
