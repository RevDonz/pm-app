// Package richtext validates TipTap/ProseMirror JSON documents and derives a
// plain-text copy for emails and search. Item descriptions and comments share it.
package richtext

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/google/uuid"
)

// MaxDocBytes is the largest accepted document.
const MaxDocBytes = 256 << 10

// maxDepth bounds recursion in PlainText on hostile, deeply nested documents.
const maxDepth = 64

var (
	// ErrInvalid is returned by ValidateDoc for anything that is not a usable doc.
	ErrInvalid = errors.New("richtext: invalid document")
)

type node struct {
	Type    string          `json:"type"`
	Text    string          `json:"text"`
	Attrs   map[string]any  `json:"attrs"`
	Content json.RawMessage `json:"content"`
}

// ValidateDoc checks that raw is a JSON object with "type":"doc" and at most
// MaxDocBytes bytes. A non-array "content" is rejected.
func ValidateDoc(raw json.RawMessage) error {
	if len(raw) == 0 || len(raw) > MaxDocBytes {
		return ErrInvalid
	}
	var n node
	if err := json.Unmarshal(raw, &n); err != nil || n.Type != "doc" {
		return ErrInvalid
	}
	if len(n.Content) > 0 && string(n.Content) != "null" {
		var kids []json.RawMessage
		if err := json.Unmarshal(n.Content, &kids); err != nil {
			return ErrInvalid
		}
	}
	return nil
}

// PlainText flattens a TipTap document to text. Text blocks (paragraphs,
// headings, list items, ...) are separated by blank lines, hard breaks become
// newlines and mention nodes render as "@label". Invalid input yields "".
func PlainText(raw json.RawMessage) string {
	return plainText(raw, labelOrID)
}

// PlainTextWith is PlainText with every mention rendered as "@" +
// mentionLabel(id), where id is the mention's UUID; the document's own label
// is ignored (page documents: names come from the member store, never from
// the document, G74). A mention without a valid id, a nil mentionLabel, or
// a label of "" renders as "@".
func PlainTextWith(raw json.RawMessage, mentionLabel func(uuid.UUID) string) string {
	return plainText(raw, func(n node) string {
		s, _ := n.Attrs["id"].(string)
		id, err := uuid.Parse(s)
		if err != nil || mentionLabel == nil {
			return "@"
		}
		return "@" + mentionLabel(id)
	})
}

func plainText(raw json.RawMessage, mention func(node) string) string {
	var n node
	if len(raw) == 0 || json.Unmarshal(raw, &n) != nil {
		return ""
	}
	return strings.Join(blocks(n, 0, mention), "\n\n")
}

// labelOrID renders a mention as "@label", else "@id", else "@".
func labelOrID(n node) string {
	for _, k := range []string{"label", "id"} {
		if s, ok := n.Attrs[k].(string); ok && s != "" {
			return "@" + s
		}
	}
	return "@"
}

func children(n node) []node {
	if len(n.Content) == 0 {
		return nil
	}
	var kids []node
	if json.Unmarshal(n.Content, &kids) != nil {
		return nil
	}
	return kids
}

func isInline(t string) bool { return t == "text" || t == "hardBreak" || t == "mention" }

func inlineText(n node, mention func(node) string) string {
	switch n.Type {
	case "text":
		return n.Text
	case "hardBreak":
		return "\n"
	case "mention":
		return mention(n)
	}
	return ""
}

func blocks(n node, depth int, mention func(node) string) []string {
	if depth > maxDepth {
		return nil
	}
	kids := children(n)
	hasInline := false
	for _, k := range kids {
		if isInline(k.Type) {
			hasInline = true
			break
		}
	}
	if hasInline {
		var b strings.Builder
		for _, k := range kids {
			if isInline(k.Type) {
				b.WriteString(inlineText(k, mention))
			} else {
				for _, s := range blocks(k, depth+1, mention) {
					b.WriteString(s)
				}
			}
		}
		if s := strings.TrimSpace(b.String()); s != "" {
			return []string{s}
		}
		return nil
	}
	var out []string
	for _, k := range kids {
		out = append(out, blocks(k, depth+1, mention)...)
	}
	return out
}

// ExtractMentions returns the distinct user ids of the mention nodes
// ({"type":"mention","attrs":{"id":"<uuid>"}}) in document order. Nodes whose
// id is not a UUID are skipped. Invalid input yields nil.
func ExtractMentions(raw json.RawMessage) []uuid.UUID {
	var n node
	if len(raw) == 0 || json.Unmarshal(raw, &n) != nil {
		return nil
	}
	var out []uuid.UUID
	seen := map[uuid.UUID]bool{}
	var walk func(n node, depth int)
	walk = func(n node, depth int) {
		if depth > maxDepth {
			return
		}
		if n.Type == "mention" {
			if s, ok := n.Attrs["id"].(string); ok {
				if id, err := uuid.Parse(s); err == nil && !seen[id] {
					seen[id] = true
					out = append(out, id)
				}
			}
		}
		for _, k := range children(n) {
			walk(k, depth+1)
		}
	}
	walk(n, 0)
	return out
}

// DocFromText builds a TipTap doc from plain text: paragraphs are separated
// by blank lines and single newlines inside a paragraph become hardBreak
// nodes. It returns nil when the text has no visible content. The result
// never exceeds MaxDocBytes: oversized input is cut (by a quarter at a time)
// until the document fits.
func DocFromText(s string) json.RawMessage {
	for {
		doc := docFromText(s)
		if len(doc) <= MaxDocBytes {
			return doc
		}
		r := []rune(s)
		s = string(r[:len(r)*3/4])
	}
}

func docFromText(s string) json.RawMessage {
	s = strings.ReplaceAll(strings.ReplaceAll(s, "\r\n", "\n"), "\r", "\n")
	var paras []any
	for _, p := range blankLineRe.Split(s, -1) {
		var content []any
		for _, line := range strings.Split(p, "\n") {
			line = strings.TrimRight(line, " \t")
			if strings.TrimSpace(line) == "" {
				continue
			}
			if len(content) > 0 {
				content = append(content, map[string]any{"type": "hardBreak"})
			}
			content = append(content, map[string]any{"type": "text", "text": line})
		}
		if len(content) > 0 {
			paras = append(paras, map[string]any{"type": "paragraph", "content": content})
		}
	}
	if len(paras) == 0 {
		return nil
	}
	b, err := json.Marshal(map[string]any{"type": "doc", "content": paras})
	if err != nil {
		return nil
	}
	return b
}

var blankLineRe = regexp.MustCompile(`\n[ \t]*\n\s*`)
