package dbq

import (
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The bulk item reads (snapshot, item load, lean lock) must not read the
// description doc or its text copy; has_description is the only trace of it.
func TestLeanItemQueriesHaveNoDescription(t *testing.T) {
	token := regexp.MustCompile(`[A-Za-z0-9_]+`)
	for name, q := range map[string]string{
		"listProjectItems":  listProjectItems,
		"getItem":           getItem,
		"lockItemLean":      lockItemLean,
		"listProjectIntake": listProjectIntake,
	} {
		t.Run(name, func(t *testing.T) {
			sel := strings.ReplaceAll(q, "(description_text <> '')", "")
			i, j := strings.Index(sel, "SELECT"), strings.Index(sel, "FROM")
			require.True(t, i >= 0 && j > i, "no select list in %s", name)
			list := sel[i+len("SELECT") : j]
			assert.NotContains(t, list, "*", "select list of %s", name)
			for _, tok := range token.FindAllString(list, -1) {
				assert.NotEqual(t, "description", tok, name)
				assert.NotEqual(t, "description_text", tok, name)
			}
			assert.Contains(t, list, "has_description", name)
		})
	}
}

// The page metadata reads (list, snapshot, lock, single meta, insert and
// update returns) must not read the Yjs state, the document or its text: they
// can be megabytes per page and only GetPageContent may read one of them.
// has_content is the only trace.
func TestPageListQueriesAreLean(t *testing.T) {
	token := regexp.MustCompile(`[A-Za-z0-9_]+`)
	for name, q := range map[string]string{
		"listProjectPages": listProjectPages,
		"getPageMeta":      getPageMeta,
		"lockPage":         lockPage,
		"insertPage":       insertPage,
		"updatePageMeta":   updatePageMeta,
		"updateContent":    updatePageContent,
		"restorePage":      restorePage,
		"listTrashPages":   listProjectTrashPages,
		"listTrashDeleted": listProjectTrashDeletions,
		"listRevisions":    listPageRevisions,
	} {
		t.Run(name, func(t *testing.T) {
			sel := strings.ReplaceAll(q, "(ydoc_state IS NOT NULL)::boolean AS has_content", "has_content")
			if i := strings.Index(sel, "RETURNING"); i >= 0 {
				sel = "SELECT" + sel[i+len("RETURNING"):] + " FROM"
			}
			i, j := strings.Index(sel, "SELECT"), strings.Index(sel, "FROM")
			require.True(t, i >= 0 && j > i, "no select list in %s", name)
			list := sel[i+len("SELECT") : j]
			assert.NotContains(t, list, "*", "select list of %s", name)
			for _, tok := range token.FindAllString(sel, -1) {
				assert.NotEqual(t, "ydoc_state", tok, name)
				assert.NotEqual(t, "content", tok, name)
				assert.NotEqual(t, "content_text", tok, name)
			}
			if name != "listTrashDeleted" && name != "listRevisions" {
				assert.Contains(t, list, "has_content", name)
			}
		})
	}
}

// onBoard is the ON_BOARD expression of queries/items.sql (spec §5.0.3):
// defined once there as a comment, used verbatim by ListProjectItems and by
// the partial index work_items_live_idx (0017).
const onBoard = "deleted_at IS NULL AND archived_at IS NULL AND (intake_state IS NULL OR intake_state = 'accepted')"

func TestListProjectItemsUsesOnBoardExpression(t *testing.T) {
	assert.Contains(t, listProjectItems, onBoard)
	src, err := os.ReadFile("../queries/items.sql")
	require.NoError(t, err)
	assert.Equal(t, 1, strings.Count(string(src), "-- ON_BOARD: "+onBoard+"\n"), "items.sql defines ON_BOARD once")
	assert.Equal(t, 1, strings.Count(string(src), "-- ON_BOARD:"))
	mig, err := os.ReadFile("../migrations/0017_intake.up.sql")
	require.NoError(t, err)
	assert.Contains(t, strings.Join(strings.Fields(string(mig)), " "), "WHERE "+onBoard+";", "work_items_live_idx uses the same predicate")
	// The intake list is the other side of the same line.
	assert.Contains(t, listProjectIntake, "intake_state IN ('pending', 'snoozed')")
	assert.NotContains(t, listProjectIntake, "accepted")
}
