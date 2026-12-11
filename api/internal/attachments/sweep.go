package attachments

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db/dbq"
	"pmapp/internal/storage"
)

// SweepGrace is how long a blob outlives the last row that named it: the
// time since deleted_attachments.deleted_at for a deleted attachment, since
// the file was written for a blob no row ever named (a crashed upload). The
// day keeps a backup consistent (pg_dump, then the uploads volume) and
// covers uploads still between their Put and their row.
const SweepGrace = 24 * time.Hour

// sweepBatch is how many keys one database round trip classifies.
const sweepBatch = 500

// SweepResult counts what one Sweep removed: blob files, deleted_attachments
// rows, and abandoned files in the store's tmp area.
type SweepResult struct{ Blobs, Rows, Tmp int }

// tmpSweeper is implemented by stores with a staging area (DiskStore).
type tmpSweeper interface {
	SweepTmp(olderThan time.Time) (int, error)
}

// Sweep removes what no attachment needs any more (spec §5.6), judged at now:
//
//  1. attachment rows of soft-deleted tasks move to deleted_attachments (the
//     safety net behind DeleteForItem);
//  2. every blob that no attachment row references (storage_key or
//     thumb_key) is removed when it is recorded in deleted_attachments for
//     more than SweepGrace, or recorded nowhere and written more than
//     SweepGrace ago. The grace runs from deleted_at, never from the file's
//     mtime, so a long-lived file deleted just now is kept a day. The
//     classification is one SQL statement per batch (one snapshot), so a row
//     deleted meanwhile is "referenced" or "recorded", never neither;
//  3. deleted_attachments rows past the grace are dropped once their blobs
//     are gone (a failed blob delete keeps the row for the next run);
//  4. tmp files older than SweepGrace.
//
// It is safe next to uploads and deletes, and with two api instances at once
// (every step is idempotent; the job also holds an advisory lock). An error
// stops the run after the work done so far, which stays counted.
func Sweep(ctx context.Context, pool *pgxpool.Pool, st storage.Store, now time.Time) (SweepResult, error) {
	var res SweepResult
	q := dbq.New(pool)
	cutoff := now.Add(-SweepGrace)

	for {
		n, err := q.MoveDeletedItemsAttachments(ctx, sweepBatch)
		if err != nil {
			return res, fmt.Errorf("attachments sweep: move rows of deleted tasks: %w", err)
		}
		if n < sweepBatch {
			break
		}
	}

	type blobInfo struct {
		key string
		mod time.Time
	}
	var batch []blobInfo
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		keys := make([]string, len(batch))
		mods := make(map[string]time.Time, len(batch))
		for i, b := range batch {
			keys[i], mods[b.key] = b.key, b.mod
		}
		batch = batch[:0]
		rows, err := q.ClassifyBlobKeys(ctx, keys)
		if err != nil {
			return fmt.Errorf("classify blobs: %w", err)
		}
		for _, c := range rows {
			if c.Referenced {
				continue
			}
			old := mods[c.Key].Before(cutoff)
			if c.DeletedAt.Valid {
				old = c.DeletedAt.Time.Before(cutoff)
			}
			if !old {
				continue
			}
			if err := st.Delete(ctx, c.Key); err != nil {
				slog.Warn("attachments sweep: delete blob", "err", err)
				continue
			}
			res.Blobs++
		}
		return nil
	}
	if err := st.Walk(ctx, func(key string, mod time.Time) error {
		batch = append(batch, blobInfo{key, mod})
		if len(batch) >= sweepBatch {
			return flush()
		}
		return nil
	}); err != nil {
		return res, fmt.Errorf("attachments sweep: walk: %w", err)
	}
	if err := flush(); err != nil {
		return res, fmt.Errorf("attachments sweep: %w", err)
	}

	for {
		rows, err := q.ListExpiredDeletedAttachments(ctx, dbq.ListExpiredDeletedAttachmentsParams{Before: pgtype.Timestamptz{Time: cutoff, Valid: true}, Batch: sweepBatch})
		if err != nil {
			return res, fmt.Errorf("attachments sweep: list expired rows: %w", err)
		}
		var done []string
		for _, r := range rows {
			// Idempotent; also removes what the walk did not see.
			ok := true
			for _, k := range []*string{&r.StorageKey, r.ThumbKey} {
				if k == nil {
					continue
				}
				existed := false
				if f, err := st.Open(ctx, *k); err == nil {
					_ = f.Close()
					existed = true // the walk missed it or failed to delete it
				}
				if err := st.Delete(ctx, *k); err != nil && !errors.Is(err, storage.ErrInvalidKey) {
					slog.Warn("attachments sweep: delete blob of a deleted row", "err", err)
					ok = false
				} else if existed {
					res.Blobs++
				}
			}
			if ok {
				done = append(done, r.StorageKey)
			}
		}
		if len(done) > 0 {
			if err := q.DeleteDeletedAttachments(ctx, done); err != nil {
				return res, fmt.Errorf("attachments sweep: drop rows: %w", err)
			}
			res.Rows += len(done)
		}
		if len(done) == 0 || len(rows) < sweepBatch {
			break // nothing more can be dropped now (failed ones stay for the next run)
		}
	}

	if ts, ok := st.(tmpSweeper); ok {
		n, err := ts.SweepTmp(cutoff)
		res.Tmp = n
		if err != nil {
			return res, fmt.Errorf("attachments sweep: tmp: %w", err)
		}
	}
	return res, nil
}
