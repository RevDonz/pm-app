package webhooks

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db/dbq"
)

// keepDeliveries is how many attempts the delivery log keeps per webhook.
const keepDeliveries = 100

// trimBatch is the most rows one DELETE of the delivery log touches.
var trimBatch int32 = 5000

// DetectGaps records a gap for every webhook, in any state, whose next events
// are no longer in the log, and returns how many it found: after the hard
// limit of events.Prune, or after a Fase 2 image, which prunes by time only,
// ran for a while. The receiver is told by a webhook.gap before its next
// event. The worker makes the same check at the start of each round; this one
// also reaches webhooks that have nothing to send or are stopped.
func DetectGaps(ctx context.Context, pool *pgxpool.Pool) (int, error) {
	return detectGaps(ctx, pool, time.Now())
}

func detectGaps(ctx context.Context, pool *pgxpool.Pool, now time.Time) (int, error) {
	q := dbq.New(pool)
	gaps, err := q.ListWebhookGaps(ctx)
	if err != nil {
		return 0, fmt.Errorf("webhooks: list gaps: %w", err)
	}
	found := 0
	for _, g := range gaps {
		_, err := q.RecordWebhookGap(ctx, dbq.RecordWebhookGapParams{ID: g.ID, Version: g.Version, Prev: g.LastSeq, ToSeq: g.ToSeq, At: tstz(now)})
		if errors.Is(err, pgx.ErrNoRows) { // moved on or changed meanwhile: the next check decides
			continue
		}
		if err != nil {
			return found, fmt.Errorf("webhooks: record gap: %w", err)
		}
		found++
		logGap(g.ID, g.ProjectID, g.LastSeq+1, g.ToSeq)
	}
	return found, nil
}

func logGap(webhookID, projectID fmt.Stringer, from, to int64) {
	slog.Warn("webhook events no longer in the log, gap recorded", "webhook_id", webhookID, "project_id", projectID, "from_seq", from, "to_seq", to)
}

// AfterRestore pauses every webhook (paused_reason restore) and moves its
// cursor to the project's seq, with the events in between recorded as a gap
// with reason restore. It returns how many webhooks there are. Call it right
// after events.BumpSeqAfterRestore, before the api serves (G45).
func AfterRestore(ctx context.Context, pool *pgxpool.Pool) (int64, error) {
	n, err := dbq.New(pool).PauseWebhooksAfterRestore(ctx)
	if err != nil {
		return 0, fmt.Errorf("webhooks: after restore: %w", err)
	}
	return n, nil
}

// Housekeep stops active webhooks whose owner lost access (the worker sees
// that only when there is something to send), records gaps, and trims the
// delivery log to the newest 100 attempts per webhook. A step that fails does
// not keep the others from running.
func Housekeep(ctx context.Context, pool *pgxpool.Pool, now time.Time) error {
	_, gaps := detectGaps(ctx, pool, now)
	return errors.Join(stopWithoutOwner(ctx, pool), gaps, trimDeliveries(ctx, pool))
}

func stopWithoutOwner(ctx context.Context, pool *pgxpool.Pool) error {
	q := dbq.New(pool)
	rows, err := q.ListWebhooksWithoutOwner(ctx)
	if err != nil {
		return fmt.Errorf("webhooks: list webhooks without owner: %w", err)
	}
	for _, r := range rows {
		if err := markOwnerLost(ctx, q, r.ID, r.ProjectID, r.Version); err != nil {
			return err
		}
	}
	return nil
}

func trimDeliveries(ctx context.Context, pool *pgxpool.Pool) error {
	q := dbq.New(pool)
	ids, err := q.ListWebhookIDs(ctx)
	if err != nil {
		return fmt.Errorf("webhooks: list webhooks: %w", err)
	}
	for _, id := range ids {
		for {
			n, err := q.TrimWebhookDeliveries(ctx, dbq.TrimWebhookDeliveriesParams{WebhookID: id, Keep: keepDeliveries, BatchSize: trimBatch})
			if err != nil {
				return fmt.Errorf("webhooks: trim deliveries: %w", err)
			}
			if n < int64(trimBatch) {
				break
			}
		}
	}
	return nil
}
