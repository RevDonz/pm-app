package analytics

import "time"

// Exported for analytics_test (an external package: it drives the server,
// which imports analytics).

// StatementTimeoutSQL returns the SET LOCAL h's transactions start with.
func StatementTimeoutSQL(h *Handlers) string { return setTimeoutSQL(h.timeout) }

// SetTimeoutSQL is setTimeoutSQL.
func SetTimeoutSQL(d time.Duration) string { return setTimeoutSQL(d) }
