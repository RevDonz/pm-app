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
	var errs []error
	for _, g := range gaps {
		_, err := q.RecordWebhookGap(ctx, dbq.RecordWebhookGapParams{ID: g.ID, Version: g.Version, Prev: g.LastSeq, ToSeq: g.ToSeq, At: tstz(now)})
		if errors.Is(err, pgx.ErrNoRows) { // moved on or changed meanwhile: the next check decides
			continue
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("webhooks: record gap of %s: %w", g.ID, err))
			continue
		}
		found++
		logGap(g.ID, g.ProjectID, g.LastSeq+1, g.ToSeq)
	}
	return found, errors.Join(errs...)
}

func logGap(webhookID, projectID fmt.Stringer, from, to int64) {
	slog.Warn("webhook events no longer in the log, gap recorded", "webhook_id", webhookID, "project_id", projectID, "from_seq", from, "to_seq", to)
}

// AfterRestore pauses every webhook (paused_reason restore) and moves its
// cursor to the project's seq, with the events in between recorded as a gap
// with reason restore. It returns how many webhooks there are. Call it right
// after events.BumpSeqAfterRestore, in the same transaction, before the api
// serves (G45): a moved seq with webhooks still active would be a hole they
// deliver past.
func AfterRestore(ctx context.Context, q dbq.DBTX) (int64, error) {
	n, err := dbq.New(q).PauseWebhooksAfterRestore(ctx)
	if err != nil {
		return 0, fmt.Errorf("webhooks: after restore: %w", err)
	}
	return n, nil
}

// Restored is a webhook the operator must look at after a restore. Host is
// all of the URL that may be shown.
type Restored struct{ ProjectKey, Host, OwnerEmail string }

// ListRestored lists the webhooks AfterRestore paused, by project.
func ListRestored(ctx context.Context, q dbq.DBTX) ([]Restored, error) {
	rows, err := dbq.New(q).ListRestoredWebhooks(ctx)
	if err != nil {
		return nil, fmt.Errorf("webhooks: list restored: %w", err)
	}
	out := make([]Restored, len(rows))
	for i, r := range rows {
		out[i] = Restored{ProjectKey: r.ProjectKey, Host: noticeHost(r.Url), OwnerEmail: r.OwnerEmail}
	}
	return out, nil
}

// Housekeep stops active webhooks whose owner lost access (the worker sees
// that only when there is something to send), records gaps, and trims the
// delivery log to the newest 100 attempts per webhook. An error, of a step or
// of one webhook, does not keep the rest from being done; all are returned.
func Housekeep(ctx context.Context, pool *pgxpool.Pool, now time.Time) error {
	owners := stopWithoutOwner(ctx, pool)
	_, gaps := detectGaps(ctx, pool, now)
	return errors.Join(owners, gaps, trimDeliveries(ctx, pool))
}

func stopWithoutOwner(ctx context.Context, pool *pgxpool.Pool) error {
	q := dbq.New(pool)
	rows, err := q.ListWebhooksWithoutOwner(ctx)
	if err != nil {
		return fmt.Errorf("webhooks: list webhooks without owner: %w", err)
	}
	var errs []error
	for _, r := range rows {
		if err := markOwnerLost(ctx, q, r.ID, r.ProjectID, r.Version); err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", r.ID, err))
		}
	}
	return errors.Join(errs...)
}

func trimDeliveries(ctx context.Context, pool *pgxpool.Pool) error {
	q := dbq.New(pool)
	ids, err := q.ListWebhookIDs(ctx)
	if err != nil {
		return fmt.Errorf("webhooks: list webhooks: %w", err)
	}
	var errs []error
	for _, id := range ids {
		for {
			n, err := q.TrimWebhookDeliveries(ctx, dbq.TrimWebhookDeliveriesParams{WebhookID: id, Keep: keepDeliveries, BatchSize: trimBatch})
			if err != nil {
				errs = append(errs, fmt.Errorf("webhooks: trim deliveries of %s: %w", id, err))
			}
			if n < int64(trimBatch) { // also after an error
				break
			}
		}
	}
	return errors.Join(errs...)
}
