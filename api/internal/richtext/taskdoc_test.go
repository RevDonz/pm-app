package richtext_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/richtext"
)

// A description full of image nodes must not grow into a far larger public
// answer: the placeholder is repeated only so often, the rest is dropped.
func TestPublicTaskDocBoundsPlaceholders(t *testing.T) {
	img := `{"type":"image","attrs":{"src":"x"}}`
	doc := `{"type":"doc","content":[` + strings.Repeat(img+",", 499) + img + `]}`
	out, err := richtext.PublicTaskDoc(json.RawMessage(doc), "Anggota", "Disembunyikan.",
		func(string) (string, bool) { return "", false })
	require.NoError(t, err)
	assert.Equal(t, richtext.MaxImagePlaceholders, strings.Count(string(out), "Disembunyikan."))
	assert.NotContains(t, string(out), "image")
}
