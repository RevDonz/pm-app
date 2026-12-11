package archive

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
	"pmapp/internal/wib"
)

// AutoArchiveBatch is the most items one auto-archive round archives in one
// project (spec §5.3); the next hourly round takes the rest.
const AutoArchiveBatch = 200

// ResyncReasonAutoArchive is the project.resync reason of a quiet
// auto-archive round (more than items.BulkThreshold items in one project).
const ResyncReasonAutoArchive = "auto_archive"

// systemActor is the actor of the auto-archive and the reconcile: no user,
// label "Sistem". Archive gates are member-only (spec §5.0.5), so it never
// gets item_archived or item_in_intake.
var systemActor = items.Actor{Kind: "system", Label: systemLabel}

// autoArchiveRounds is the most transactions AutoArchive runs per project in
// one call (each at most AutoArchiveBatch items), and autoArchiveBudget the
// time after which it stops starting extra ones (every project still gets
// its first): a backlog drains at up to 1000 items an hour per project while
// the project lock is never held for more than one batch. Vars for tests.
var (
	autoArchiveRounds = 5
	autoArchiveBudget = 30 * time.Second
)

// AutoResult is what one auto-archive call did: Projects is the number of
// projects it processed (auto-archive on and not archived, re-read under the
// project lock), Archived the items it archived and Skipped the otherwise
// eligible parents it left because a sub-task is still open (Ruling B3),
// counted once per project.
type AutoResult struct {
	Projects, Archived, Skipped int
}

// AutoArchive runs one auto-archive round (spec §5.3) as the system actor.
// For each non-archived project with auto_archive_days N it archives the
// items that are live, not in intake, of category done or cancelled, whose
// clock (Ruling B2: the later of the last status change, status deletes not
// counted, and the last restore) is older than now − N days, and that are
// not a parent with an open sub-task. The cut-off is computed in Go (§3): N
// calendar days back from now in WIB, which (no DST) is exactly N×24 h, so an
// item is due from its clock + N days + any instant after.
//
// Each transaction archives at most AutoArchiveBatch items of one project;
// a project runs up to autoArchiveRounds of them while the call is within
// autoArchiveBudget. Each takes the project lock first, re-reads the setting
// under it, then selects and locks its items in one query in id order, so
// two runners (a deploy overlap; the job's advisory lock normally prevents
// it) archive every item once. Above items.BulkThreshold items a transaction
// emits one project.resync instead of per-item events (spec §5.0.5a).
// notify (the dispatcher's Notify; nil for none) is called after each commit
// that archived something. A failing project is logged and does not stop the
// others; the errors are joined.
func AutoArchive(ctx context.Context, pool *pgxpool.Pool, now time.Time, notify func()) (AutoResult, error) {
	var res AutoResult
	start := time.Now()
	ids, err := dbq.New(pool).ListAutoArchiveProjects(ctx)
	if err != nil {
		return res, fmt.Errorf("archive: list auto-archive projects: %w", err)
	}
	var errs []error
	for _, pid := range ids {
		for round := range autoArchiveRounds {
			if ctx.Err() != nil {
				return res, errors.Join(append(errs, ctx.Err())...)
			}
			if round > 0 && time.Since(start) > autoArchiveBudget {
				break
			}
			var r projectRound
			err := db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
				var err error
				r, err = autoArchiveProject(ctx, tx, pid, now, round == 0)
				if err == nil && r.archived > 0 && notify != nil {
					db.OnCommit(ctx, notify)
				}
				return err
			})
			if err != nil {
				slog.Error("archive: auto-archive project", "project", pid, "err", err)
				errs = append(errs, fmt.Errorf("archive: auto-archive project %s: %w", pid, err))
				break
			}
			if !r.processed {
				break
			}
			if round == 0 {
				res.Projects++
				res.Skipped += r.skipped
			}
			res.Archived += r.archived
			if r.archived < AutoArchiveBatch {
				break
			}
		}
	}
	return res, errors.Join(errs...)
}

// projectRound is one transaction of a project's auto-archive.
type projectRound struct {
	processed         bool
	archived, skipped int
}

// AutoArchiveCutoff is the instant an item's clock must be older than to be
// auto-archived after days days: days calendar days before now in WIB (§3).
func AutoArchiveCutoff(now time.Time, days int) time.Time {
	return now.In(wib.Loc).AddDate(0, 0, -days)
}

// autoArchiveProject runs one transaction of a project's auto-archive;
// countSkipped also counts the parents left for an open sub-task.
func autoArchiveProject(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, now time.Time, countSkipped bool) (projectRound, error) {
	q := dbq.New(tx)
	p, err := q.LockAutoArchiveProject(ctx, projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return projectRound{}, nil // deleted meanwhile
	}
	if err != nil {
		return projectRound{}, fmt.Errorf("lock project: %w", err)
	}
	if p.Archived || p.AutoArchiveDays == nil {
		return projectRound{}, nil // turned off or archived meanwhile
	}
	cutoff := pgtype.Timestamptz{Time: AutoArchiveCutoff(now, int(*p.AutoArchiveDays)), Valid: true}
	locked, err := q.LockAutoArchiveCandidates(ctx, dbq.LockAutoArchiveCandidatesParams{
		ProjectID: projectID, Categories: closedCategories, Cutoff: cutoff, Lim: AutoArchiveBatch,
	})
	if err != nil {
		return projectRound{}, fmt.Errorf("lock candidates: %w", err)
	}
	rows := make([]items.Row, len(locked))
	for i, r := range locked {
		rows[i] = items.Row(r)
	}
	n, err := archiveRows(ctx, tx, q, projectID, rows, systemActor, "", ResyncReasonAutoArchive)
	if err != nil {
		return projectRound{}, err
	}
	r := projectRound{processed: true, archived: n}
	if countSkipped {
		blocked, err := q.CountAutoArchiveBlockedParents(ctx, dbq.CountAutoArchiveBlockedParentsParams{
			ProjectID: projectID, Categories: closedCategories, Cutoff: cutoff,
		})
		if err != nil {
			return projectRound{}, fmt.Errorf("count skipped: %w", err)
		}
		r.skipped = int(blocked)
	}
	return r, nil
}

// archiveRows archives locked, archivable rows of one project through the
// bulk rule and returns how many it archived. Each item gets archived_at, a
// version bump (before the emitter sees it, ruling F18) and an "archived"
// activity; up to items.BulkThreshold items each emit item.deleted reason
// "archived", above it Finish emits one project.resync with reason.
func archiveRows(ctx context.Context, tx pgx.Tx, q *dbq.Queries, projectID uuid.UUID, rows []items.Row,
	actor items.Actor, cmid, reason string) (int, error) {
	// The real before of every item, in a handful of batched queries.
	befores, err := items.LoadRows(ctx, q, projectID, rows)
	if err != nil {
		return 0, err
	}
	b := items.NewBulkEmitter(projectID, len(befores))
	lbl := label(actor)
	for _, before := range befores {
		ver, at, err := setArchived(ctx, q, before.ID)
		if err != nil {
			return 0, err
		}
		if err := b.LogActivity(ctx, tx, before.ID, actor.UserID, lbl, KindArchived, nil); err != nil {
			return 0, err
		}
		// SetItemArchived changes only archived_at, version and updated_at.
		after := before
		after.Version, after.ArchivedAt, after.UpdatedAt = ver, &at, at
		if err := b.Change(ctx, tx, &before, after, actor.UserID, cmid); err != nil {
			return 0, err
		}
	}
	if err := b.Finish(ctx, tx, actor.UserID, cmid, reason); err != nil {
		return 0, err
	}
	return len(befores), nil
}
