package comments

import (
	"encoding/json"

	"github.com/google/uuid"

	"pmapp/internal/richtext"
)

// ExtractMentions returns the distinct user ids of the TipTap mention nodes
// {"type":"mention","attrs":{"id":"<uuid>"}} of doc.
func ExtractMentions(doc json.RawMessage) []uuid.UUID { return richtext.ExtractMentions(doc) }

// PlainText flattens a TipTap document to text.
func PlainText(doc json.RawMessage) string { return richtext.PlainText(doc) }
