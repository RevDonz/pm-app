package csvimport

// HoldImportSlotForTest takes the process's import slot, as a running
// import would, and returns its release.
func HoldImportSlotForTest() (release func()) {
	if !importSem.TryAcquire(1) {
		panic("csvimport: import slot already held")
	}
	return func() { importSem.Release(1) }
}
