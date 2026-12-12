package csvimport

import "time"

// SetUploadDeadlineForTest shortens the read deadline of an upload and
// returns its undo.
func SetUploadDeadlineForTest(d time.Duration) (restore func()) {
	old := uploadDeadline
	uploadDeadline = d
	return func() { uploadDeadline = old }
}

// HoldImportSlotForTest takes the process's import slot, as a running
// import would, and returns its release.
func HoldImportSlotForTest() (release func()) {
	if !importSem.TryAcquire(1) {
		panic("csvimport: import slot already held")
	}
	return func() { importSem.Release(1) }
}
