package events

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
)

// ErrProjectNotFound is returned when the event's project does not exist.
var ErrProjectNotFound = errors.New("events: project not found")

// pruneBatchSize bounds the rows one Prune DELETE touches, to keep locks short.
var pruneBatchSize int32 = 5000

var emptyPayload = json.RawMessage(`{}`)

// Emit appends e to its project's event log inside the caller's transaction
// and returns the assigned seq. e.Seq and e.CreatedAt are ignored; created_at
// is the DB now(). An empty Payload is stored as {}.
//
// Seq allocation is `UPDATE projects SET event_seq = event_seq + 1 ... RETURNING`.
// The row lock it takes is held until tx ends, so a later seq of the same
// project can never commit before an earlier one, and a rollback releases the
// seq for reuse: committed seqs are always the gap-free prefix 1..event_seq.
// The flip side is that the lock serialises all writers of the project, so
// Emit should be the last statement of the transaction (after the mutation's
// own row locks) to keep the project-row lock short.
//
// Emit does not wake the Dispatcher. Use EmitAndNotify, or register
// db.OnCommit(ctx, dispatcher.Notify) with the WithTx ctx yourself.
func Emit(ctx context.Context, tx pgx.Tx, e Event) (int64, error) {
	if e.Type == "" {
		return 0, errors.New("events: emit: empty type")
	}
	q := dbq.New(tx)
	seq, err := q.BumpProjectEventSeq(ctx, e.ProjectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, fmt.Errorf("events: emit %s: %w", e.ProjectID, ErrProjectNotFound)
	}
	if err != nil {
		return 0, fmt.Errorf("events: bump seq: %w", err)
	}
	payload := e.Payload
	if len(payload) == 0 {
		payload = emptyPayload
	}
	err = q.InsertProjectEvent(ctx, dbq.InsertProjectEventParams{
		ProjectID:        e.ProjectID,
		Seq:              seq,
		Type:             e.Type,
		EntityID:         nilIfZero(e.EntityID),
		Version:          nilIfZero(e.Version),
		ClientMutationID: nilIfZero(e.ClientMutationID),
		ActorUserID:      e.ActorUserID,
		Payload:          payload,
	})
	if err != nil {
		return 0, fmt.Errorf("events: insert: %w", err)
	}
	return seq, nil
}

// EmitAndNotify is Emit plus db.OnCommit(ctx, d.Notify), so the Dispatcher
// wakes right after the enclosing db.WithTx commits (and not on rollback).
// ctx must be the one WithTx passed to its fn. d may be nil.
func EmitAndNotify(ctx context.Context, tx pgx.Tx, d *Dispatcher, e Event) (int64, error) {
	seq, err := Emit(ctx, tx, e)
	if err != nil {
		return 0, err
	}
	if d != nil {
		db.OnCommit(ctx, d.Notify)
	}
	return seq, nil
}

// LoadSince returns up to limit events of the project with seq > since, in
// seq order. q may be a pool or a transaction.
func LoadSince(ctx context.Context, q dbq.DBTX, projectID uuid.UUID, since int64, limit int) ([]Event, error) {
	if limit <= 0 {
		return nil, fmt.Errorf("events: load since: limit %d must be positive", limit)
	}
	rows, err := dbq.New(q).LoadProjectEventsSince(ctx, dbq.LoadProjectEventsSinceParams{
		ProjectID: projectID,
		Since:     since,
		MaxRows:   int32(min(limit, math.MaxInt32)),
	})
	if err != nil {
		return nil, fmt.Errorf("events: load since: %w", err)
	}
	out := make([]Event, len(rows))
	for i, r := range rows {
		out[i] = Event{
			ProjectID:        r.ProjectID,
			Seq:              r.Seq,
			Type:             r.Type,
			EntityID:         zeroIfNil(r.EntityID),
			Version:          zeroIfNil(r.Version),
			ClientMutationID: zeroIfNil(r.ClientMutationID),
			ActorUserID:      r.ActorUserID,
			Payload:          json.RawMessage(r.Payload),
			CreatedAt:        r.CreatedAt.Time,
		}
	}
	return out, nil
}

// MinRetainedSeq returns the smallest seq still stored for the project, or
// event_seq+1 when none is retained. A client at `since` can resume without a
// resync iff MinRetainedSeq-1 <= since <= event_seq. q may be a pool or a
// transaction.
func MinRetainedSeq(ctx context.Context, q dbq.DBTX, projectID uuid.UUID) (int64, error) {
	seq, err := dbq.New(q).MinRetainedEventSeq(ctx, projectID)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, fmt.Errorf("events: min retained seq %s: %w", projectID, ErrProjectNotFound)
	}
	if err != nil {
		return 0, fmt.Errorf("events: min retained seq: %w", err)
	}
	return seq, nil
}

// Prune deletes events created before olderThan and returns how many rows it
// deleted. It runs short autocommit statements of at most pruneBatchSize rows.
//
// created_at is the inserting transaction's start time, so it is not
// monotonic in seq. To keep the retained range contiguous, Prune deletes per
// project every event up to the highest seq older than olderThan; a few
// slightly younger events below that seq may go with it.
func Prune(ctx context.Context, pool *pgxpool.Pool, olderThan time.Time) (int64, error) {
	q := dbq.New(pool)
	cutoffs, err := q.ListEventPruneCutoffs(ctx, pgtype.Timestamptz{Time: olderThan, Valid: true})
	if err != nil {
		return 0, fmt.Errorf("events: prune cutoffs: %w", err)
	}
	var total int64
	for _, c := range cutoffs {
		for {
			n, err := q.PruneProjectEventsUpTo(ctx, dbq.PruneProjectEventsUpToParams{
				ProjectID: c.ProjectID, MaxSeq: c.MaxSeq, BatchSize: pruneBatchSize,
			})
			total += n
			if err != nil {
				return total, fmt.Errorf("events: prune %s: %w", c.ProjectID, err)
			}
			if n < int64(pruneBatchSize) {
				break
			}
		}
	}
	return total, nil
}

func nilIfZero[T comparable](v T) *T {
	var zero T
	if v == zero {
		return nil
	}
	return &v
}

func zeroIfNil[T any](p *T) T {
	if p == nil {
		var zero T
		return zero
	}
	return *p
}

// RestoreSeqJump is added to every project's event_seq after a DB restore
// (`api admin after-restore`).
//
// A restored DB is behind its clients: a client may hold a since up to the
// pre-restore seq, and new events would reuse those seqs for different
// changes, so it would resume a stale board silently. After the jump every
// pre-restore since s (s < restored seq + RestoreSeqJump - maxReplay, i.e.
// any client less than ~999k events ahead of the backup) fails the realtime
// subscribe check: either s < MinRetainedSeq-1, or seq-s > maxReplay (1000),
// so the server answers resync_required and the client reloads the snapshot.
// New events continue contiguously from the bumped seq.
const RestoreSeqJump int64 = 1_000_000

// BumpSeqAfterRestore adds RestoreSeqJump to every project's event_seq and
// returns the number of projects updated. Run it once, right after a restore
// and before the api serves clients.
func BumpSeqAfterRestore(ctx context.Context, pool *pgxpool.Pool) (int64, error) {
	n, err := dbq.New(pool).BumpAllEventSeqs(ctx, RestoreSeqJump)
	if err != nil {
		return 0, fmt.Errorf("events: bump seqs after restore: %w", err)
	}
	return n, nil
}
