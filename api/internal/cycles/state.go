package cycles

import "time"

// States of a cycle (spec §5.7), derived from its WIB dates, never stored.
// "ended" is deliberately not called done, so it is never confused with the
// done status category.
const (
	StateUpcoming = "upcoming" // start_date after today
	StateCurrent  = "current"  // start_date <= today <= end_date
	StateEnded    = "ended"    // end_date before today
)

// State returns the state of c on the WIB calendar date today, which comes
// from wib.Today(now) (its own calendar date is used, so pass a WIB time).
// Dates compare as YYYY-MM-DD strings. Cycles of a project never overlap, so
// at most one is current.
func State(c Cycle, today time.Time) string {
	d := today.Format(time.DateOnly)
	switch {
	case c.StartDate > d:
		return StateUpcoming
	case c.EndDate < d:
		return StateEnded
	default:
		return StateCurrent
	}
}
