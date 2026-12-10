package events

import "context"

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
