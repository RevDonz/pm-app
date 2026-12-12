package pages

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db/dbq"
)

// Retention of the page-housekeeping job (spec §5.0.5, §5.6.1, P22).
const (
	RevisionRetention   = 30 * 24 * time.Hour
	MaxRevisionsPerPage = 200
	MentionLogRetention = 24 * time.Hour
	// purgeBatchSize bounds the pages one purge DELETE removes (their
	// revisions, grants and notifications cascade), to keep locks short.
	purgeBatchSize = 500
)

// HousekeepResult counts what one Housekeep run removed.
type HousekeepResult struct {
	Purged, Revisions, MentionLog, Grants int64
}

func ts(t time.Time) pgtype.Timestamptz { return pgtype.Timestamptz{Time: t, Valid: true} }

// Housekeep is the page-housekeeping job: purge pages deleted more than
// TrashRetention ago (revisions, grants, notifications and the mention log
// cascade; sub-pages in another batch get parent_id NULL), prune revisions
// beyond the MaxRevisionsPerPage newest of a page and those older than
// RevisionRetention, always keeping each page's newest, prune mention-log
// rows whose notified_at and emailed_at (when set) are older than
// MentionLogRetention, and delete expired collab grants. Each statement
// commits on its own; a purge racing a restore loses to it (the restored row
// no longer matches the DELETE).
func Housekeep(ctx context.Context, pool *pgxpool.Pool) (HousekeepResult, error) {
	q := dbq.New(pool)
	now := time.Now()
	var res HousekeepResult
	for {
		n, err := q.PurgeDeletedPages(ctx, dbq.PurgeDeletedPagesParams{Cutoff: ts(now.Add(-TrashRetention)), BatchSize: purgeBatchSize})
		res.Purged += n
		if err != nil {
			return res, fmt.Errorf("pages: purge: %w", err)
		}
		if n < purgeBatchSize {
			break
		}
	}
	n, err := q.PruneExcessPageRevisions(ctx, MaxRevisionsPerPage)
	res.Revisions += n
	if err != nil {
		return res, fmt.Errorf("pages: prune excess revisions: %w", err)
	}
	n, err = q.PruneOldPageRevisions(ctx, ts(now.Add(-RevisionRetention)))
	res.Revisions += n
	if err != nil {
		return res, fmt.Errorf("pages: prune old revisions: %w", err)
	}
	if res.MentionLog, err = q.PruneMentionLog(ctx, ts(now.Add(-MentionLogRetention))); err != nil {
		return res, fmt.Errorf("pages: prune mention log: %w", err)
	}
	if res.Grants, err = q.DeleteExpiredCollabGrants(ctx); err != nil {
		return res, fmt.Errorf("pages: delete expired grants: %w", err)
	}
	return res, nil
}
