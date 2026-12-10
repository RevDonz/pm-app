package richtext_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"

	"pmapp/internal/richtext"
)

func TestValidateDoc(t *testing.T) {
	assert.NoError(t, richtext.ValidateDoc(json.RawMessage(`{"type":"doc","content":[]}`)))
	assert.NoError(t, richtext.ValidateDoc(json.RawMessage(`{"type":"doc"}`)))
	for _, bad := range []string{``, `null`, `[]`, `"x"`, `{"type":"paragraph"}`, `{"type":"doc","content":"x"}`, `{`} {
		assert.Error(t, richtext.ValidateDoc(json.RawMessage(bad)), bad)
	}
	big := `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"` + strings.Repeat("a", richtext.MaxDocBytes) + `"}]}]}`
	assert.Error(t, richtext.ValidateDoc(json.RawMessage(big)))
}

func TestPlainText(t *testing.T) {
	doc := `{"type":"doc","content":[
	  {"type":"paragraph","content":[{"type":"text","text":"Halo "},{"type":"mention","attrs":{"id":"u1","label":"Sari"}},{"type":"text","text":"!"}]},
	  {"type":"paragraph"},
	  {"type":"bulletList","content":[
	    {"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"satu"}]}]},
	    {"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"dua"},{"type":"hardBreak"},{"type":"text","text":"tiga"}]}]}]}
	]}`
	assert.Equal(t, "Halo @Sari!\n\nsatu\n\ndua\ntiga", richtext.PlainText(json.RawMessage(doc)))
	assert.Equal(t, "", richtext.PlainText(nil))
	assert.Equal(t, "", richtext.PlainText(json.RawMessage(`{bad`)))
}
