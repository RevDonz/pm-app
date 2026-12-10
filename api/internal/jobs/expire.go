// Package jobs holds the periodic background jobs: auto-closing unanswered
// requester confirmations and pruning old sync events. Runner schedules them
// and keeps two api containers (a deploy overlap) from running one at once.
package jobs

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
	"pmapp/internal/items"
	"pmapp/internal/projects"
	"pmapp/internal/workflow"
)

const (
	maxExpireBatches = 10
)

// ExpireDue closes the awaiting items whose pending confirmation expired at or
// before now, moving each to its project's done status as the system actor.
// It returns the number of real transitions.
//
// Due rows are read without any lock (a lock taken here would invert
// workflow.Move's project, item, confirmation order and could deadlock with a
// requester click). Each row then runs in its own transaction through Move,
// whose locks and ErrStale recheck guarantee a single effect even when two
// runners, or a requester, race for the same round. Move also wakes the
// dispatcher after commit, through the dispatcher wf was built with.
func ExpireDue(ctx context.Context, pool *pgxpool.Pool, wf *workflow.Service, now time.Time) (int, error) {
	q := dbq.New(pool)
	tried := []uuid.UUID{}
	done := 0
	var errs []error
	for range maxExpireBatches {
		due, err := q.ListDueConfirmations(ctx, dbq.ListDueConfirmationsParams{
			Now: pgtype.Timestamptz{Time: now, Valid: true}, Tried: tried,
		})
		if err != nil {
			return done, errors.Join(append(errs, fmt.Errorf("jobs: list due confirmations: %w", err))...)
		}
		if len(due) == 0 {
			break
		}
		handled := 0
		for _, row := range due {
			if ctx.Err() != nil {
				return done, ctx.Err()
			}
			tried = append(tried, row.ID)
			ok, err := expireOne(ctx, pool, wf, row.ID, row.ItemID)
			if err != nil {
				slog.Error("jobs: expire confirmation", "confirmation", row.ID, "item", row.ItemID, "err", err)
				errs = append(errs, err)
				continue
			}
			if ok {
				handled++
			}
		}
		done += handled
		if handled == 0 {
			break
		}
	}
	return done, errors.Join(errs...)
}

// expireOne reports whether this call made the transition. ErrStale and a
// vanished item mean someone else already handled the round.
func expireOne(ctx context.Context, pool *pgxpool.Pool, wf *workflow.Service, confID, itemID uuid.UUID) (bool, error) {
	err := db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		pid, err := q.GetItemProjectID(ctx, itemID)
		if errors.Is(err, pgx.ErrNoRows) {
			return workflow.ErrNotFound
		}
		if err != nil {
			return err
		}
		doneSt, err := projects.StatusByCategory(ctx, q, pid, "done")
		if err != nil {
			return fmt.Errorf("done status: %w", err)
		}
		_, err = wf.Move(ctx, tx, workflow.MoveInput{
			ItemID:               itemID,
			ToStatusID:           doneSt.ID,
			Actor:                items.Actor{Kind: "system", Label: "Sistem"},
			ExpectConfirmationID: &confID,
		})
		return err
	})
	if errors.Is(err, workflow.ErrStale) || errors.Is(err, workflow.ErrNotFound) {
		return false, nil
	}
	return err == nil, err
}
