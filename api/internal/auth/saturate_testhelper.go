package auth

import "testing"

// SaturateArgonForTest fills every argon2 slot until the test ends, so other packages'
// tests can exercise the busy path. Never called from production code.
func SaturateArgonForTest(tb testing.TB) {
	tb.Helper()
	n := cap(argonSem)
	for i := 0; i < n; i++ {
		argonSem <- struct{}{}
	}
	tb.Cleanup(func() {
		for i := 0; i < n; i++ {
			<-argonSem
		}
	})
}
