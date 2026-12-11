package archive_test

import (
	"testing"

	"github.com/stretchr/testify/assert"

	"pmapp/internal/archive"
	"pmapp/internal/projects"
)

// The category list the auto-archive and reconcile queries take is exactly
// projects.IsClosedCategory (ruling F7), which filter and Closed use.
func TestClosedCategoriesMatchProjectsHelper(t *testing.T) {
	cats := []string{"backlog", "unstarted", "started", "review", "awaiting_confirmation", "done", "cancelled"}
	var want []string
	for _, c := range cats {
		if projects.IsClosedCategory(c) {
			want = append(want, c)
		}
		assert.Equal(t, projects.IsClosedCategory(c), archive.Closed(c), c)
	}
	assert.ElementsMatch(t, want, archive.ClosedCategories())
}
