package items

import (
	"context"
	"errors"
	"fmt"
	"time"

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
	// At is when the state began; nil is now(). Only prepareInsert sets it,
	// for an import with an original creation time (G46): the task enters
	// its cycle when it entered its first status.
	At *time.Time
}

// RecordScope appends an item_scope_history row at c.At, by default now(),
// i.e. the start of the caller's transaction: rows written by one
// transaction share their at and are ordered by their UUIDv7 id. It must run in the transaction that
// changes the item and emits its event, whenever cycle_id or estimate_points
// changes, an item is created in a cycle, or an item in a cycle is soft
// deleted (Removed). It is the only writer of the table but for
// ImportBatch.Insert, which writes the same rows for many items
// (InsertImportedScopeHistory).
func RecordScope(ctx context.Context, tx pgx.Tx, c ScopeChange) error {
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	if err := dbq.New(tx).InsertScopeHistory(ctx, dbq.InsertScopeHistoryParams{
		ID: id, ProjectID: c.ProjectID, ItemID: c.ItemID, CycleID: c.CycleID, EstimatePoints: c.EstimatePoints,
		Removed: c.Removed, ActorUserID: c.ActorUserID, Source: c.Source, At: tsOf(c.At),
	}); err != nil {
		return fmt.Errorf("items: record scope: %w", err)
	}
	return nil
}

// MsgInvalidCycle is the message of 422 invalid_cycle on an item's cycle_id.
const MsgInvalidCycle = "Siklus tidak valid."

// ErrInvalidCycle answers a cycle_id that is not a cycle of the item's project.
func ErrInvalidCycle() *httpx.Error { return unprocessable("invalid_cycle", MsgInvalidCycle) }

// CheckCycle refuses, with 422 invalid_cycle, a cycle_id an item is being
// ADDED to (create, a PATCH that changes it, intake accept) when it is not a
// cycle of projectID or the cycle has ended (end_date before today, the WIB
// date from wib.Today; ruling F31, the same rule as the carry-over target).
// Items already in an ended cycle keep it: callers skip the check when the
// value does not change. The caller holds the project lock, which every
// cycle writer takes.
func CheckCycle(ctx context.Context, q *dbq.Queries, projectID, cycleID uuid.UUID, today time.Time) error {
	open, err := CycleOpen(ctx, q, projectID, cycleID, today)
	if err != nil {
		return err
	}
	if !open {
		return ErrInvalidCycle()
	}
	return nil
}

// CycleOpen reports whether cycleID is a cycle of projectID that has not
// ended on the WIB date today.
func CycleOpen(ctx context.Context, q *dbq.Queries, projectID, cycleID uuid.UUID, today time.Time) (bool, error) {
	c, err := q.GetCycle(ctx, cycleID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("items: check cycle: %w", err)
	}
	return c.ProjectID == projectID && c.EndDate.Time.Format(time.DateOnly) >= today.Format(time.DateOnly), nil
}
