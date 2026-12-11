package archive

import "time"

// SetAutoArchiveBudget sets the time after which AutoArchive starts no extra
// round, and returns a func that restores it.
func SetAutoArchiveBudget(d time.Duration) (restore func()) {
	old := autoArchiveBudget
	autoArchiveBudget = d
	return func() { autoArchiveBudget = old }
}

// ClosedCategories exposes the SQL parameter list to its sync test.
func ClosedCategories() []string { return closedCategories }
