package intake

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/wib"
	"pmapp/internal/workflow"
)

// unsnoozeBatch bounds one pass; the job runs every 10 minutes and a later
// tick takes the rest.
const unsnoozeBatch = 500

// Unsnooze returns the snoozed requests whose WIB date is today (wib.Today of
// now) or earlier to pending, as the system actor (label "Sistem", no user):
// activity intake_reopened and one intake.updated each. It returns how many
// it reopened.
//
// Due ids are read without a lock; each request then runs in its own
// transaction through workflow.UnsnoozeDue, which takes the project and item
// locks and rechecks the state and date, so two overlapping api instances
// (the job's advisory lock normally prevents that) or a member's accept or
// re-snooze racing the job give one effect. A failure is logged and does not
// stop the others; the errors are joined.
func Unsnooze(ctx context.Context, pool *pgxpool.Pool, wf *workflow.Service, now time.Time) (int, error) {
	today := wib.Today(now)
	// The date column compares by calendar date: pass the WIB date as UTC midnight.
	y, m, d := today.Date()
	day := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	due, err := dbq.New(pool).ListDueSnoozedIntake(ctx, dbq.ListDueSnoozedIntakeParams{
		Today: pgtype.Date{Time: day, Valid: true}, Lim: unsnoozeBatch,
	})
	if err != nil {
		return 0, fmt.Errorf("intake: list due snoozed: %w", err)
	}
	n := 0
	var errs []error
	for _, id := range due {
		if ctx.Err() != nil {
			return n, ctx.Err()
		}
		ok, err := unsnoozeOne(ctx, pool, wf, id, today)
		if err != nil {
			slog.Error("jobs: unsnooze intake", "item", id, "err", err)
			errs = append(errs, err)
			continue
		}
		if ok {
			n++
		}
	}
	return n, errors.Join(errs...)
}

func unsnoozeOne(ctx context.Context, pool *pgxpool.Pool, wf *workflow.Service, id uuid.UUID, today time.Time) (bool, error) {
	var ok bool
	err := db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		ok, err = wf.UnsnoozeDue(ctx, tx, id, today)
		return err
	})
	return ok && err == nil, err
}
