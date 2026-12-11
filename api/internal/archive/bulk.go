package archive

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
)

// ResyncReasonArchiveClosed is the project.resync reason of a quiet
// "archive a column" (more than items.BulkThreshold items).
const ResyncReasonArchiveClosed = "archive_closed"

// ColumnResult is the answer of "Arsipkan semua di kolom ini": how many items
// were archived and how many eligible-looking ones were skipped (parents with
// open sub-tasks, Ruling B3).
type ColumnResult struct {
	Archived int `json:"archived"`
	Skipped  int `json:"skipped"`
}

func errInvalidStatus() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_status", Message: "Status tidak valid"}
}

// ArchiveColumn archives every live, unarchived item of one Selesai or
// Dibatalkan status of the project, in one transaction. The caller's tx holds
// the project lock (RequireWrite). The status must belong to the project and
// be of category done or cancelled, else 422 invalid_status.
//
// The items are locked in id order (lock order: project, then items by id).
// Each one gets archived_at, a version bump and an "archived" activity. Up to
// items.BulkThreshold items each emit item.deleted reason "archived" (and
// activity.created); above it the operation is quiet and emits one
// project.resync {"reason":"archive_closed","items":n} instead (spec §5.0.5a).
//
// Eligibility grows with later columns: intake requests (e.g. declined ones
// in a cancelled status) are not on the board and are excluded by the lock
// query (LockArchivableInStatus selects ON_BOARD items only), not counted in
// Skipped; parents with an open sub-task (HasOpenSubtasks, Ruling B3) stay
// on the board, are counted in Skipped and get no version bump or event.
func ArchiveColumn(ctx context.Context, tx pgx.Tx, actor items.Actor, projectID, statusID uuid.UUID, cmid string) (ColumnResult, error) {
	q := dbq.New(tx)
	st, err := q.GetStatusInfo(ctx, statusID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && st.ProjectID != projectID) {
		return ColumnResult{}, errInvalidStatus()
	}
	if err != nil {
		return ColumnResult{}, fmt.Errorf("archive: status: %w", err)
	}
	if !Closed(st.Category) {
		return ColumnResult{}, errInvalidStatus()
	}
	locked, err := q.LockArchivableInStatus(ctx, dbq.LockArchivableInStatusParams{ProjectID: projectID, StatusID: statusID})
	if err != nil {
		return ColumnResult{}, fmt.Errorf("archive: lock column: %w", err)
	}
	ids := make([]uuid.UUID, len(locked))
	for i, r := range locked {
		ids[i] = r.ID
	}
	open, err := openSubtaskParents(ctx, q, ids)
	if err != nil {
		return ColumnResult{}, err
	}
	rows := make([]items.Row, 0, len(locked))
	for _, r := range locked {
		if !open[r.ID] {
			rows = append(rows, items.Row(r))
		}
	}
	skipped := len(locked) - len(rows)
	// The real before of every item, in a handful of batched queries.
	befores, err := items.LoadRows(ctx, q, projectID, rows)
	if err != nil {
		return ColumnResult{}, err
	}

	b := items.NewBulkEmitter(projectID, len(befores))
	lbl := label(actor)
	for _, before := range befores {
		// The version is bumped here, before the emitter sees the change
		// (ruling F18).
		ver, at, err := setArchived(ctx, q, before.ID)
		if err != nil {
			return ColumnResult{}, err
		}
		if err := b.LogActivity(ctx, tx, before.ID, actor.UserID, lbl, KindArchived, nil); err != nil {
			return ColumnResult{}, err
		}
		// SetItemArchived changes only archived_at, version and updated_at.
		after := before
		after.Version, after.ArchivedAt, after.UpdatedAt = ver, &at, at
		if err := b.Change(ctx, tx, &before, after, actor.UserID, cmid); err != nil {
			return ColumnResult{}, err
		}
	}
	if err := b.Finish(ctx, tx, actor.UserID, cmid, ResyncReasonArchiveClosed); err != nil {
		return ColumnResult{}, err
	}
	return ColumnResult{Archived: len(befores), Skipped: skipped}, nil
}
