package analytics

import (
	"context"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
)

// Exported for analytics_test (an external package: it drives the server,
// which imports analytics).

// StatementTimeoutSQL returns the SET LOCAL h's transactions start with.
func StatementTimeoutSQL(h *Handlers) string { return setTimeoutSQL(h.timeout) }

// SetTimeoutSQL is setTimeoutSQL.
func SetTimeoutSQL(d time.Duration) string { return setTimeoutSQL(d) }

// RequestDeadline bounds a whole analytics read.
const RequestDeadline = defaultDeadline

// SlotWait is how long a request waits for a slot.
const SlotWait = slotWait

// InFlight is how many of h's query slots are taken.
func InFlight(h *Handlers) int { return len(h.slots) }

// Slots is h's slot count.
func Slots(h *Handlers) int { return cap(h.slots) }

// ReadTx runs fn as h's endpoints run their queries.
func ReadTx(ctx context.Context, h *Handlers, fn func(ctx context.Context, tx pgx.Tx) error) error {
	return h.readTx(ctx, fn)
}

// WithDeadline replaces h's request deadline. It returns h.
func WithDeadline(h *Handlers, d time.Duration) *Handlers {
	h.deadline = d
	return h
}

// Fail answers err as h's endpoints do.
func Fail(h *Handlers, w http.ResponseWriter, r *http.Request, err error) { h.fail(w, r, err) }
