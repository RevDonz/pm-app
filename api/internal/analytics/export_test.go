package analytics

import "time"

// Exported for analytics_test (an external package: it drives the server,
// which imports analytics).

// StatementTimeoutSQL returns the SET LOCAL h's transactions start with.
func StatementTimeoutSQL(h *Handlers) string { return setTimeoutSQL(h.timeout) }

// SetTimeoutSQL is setTimeoutSQL.
func SetTimeoutSQL(d time.Duration) string { return setTimeoutSQL(d) }

// InFlight is how many of h's query slots are taken.
func InFlight(h *Handlers) int { return len(h.slots) }

// Slots is h's slot count.
func Slots(h *Handlers) int { return cap(h.slots) }
