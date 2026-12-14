package richtext_test

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/richtext"
)

func TestPublicPageDocDropsWhoAndWhatIsNotAllowed(t *testing.T) {
	in := `{"type":"doc","x":1,"content":[
	 {"type":"heading","attrs":{"level":2,"id":"h"},"content":[{"type":"mention","attrs":{"id":"0191f0a0-0000-7000-8000-000000000001","label":"Budi"}}]},
	 {"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[
	   {"type":"mention","attrs":{"id":"0191f0a0-0000-7000-8000-000000000002"},"marks":[{"type":"italic"},{"type":"link","attrs":{"href":"data:text/html,x"}}]}]}]}]},
	 {"type":"codeBlock","attrs":{"language":"go"},"content":[{"type":"mention","attrs":{"id":"0191f0a0-0000-7000-8000-000000000001"}}]},
	 {"type":"iframe","attrs":{"src":"https://evil.example"}}]}`
	out, err := richtext.PublicPageDoc(json.RawMessage(in), "Anggota")
	require.NoError(t, err)
	assert.JSONEq(t, `{"type":"doc","content":[
	 {"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Anggota"}]},
	 {"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"Anggota","marks":[{"type":"italic"}]}]}]}]},
	 {"type":"codeBlock","attrs":{"language":"go"},"content":[{"type":"text","text":"Anggota"}]}]}`, string(out))

	_, err = richtext.PublicPageDoc(json.RawMessage(`{"type":"nope"}`), "Anggota")
	assert.ErrorIs(t, err, richtext.ErrInvalidPageDoc)
}
