package pages

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/rank"
)

// TrashRetention is how long a deleted page stays in the trash before the
// page-housekeeping job purges it.
const TrashRetention = 30 * 24 * time.Hour

func errDeleteForbidden() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Hanya pembuat halaman atau admin yang bisa menghapusnya."}
}

// TrashedMeta is a page in the trash: Meta plus when and by whom.
type TrashedMeta struct {
	Meta
	DeletedAt time.Time  `json:"deleted_at"`
	DeletedBy *uuid.UUID `json:"deleted_by"`
}

// Delete moves a live page and its live sub-pages to the trash as one batch
// (one new delete_batch, deleted_by, version + 1 each), deletes their collab
// grants and emits one page.deleted {"id"} per page carrying its new version
// (P30), the parent first. Only the page's creator or an admin may delete
// (403). The caller took the project lock (requirePageWrite).
func Delete(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID, cmid string) error {
	q := dbq.New(tx)
	cur, err := q.LockPage(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrPageNotFound()
	}
	if err != nil {
		return fmt.Errorf("pages: lock: %w", err)
	}
	if user.Role != "admin" && (cur.CreatedBy == nil || *cur.CreatedBy != user.ID) {
		return errDeleteForbidden()
	}
	children, err := q.LockLiveChildPages(ctx, dbq.LockLiveChildPagesParams{ProjectID: cur.ProjectID, ParentID: id})
	if err != nil {
		return fmt.Errorf("pages: lock children: %w", err)
	}
	ids := append([]uuid.UUID{id}, children...)
	batch, err := uuid.NewV7()
	if err != nil {
		return err
	}
	rows, err := q.SoftDeletePages(ctx, dbq.SoftDeletePagesParams{DeletedBy: user.ID, DeleteBatch: batch, Ids: ids})
	if err != nil {
		return fmt.Errorf("pages: soft delete: %w", err)
	}
	version := make(map[uuid.UUID]int64, len(rows))
	for _, r := range rows {
		version[r.ID] = r.Version
	}
	if err := q.DeleteCollabGrantsForPages(ctx, ids); err != nil {
		return fmt.Errorf("pages: delete grants: %w", err)
	}
	if err := audit.Log(ctx, tx, audit.Event{Action: "page.deleted", ActorID: user.ID, ActorLabel: user.ActorLabel(), TargetType: "page", TargetID: id, ProjectID: cur.ProjectID,
		Data: map[string]any{"title": cur.Title, "count": len(ids)}}); err != nil {
		return err
	}
	for _, pid := range ids {
		b, err := json.Marshal(map[string]uuid.UUID{"id": pid})
		if err != nil {
			return err
		}
		if _, err := events.Emit(ctx, tx, events.Event{
			ProjectID: cur.ProjectID, Type: events.PageDeleted, EntityID: pid, Version: version[pid],
			ClientMutationID: cmid, ActorUserID: &user.ID, Payload: b,
		}); err != nil {
			return err
		}
	}
	return nil
}

// Restore takes a page out of the trash together with its whole delete
// batch and emits one page.restored (Meta) per page, parents first. A live
// page is an idempotent no-op (P21: current Meta, no event). Each page keeps
// its parent and order, except that a page whose parent is not restored with
// it and is no longer a live top-level page of the project (still in the
// trash, purged, itself a sub-page by now: one level, G16; or public and not
// one user may move it under: mayPlaceUnder, mayMoveUnder) goes to the top
// level after the last page; movedToTop reports that for the requested
// page. A kept key that a live sibling took meanwhile is moved just after
// it. A page deleted more than TrashRetention ago is 404 page_not_found,
// like a purged one. Restoring past MaxPagesPerProject live pages is 409
// too_many_pages.
// The caller took the lock of the page's project, projectID.
func Restore(ctx context.Context, tx pgx.Tx, projectID, id uuid.UUID, user auth.User, cmid string) (Meta, bool, error) {
	actor := user.ID
	q := dbq.New(tx)
	cur, err := q.LockPageAny(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return Meta{}, false, ErrPageNotFound()
	}
	if err != nil {
		return Meta{}, false, fmt.Errorf("pages: lock: %w", err)
	}
	pid := projectID
	// Past the trash window (not purged yet): gone, like the trash list.
	if cur.DeletedAt.Valid && cur.DeletedAt.Time.Before(time.Now().Add(-TrashRetention)) {
		return Meta{}, false, ErrPageNotFound()
	}
	if !cur.DeletedAt.Valid {
		live, err := q.GetPageMeta(ctx, id)
		if err != nil {
			return Meta{}, false, err
		}
		return toMeta(live), false, nil
	}
	batch := []dbq.LockDeleteBatchRow{{ID: cur.ID, ParentID: cur.ParentID, SortKey: cur.SortKey, CreatedBy: cur.CreatedBy}}
	if cur.DeleteBatch != nil {
		if batch, err = q.LockDeleteBatch(ctx, dbq.LockDeleteBatchParams{ProjectID: pid, DeleteBatch: *cur.DeleteBatch}); err != nil {
			return Meta{}, false, fmt.Errorf("pages: lock batch: %w", err)
		}
	}
	n, err := q.CountLiveProjectPages(ctx, pid)
	if err != nil {
		return Meta{}, false, fmt.Errorf("pages: count: %w", err)
	}
	if n+int64(len(batch)) > MaxPagesPerProject {
		return Meta{}, false, errTooManyPages(projectID)
	}
	inBatch := make(map[uuid.UUID]bool, len(batch))
	for _, p := range batch {
		inBatch[p.ID] = true
	}
	var out Meta
	var movedToTop bool
	for _, p := range batch {
		parent, key, moved, err := restoredPlace(ctx, q, pid, p, inBatch, user)
		if err != nil {
			return Meta{}, false, err
		}
		r, err := q.RestorePage(ctx, dbq.RestorePageParams{ID: p.ID, ParentID: parent, SortKey: key})
		if err != nil {
			return Meta{}, false, fmt.Errorf("pages: restore: %w", err)
		}
		m := toMeta(r)
		if err := emit(ctx, tx, events.PageRestored, m, m, actor, cmid); err != nil {
			return Meta{}, false, err
		}
		if p.ID == id {
			out, movedToTop = m, moved
		}
	}
	if err := audit.Log(ctx, tx, audit.Event{Action: "page.restored", ActorID: actor, ActorLabel: user.ActorLabel(), TargetType: "page", TargetID: id, ProjectID: pid,
		Data: map[string]any{"title": out.Title, "count": len(batch)}}); err != nil {
		return Meta{}, false, err
	}
	return out, movedToTop, nil
}

// restoredPlace decides where a page of a restored batch goes (see Restore).
func restoredPlace(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, p dbq.LockDeleteBatchRow, inBatch map[uuid.UUID]bool, user auth.User) (*uuid.UUID, string, bool, error) {
	parent, key := p.ParentID, p.SortKey
	moved := false
	if parent != nil && !inBatch[*parent] {
		pr, err := q.GetLivePageParent(ctx, dbq.GetLivePageParentParams{ID: *parent, ProjectID: projectID})
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			moved = true
		case err != nil:
			return nil, "", false, fmt.Errorf("pages: restore parent: %w", err)
		case pr.ParentID != nil, !mayPlaceUnder(user, pr), !mayMoveUnder(user, pr, p.CreatedBy):
			moved = true
		}
	}
	if moved {
		last, err := q.LastSiblingSortKey(ctx, dbq.LastSiblingSortKeyParams{ProjectID: projectID, ExceptID: p.ID})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, "", false, fmt.Errorf("pages: last key: %w", err)
		}
		key, err = rank.After(last)
		return nil, key, true, err
	}
	taken, err := q.SiblingKeyTaken(ctx, dbq.SiblingKeyTakenParams{ProjectID: projectID, ParentID: parent, SortKey: key})
	if err != nil {
		return nil, "", false, fmt.Errorf("pages: key taken: %w", err)
	}
	if taken {
		next, err := q.NextSiblingSortKey(ctx, dbq.NextSiblingSortKeyParams{ProjectID: projectID, ParentID: parent, ExceptID: p.ID, AfterKey: key})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, "", false, fmt.Errorf("pages: next key: %w", err)
		}
		if key, err = rank.Between(key, next); err != nil {
			return nil, "", false, err
		}
	}
	return parent, key, false, nil
}

// listTrash returns the project's trash (deleted within TrashRetention),
// newest first. The two queries run in the caller's REPEATABLE READ tx, so
// they see the same rows.
func listTrash(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]TrashedMeta, error) {
	rows, err := q.ListProjectTrashPages(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("pages: trash: %w", err)
	}
	dels, err := q.ListProjectTrashDeletions(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("pages: trash deletions: %w", err)
	}
	byID := make(map[uuid.UUID]dbq.ListProjectTrashDeletionsRow, len(dels))
	for _, d := range dels {
		byID[d.ID] = d
	}
	out := make([]TrashedMeta, 0, len(rows))
	for _, r := range rows {
		d := byID[r.ID]
		out = append(out, TrashedMeta{Meta: toMeta(r), DeletedAt: d.DeletedAt.Time, DeletedBy: d.DeletedBy})
	}
	return out, nil
}
