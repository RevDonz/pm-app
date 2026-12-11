package archive

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
)

// ResyncReasonReconcile is the project.resync reason of a quiet reconcile
// (more than items.BulkThreshold items restored in one transaction).
const ResyncReasonReconcile = "reconcile"

// reconcileBatch bounds one reconcile transaction; a project with more
// items runs further transactions in the same call.
const reconcileBatch = 500

// maxReconcileRounds bounds the transactions of one project per call, so a
// call always ends; whatever is left waits for the next call (the hourly
// auto-archive round).
const maxReconcileRounds = 20

// Reconcile restores to the board, as the system actor, every live archived
// item whose status category is not done or cancelled, and returns how many
// it restored (spec §5.0.6 "Rekonsiliasi saat maju lagi"). Such items exist
// only after a rollback window: the Fase 1.1 api ignores archived_at, shows
// archived items on the board and may move them. Deleted items are left
// alone. Archived projects are included.
//
// Each item is restored like UnarchiveItem (archived_at cleared,
// unarchived_at = now() restarting the auto-archive clock, version bump,
// activity "unarchived" labelled "Sistem", item.created through the
// routing), at most reconcileBatch items per transaction, with the bulk rule
// (spec §5.0.5a): above items.BulkThreshold one project.resync instead.
// Every transaction takes the project lock first and selects its items under
// it, so two api instances starting at once, or the start-up call racing the
// hourly job, restore every item once. It runs when the api starts (after
// db.Migrate, in the background) and at the start of every auto-archive
// round. notify (the dispatcher's Notify; nil for none) is called after each
// commit that restored something. A failing project is logged and does not
// stop the others; the errors are joined.
//
// Intended (AppSec ruling on T18): the archive only holds closed work, so ANY
// archived item outside done/cancelled is restored, whatever moved it there.
// Today only a rolled-back api can: statuses.Update refuses a category change
// of a status that holds any work_items row (archived ones included). Should
// that rule ever allow a closed→open category change, Reconcile would restore
// that status's archived items on its next run, which is the wanted result.
func Reconcile(ctx context.Context, pool *pgxpool.Pool, notify func()) (int, error) {
	pids, err := dbq.New(pool).ListReconcileProjects(ctx, closedCategories)
	if err != nil {
		return 0, fmt.Errorf("archive: list reconcile projects: %w", err)
	}
	return reconcileEach(ctx, pool, notify, pids, "reconcile", reconcileProject)
}

// reconcileEach runs step (at most reconcileBatch items per transaction) for
// each project, up to maxReconcileRounds transactions per project, and
// returns how many items the steps changed. notify is called after each
// commit that changed something. A failing project is logged and does not
// stop the others; the errors are joined.
func reconcileEach(ctx context.Context, pool *pgxpool.Pool, notify func(), pids []uuid.UUID, what string,
	step func(ctx context.Context, tx pgx.Tx, projectID uuid.UUID) (int, error)) (int, error) {
	total := 0
	var errs []error
	for _, pid := range pids {
		for range maxReconcileRounds {
			if ctx.Err() != nil {
				return total, errors.Join(append(errs, ctx.Err())...)
			}
			var n int
			err := db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
				var err error
				n, err = step(ctx, tx, pid)
				if err == nil && n > 0 && notify != nil {
					db.OnCommit(ctx, notify)
				}
				return err
			})
			if err != nil {
				slog.Error("archive: "+what+" project", "project", pid, "err", err)
				errs = append(errs, fmt.Errorf("archive: %s project %s: %w", what, pid, err))
				break
			}
			total += n
			if n < reconcileBatch {
				break
			}
		}
	}
	return total, errors.Join(errs...)
}

// reconcileProject restores at most reconcileBatch items of one project in
// tx and returns how many.
func reconcileProject(ctx context.Context, tx pgx.Tx, projectID uuid.UUID) (int, error) {
	q := dbq.New(tx)
	if _, err := q.LockProject(ctx, projectID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, nil // deleted meanwhile
		}
		return 0, fmt.Errorf("lock project: %w", err)
	}
	locked, err := q.LockReconcileCandidates(ctx, dbq.LockReconcileCandidatesParams{
		ProjectID: projectID, Categories: closedCategories, Lim: reconcileBatch,
	})
	if err != nil {
		return 0, fmt.Errorf("lock candidates: %w", err)
	}
	rows := make([]items.Row, len(locked))
	for i, r := range locked {
		rows[i] = items.Row(r)
	}
	befores, err := items.LoadRows(ctx, q, projectID, rows)
	if err != nil {
		return 0, err
	}
	b := items.NewBulkEmitter(projectID, len(befores))
	lbl := label(systemActor)
	for _, before := range befores {
		// The version is bumped here, before the emitter sees the change
		// (ruling F18).
		r, err := q.SetItemUnarchived(ctx, before.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, fmt.Errorf("item %s is not live and archived under its lock", before.ID)
		}
		if err != nil {
			return 0, fmt.Errorf("set unarchived: %w", err)
		}
		if err := b.LogActivity(ctx, tx, before.ID, systemActor.UserID, lbl, KindUnarchived, nil); err != nil {
			return 0, err
		}
		// SetItemUnarchived changes archived_at, unarchived_at (not in the
		// DTO), version and updated_at.
		after := before
		after.Version, after.ArchivedAt, after.UpdatedAt = r.Version, nil, r.UpdatedAt.Time
		if err := b.Change(ctx, tx, &before, after, systemActor.UserID, ""); err != nil {
			return 0, err
		}
	}
	if err := b.Finish(ctx, tx, systemActor.UserID, "", ResyncReasonReconcile); err != nil {
		return 0, err
	}
	return len(befores), nil
}
