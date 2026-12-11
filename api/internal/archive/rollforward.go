package archive

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
	"pmapp/internal/workflow"
)

// RollForwardResult counts what one roll-forward run repaired.
type RollForwardResult struct {
	// Restored is the archived items put back on the board (Reconcile).
	Restored int
	// Accepted is the stranded intake requests accepted (ReconcileIntake).
	Accepted int
	// Memberships is the module memberships of deleted items removed.
	Memberships int64
}

// RollForward is the reconcile after a rollback window (spec §5.0.6
// "Rekonsiliasi saat maju lagi"), run when the api starts and at the start
// of every auto-archive round: Reconcile (archived items a Fase 1.1 api
// moved out of Selesai/Dibatalkan), ReconcileIntake (intake requests it
// moved), then the module memberships of items it deleted. Every step runs
// even when an earlier one failed; the errors are joined.
func RollForward(ctx context.Context, pool *pgxpool.Pool, notify func()) (RollForwardResult, error) {
	var res RollForwardResult
	var errs []error
	var err error
	if res.Restored, err = Reconcile(ctx, pool, notify); err != nil {
		errs = append(errs, err)
	}
	if res.Accepted, err = ReconcileIntake(ctx, pool, notify); err != nil {
		errs = append(errs, err)
	}
	if res.Memberships, err = sweepModuleMemberships(ctx, pool); err != nil {
		errs = append(errs, err)
	}
	return res, errors.Join(errs...)
}

// membershipBatch bounds one statement of the module-membership sweep; at
// most maxReconcileRounds of them run per call, the rest waits for the next
// round.
const membershipBatch = 1000

// reconcileProjectsPerCall bounds the projects ReconcileIntake visits per
// call; the rest waits for the next round.
const reconcileProjectsPerCall = 200

// sweepModuleMemberships removes the memberships left on soft-deleted items,
// membershipBatch per statement (each its own short transaction), and
// returns how many. Rows a module delete holds are skipped, never waited on
// (DeleteDeletedItemsModuleMemberships), so the sweep cannot deadlock with
// it; they are gone with the module anyway.
func sweepModuleMemberships(ctx context.Context, pool *pgxpool.Pool) (int64, error) {
	q := dbq.New(pool)
	var total int64
	for range maxReconcileRounds {
		n, err := q.DeleteDeletedItemsModuleMemberships(ctx, membershipBatch)
		total += n
		if err != nil {
			return total, fmt.Errorf("archive: sweep module memberships: %w", err)
		}
		if n < membershipBatch {
			break
		}
	}
	return total, nil
}

// ReconcileIntake accepts, as the system actor, every live intake request a
// rolled-back Fase 1.1 api moved out of where intake keeps it (final review
// I1; the predicate is ListIntakeReconcileProjects'), and returns how many.
// The 1.1 board shows intake requests, so a member may have started one,
// finished it, or moved it to Menunggu Konfirmasi (a round and an email
// followed); back on Fase 2 such a request would sit in the Intake tab where
// Terima refuses a closed status and archive refuses intake.
//
// Each request is accepted where it stands, like AcceptIntake without a
// status change: intake_state accepted (snooze date and decline key
// cleared), a version bump, the activity intake_accepted labelled "Sistem",
// and its event through the routing (intake → board: item.created; a
// declined request was in no client's store, so the same item.created adds
// it). The status, any confirmation round and its emails are left alone. The
// shape is Reconcile's: per project under the project lock, items locked in
// id order, at most reconcileBatch per transaction, the bulk rule above
// items.BulkThreshold (one project.resync {"reason":"reconcile"}).
func ReconcileIntake(ctx context.Context, pool *pgxpool.Pool, notify func()) (int, error) {
	pids, err := dbq.New(pool).ListIntakeReconcileProjects(ctx, reconcileProjectsPerCall)
	if err != nil {
		return 0, fmt.Errorf("archive: list intake reconcile projects: %w", err)
	}
	return reconcileEach(ctx, pool, notify, pids, "reconcile intake", reconcileIntakeProject)
}

// reconcileIntakeProject accepts at most reconcileBatch stranded requests of
// one project in tx and returns how many.
func reconcileIntakeProject(ctx context.Context, tx pgx.Tx, projectID uuid.UUID) (int, error) {
	q := dbq.New(tx)
	if _, err := q.LockProject(ctx, projectID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, nil // deleted meanwhile
		}
		return 0, fmt.Errorf("lock project: %w", err)
	}
	locked, err := q.LockIntakeReconcileCandidates(ctx, dbq.LockIntakeReconcileCandidatesParams{
		ProjectID: projectID, Lim: reconcileBatch,
	})
	if err != nil {
		return 0, fmt.Errorf("lock intake candidates: %w", err)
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
	accepted := items.IntakeAccepted
	for _, before := range befores {
		// The version is bumped here, before the emitter sees the change
		// (ruling F18).
		r, err := q.SetIntakeReconciled(ctx, before.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, fmt.Errorf("item %s left intake under its lock", before.ID)
		}
		if err != nil {
			return 0, fmt.Errorf("set intake accepted: %w", err)
		}
		if err := b.LogActivity(ctx, tx, before.ID, systemActor.UserID, lbl, workflow.KindIntakeAccepted, nil); err != nil {
			return 0, err
		}
		// SetIntakeReconciled changes intake_state, the snooze date, the
		// decline key (not in the DTO), version and updated_at.
		after := before
		after.Version, after.IntakeState, after.IntakeSnoozedUntil, after.UpdatedAt = r.Version, &accepted, nil, r.UpdatedAt.Time
		if err := b.Change(ctx, tx, &before, after, systemActor.UserID, ""); err != nil {
			return 0, err
		}
	}
	if err := b.Finish(ctx, tx, systemActor.UserID, "", ResyncReasonReconcile); err != nil {
		return 0, err
	}
	return len(befores), nil
}
