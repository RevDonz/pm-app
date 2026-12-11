package projects_test

import (
	"testing"

	"github.com/stretchr/testify/assert"

	"pmapp/internal/projects"
)

// Ruling F7: "open" is backlog, unstarted, started and review; awaiting
// confirmation is not closed but not open either.
func TestIsOpenCategory(t *testing.T) {
	for c, want := range map[string]bool{
		"backlog": true, "unstarted": true, "started": true, "review": true,
		"awaiting_confirmation": false, "done": false, "cancelled": false, "": false, "Backlog": false,
	} {
		assert.Equal(t, want, projects.IsOpenCategory(c), c)
	}
}

// Ruling F7: "not closed" is IsOpenCategory plus awaiting_confirmation.
func TestIsNotClosedCategory(t *testing.T) {
	for c, want := range map[string]bool{
		"backlog": true, "unstarted": true, "started": true, "review": true, "awaiting_confirmation": true,
		"done": false, "cancelled": false, "": false, "Done": false,
	} {
		assert.Equal(t, want, projects.IsNotClosedCategory(c), c)
	}
}
