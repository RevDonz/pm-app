// Package archive archives and restores closed items (spec §5.3).
//
// An archived item leaves the board: ListProjectItems and the snapshot skip
// it, and the routing of items.EmitItemChange turns archive into
// item.deleted {"id","reason":"archived"} and restore into item.created, so
// protocol-2 tabs stay correct without knowing about archives. The item stays
// readable (GET /api/items/{id}, the archive page) and is read-only for
// members (items.GateArchived). Every function here runs in a tx whose first
// statement took the project lock (mutation.RequireWrite; AutoArchive and
// Reconcile open one tx per project and take it themselves); item rows are
// locked after it, in id order when many.
package archive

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
	"pmapp/internal/items"
	"pmapp/internal/projects"
)

// Activity kinds.
const (
	KindArchived   = "archived"
	KindUnarchived = "unarchived"
)

// systemLabel is the actor label of the system (auto-archive, reconcile).
const systemLabel = "Sistem"

// ErrNotClosed answers an archive of an item outside Selesai/Dibatalkan.
func ErrNotClosed() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "archive_not_closed",
		Message: "Hanya task berkategori Selesai atau Dibatalkan yang bisa diarsipkan."}
}

// ErrHasOpenSubtasks answers an archive of a parent that still has an open
// sub-task (Ruling B3).
func ErrHasOpenSubtasks() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "has_open_subtasks",
		Message: "Selesaikan atau lepaskan sub-task dulu sebelum mengarsipkan."}
}

// closedCategories are the status categories an item may be archived in
// (projects.IsClosedCategory); the auto-archive and reconcile queries take
// them as a parameter.
var closedCategories = []string{"done", "cancelled"}

// Closed reports whether a status category may be archived (done or
// cancelled): projects.IsClosedCategory.
func Closed(category string) bool { return projects.IsClosedCategory(category) }

// label is the activity label of actor: "Sistem" for the system.
func label(actor items.Actor) string {
	if actor.Kind == "system" {
		return systemLabel
	}
	return actor.Label
}

// ArchiveItem archives one item and returns its version. The caller's tx
// holds the project lock (RequireWrite); the item row is locked here. The
// item must be live and in a done or cancelled status, else 409
// archive_not_closed. An item already archived answers its current version
// and writes nothing. Otherwise archived_at is set, the version bumped, the
// activity "archived" logged and item.deleted {"id","reason":"archived"}
// emitted with the new version. items.ErrNotFound when the item is missing
// or deleted.
//
// An intake request (pending, snoozed or declined) is never archivable: 409
// item_in_intake (Ruling B1), whoever the actor. A parent with an open
// sub-task is not archivable either: 409 has_open_subtasks (Ruling B3,
// HasOpenSubtasks).
func ArchiveItem(ctx context.Context, tx pgx.Tx, actor items.Actor, itemID uuid.UUID, cmid string) (int64, error) {
	q := dbq.New(tx)
	cur, err := items.LockLean(ctx, q, itemID)
	if err != nil {
		return 0, err
	}
	if cur.ArchivedAt.Valid {
		return cur.Version, nil
	}
	if err := checkArchivable(ctx, q, cur); err != nil {
		return 0, err
	}
	before, err := items.Load(ctx, q, itemID)
	if err != nil {
		return 0, err
	}
	ver, _, err := setArchived(ctx, q, cur.ID)
	if err != nil {
		return 0, err
	}
	if err := items.LogActivity(ctx, tx, cur.ProjectID, &cur.ID, actor.UserID, label(actor), KindArchived, nil); err != nil {
		return 0, err
	}
	after, err := items.Load(ctx, q, itemID)
	if err != nil {
		return 0, err
	}
	if err := items.EmitItemChange(ctx, tx, &before, after, actor.UserID, cmid); err != nil {
		return 0, err
	}
	return ver, nil
}

// checkArchivable refuses an item that may not be archived (cur is locked
// and not archived). The intake gate comes first: a declined request sits in
// a cancelled status, a pending one in backlog, and both answer
// item_in_intake rather than archive_not_closed.
func checkArchivable(ctx context.Context, q *dbq.Queries, cur items.Row) error {
	if e := items.GateIntake(cur); e != nil {
		return e
	}
	st, err := q.GetStatusInfo(ctx, cur.StatusID)
	if err != nil {
		return fmt.Errorf("archive: status: %w", err)
	}
	if !Closed(st.Category) {
		return ErrNotClosed()
	}
	open, err := HasOpenSubtasks(ctx, q, cur.ID)
	if err != nil {
		return err
	}
	if open {
		return ErrHasOpenSubtasks()
	}
	return nil
}

// HasOpenSubtasks reports whether the item has a sub-task that is live (not
// deleted), not archived and not closed (projects.IsNotClosedCategory:
// backlog, unstarted, started, review or awaiting_confirmation, ruling F7; a
// sub-task waiting for the requester is unfinished work). Such a parent is not
// archivable (Ruling B3): manual archive answers 409 has_open_subtasks,
// archive-closed and auto-archive skip it. The caller holds the project
// lock, so no sub-task changes status or parent meanwhile.
func HasOpenSubtasks(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) (bool, error) {
	open, err := openSubtaskParents(ctx, q, []uuid.UUID{itemID})
	if err != nil {
		return false, err
	}
	return open[itemID], nil
}

// openSubtaskParents returns which of the given items have an open sub-task
// (see HasOpenSubtasks), in one query.
func openSubtaskParents(ctx context.Context, q *dbq.Queries, ids []uuid.UUID) (map[uuid.UUID]bool, error) {
	out := map[uuid.UUID]bool{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := q.ListSubtaskCategories(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("archive: sub-task categories: %w", err)
	}
	for _, r := range rows {
		if projects.IsNotClosedCategory(r.Category) {
			out[r.ParentID] = true
		}
	}
	return out, nil
}

// setArchived sets archived_at and bumps the version of a locked, archivable
// item, and returns the new version and archived_at.
func setArchived(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) (int64, time.Time, error) {
	r, err := q.SetItemArchived(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, time.Time{}, fmt.Errorf("archive: item %s is not live and unarchived under its lock", itemID)
	}
	if err != nil {
		return 0, time.Time{}, fmt.Errorf("archive: set archived: %w", err)
	}
	return r.Version, r.ArchivedAt.Time, nil
}

// ImportedArchive is one item ArchiveImported archives, with the original
// archive time.
type ImportedArchive struct {
	ItemID uuid.UUID
	At     time.Time
}

// ArchiveImported archives items the import just inserted that were
// archived at their source (Linear "Archived"), with archived_at = At, the
// original time, in one statement. The caller's tx is the import's: it holds
// the project lock (RequireWrite) and emits one project.resync at the end,
// so nothing is emitted or logged here (the items' activity stays
// "imported"). Each item must be live, not archived, not an open intake
// request and in a done or cancelled status, like any archived item
// (Reconcile restores an archived item in an open status); otherwise an
// error, and the caller rolls back. The caller also leaves out a parent with
// an open sub-task (Ruling B3). The version is bumped and updated_at is the
// import time.
func ArchiveImported(ctx context.Context, tx pgx.Tx, list []ImportedArchive) error {
	if len(list) == 0 {
		return nil
	}
	p := dbq.SetItemsArchivedAtParams{Categories: closedCategories}
	for _, a := range list {
		p.Ids = append(p.Ids, a.ItemID)
		p.Ats = append(p.Ats, pgtype.Timestamptz{Time: a.At, Valid: true})
	}
	n, err := dbq.New(tx).SetItemsArchivedAt(ctx, p)
	if err != nil {
		return fmt.Errorf("archive: archive imported: %w", err)
	}
	if int(n) != len(list) {
		return fmt.Errorf("archive: %d of %d imported items are not live, unarchived, closed board items", len(list)-int(n), len(list))
	}
	return nil
}

// UnarchiveItem restores an archived item to the board and returns its
// version. The caller's tx holds the project lock; the item row is locked
// here. An item that is not archived answers its current version and writes
// nothing. Otherwise archived_at is cleared, unarchived_at set to now()
// (Ruling B2: the auto-archive clock restarts), the version bumped (always,
// so the client's deletedItems tombstone never holds the item back), the
// activity "unarchived" logged and item.created emitted with the new
// version. The item keeps its status and sort key. items.ErrNotFound when the
// item is missing or deleted.
func UnarchiveItem(ctx context.Context, tx pgx.Tx, actor items.Actor, itemID uuid.UUID, cmid string) (int64, error) {
	q := dbq.New(tx)
	cur, err := items.LockLean(ctx, q, itemID)
	if err != nil {
		return 0, err
	}
	if !cur.ArchivedAt.Valid {
		return cur.Version, nil
	}
	before, err := items.Load(ctx, q, itemID)
	if err != nil {
		return 0, err
	}
	r, err := q.SetItemUnarchived(ctx, itemID)
	if err != nil {
		return 0, fmt.Errorf("archive: set unarchived: %w", err)
	}
	ver := r.Version
	if err := items.LogActivity(ctx, tx, cur.ProjectID, &cur.ID, actor.UserID, label(actor), KindUnarchived, nil); err != nil {
		return 0, err
	}
	after, err := items.Load(ctx, q, itemID)
	if err != nil {
		return 0, err
	}
	if err := items.EmitItemChange(ctx, tx, &before, after, actor.UserID, cmid); err != nil {
		return 0, err
	}
	return ver, nil
}
