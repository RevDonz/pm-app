package pages

import (
	"encoding/json"
	"time"

	"pmapp/internal/richtext"
)

// Hooks for pages_test (an external package: it drives the server, which
// imports pages). Tests of this package do not run in parallel.

// WrapParsePage runs enter before and leave after every document parse of a
// store, inside its parse slot, for the rest of the test.
func WrapParsePage(t interface{ Cleanup(func()) }, enter, leave func()) {
	old := parsePage
	parsePage = func(raw json.RawMessage) (*richtext.PageDoc, error) {
		enter()
		defer leave()
		return old(raw)
	}
	t.Cleanup(func() { parsePage = old })
}

// SetStoreDeadline changes the deadline of a whole store for the rest of the
// test.
func SetStoreDeadline(t interface{ Cleanup(func()) }, d time.Duration) {
	old := storeDeadline
	storeDeadline = d
	t.Cleanup(func() { storeDeadline = old })
}
