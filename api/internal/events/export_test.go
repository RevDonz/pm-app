package events

import (
	"context"
	"time"

	"pmapp/internal/db/dbq"
)

// PruneCutoffs is the query of Prune.
func PruneCutoffs(ctx context.Context, q dbq.DBTX, olderThan time.Time) ([]dbq.ListEventPruneCutoffsRow, error) {
	return pruneCutoffs(ctx, q, olderThan)
}

// PollOnce runs one dispatch cycle synchronously. Not for use alongside Run.
func (d *Dispatcher) PollOnce(ctx context.Context) error { return d.poll(ctx) }

// Started is closed once Run has snapshotted the projects' current event_seq.
func (d *Dispatcher) Started() <-chan struct{} { return d.started }

// SetDispatchPageSize overrides the page size for dispatchers created afterwards.
func SetDispatchPageSize(n int) (restore func()) {
	old := dispatchPageSize
	dispatchPageSize = n
	return func() { dispatchPageSize = old }
}

// SetPruneBatchSize overrides the number of rows Prune deletes per statement.
func SetPruneBatchSize(n int32) (restore func()) {
	old := pruneBatchSize
	pruneBatchSize = n
	return func() { pruneBatchSize = old }
}
