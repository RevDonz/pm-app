package mutation

import "time"

// SetLockTimeoutForTest shortens the lock wait of Run and returns its undo.
func SetLockTimeoutForTest(d time.Duration) (restore func()) {
	old := lockTimeout
	lockTimeout = d
	return func() { lockTimeout = old }
}
