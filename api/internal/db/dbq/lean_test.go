package dbq

import (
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
		"listProjectItems": listProjectItems,
		"getItem":          getItem,
		"lockItemLean":     lockItemLean,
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
