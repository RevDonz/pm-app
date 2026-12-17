package archive

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/audit"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
)

// ResyncReasonArchiveClosed is the project.resync reason of a quiet
// "archive a column" (more than items.BulkThreshold items).
const ResyncReasonArchiveClosed = "archive_closed"

// MaxColumnArchive is the most items one "Arsipkan semua di kolom ini" may
// archive (AppSec L5): every one is locked, bumped and logged in one
// transaction under the project lock, which stalls the project's writers
// meanwhile (about 1.4 s at the cap on the dev host). A bigger column is refused whole with
// 422 too_many, like the other bulk caps (refuse, never a partial result);
// the auto-archive job (200 per project per round) empties it in parts.
const MaxColumnArchive = 1000

func errColumnTooBig() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "too_many",
		Message: "Kolom ini berisi lebih dari 1000 task. Arsipkan bertahap: nyalakan arsip otomatis di pengaturan proyek, atau arsipkan task satu per satu."}
}

// ColumnResult is the answer of "Arsipkan semua di kolom ini": how many items
// were archived and how many eligible-looking ones were skipped (parents with
// open sub-tasks, Ruling B3).
type ColumnResult struct {
	Archived int `json:"archived"`
	Skipped  int `json:"skipped"`
}

// ArchiveColumn archives every live, unarchived item of one Selesai or
// Dibatalkan status of the project, in one transaction. The caller's tx holds
// the project lock (RequireWrite). The status must belong to the project and
// be of category done or cancelled, else 422 invalid_status. A column of more
// than MaxColumnArchive such items is 422 too_many, before any is locked.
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
		return ColumnResult{}, items.ErrInvalidStatus()
	}
	if err != nil {
		return ColumnResult{}, fmt.Errorf("archive: status: %w", err)
	}
	if !Closed(st.Category) {
		return ColumnResult{}, items.ErrInvalidStatus()
	}
	if n, err := q.CountArchivableInStatus(ctx, dbq.CountArchivableInStatusParams{ProjectID: projectID, StatusID: statusID}); err != nil {
		return ColumnResult{}, fmt.Errorf("archive: count column: %w", err)
	} else if n > MaxColumnArchive {
		return ColumnResult{}, errColumnTooBig()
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
	n, err := archiveRows(ctx, tx, q, projectID, rows, actor, cmid, ResyncReasonArchiveClosed)
	if err != nil {
		return ColumnResult{}, err
	}
	if n > 0 {
		var by uuid.UUID
		if actor.UserID != nil {
			by = *actor.UserID
		}
		if err := audit.Log(ctx, tx, audit.Event{Action: "task.bulk_archived", ActorID: by, TargetType: "status", TargetID: statusID, ProjectID: projectID,
			Data: map[string]any{"kind": st.Category, "count": n, "skipped": skipped}}); err != nil {
			return ColumnResult{}, err
		}
	}
	return ColumnResult{Archived: n, Skipped: skipped}, nil
}
