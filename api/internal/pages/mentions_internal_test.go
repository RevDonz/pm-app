package pages

import (
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
)

func TestMentionExcerpt(t *testing.T) {
	long := strings.Repeat("é", 500)
	for name, c := range map[string]struct{ text, want string }{
		"short":            {"halo @Budi apa kabar", "halo @Budi apa kabar"},
		"start, no name":   {long, strings.Repeat("é", 200)},
		"centred":          {long + "@Budi" + long, strings.Repeat("é", 97) + "@Budi" + strings.Repeat("é", 98)},
		"at the end":       {long + "@Budi", strings.Repeat("é", 195) + "@Budi"},
		"at the beginning": {"@Budi" + long, "@Budi" + strings.Repeat("é", 195)},
		"not a prefix":     {"@Budiman " + long + " @Budi", strings.Repeat("é", 194) + " @Budi"},
		"empty":            {"", ""},
	} {
		got := mentionExcerpt(c.text, "Budi")
		assert.Equal(t, c.want, got, name)
		assert.LessOrEqual(t, utf8.RuneCountInString(got), maxMentionExcerpt, name)
	}
	assert.Equal(t, "@"+strings.Repeat("n", 199), mentionExcerpt("x @"+strings.Repeat("n", 300), strings.Repeat("n", 300)))
}
