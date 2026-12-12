package richtext

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
)

// Limits of a page document (spec §5.6.8, G22, G70).
const (
	// MaxPageDocBytes bounds a page document, before and after NormalizePageDoc.
	MaxPageDocBytes = 2 << 20
	// MaxPageDocDepth bounds the longest node path (the doc node counts as 1).
	MaxPageDocDepth = 64
	// MaxPageTextBytes bounds pages.content_text (cut with TruncateUTF8).
	MaxPageTextBytes = 131072
	// maxLinkHref bounds link.href, in characters (runes; ruling 3b T5).
	maxLinkHref = 2048
	// maxPageDocNodes bounds the objects one document may hold (CPU and
	// allocation bound for hostile input; a real page has a few thousand).
	maxPageDocNodes = 200000
	// orderedList.start outside 1..maxListStart becomes 1 (P11).
	maxListStart = 100000
)

// ErrInvalidPageDoc is returned by NormalizePageDoc for input that is not a
// usable page document (not a JSON object, root not "doc", too large or too
// deep).
var ErrInvalidPageDoc = errors.New("richtext: invalid page document")

// The strict page schema (§5.6.8): an allow-list of nodes, marks and
// attributes. Everything else is dropped or converted, never passed through.
var (
	// containerNodes may carry content; the value says whether their children
	// are inline (an unknown child then becomes a text node, not a paragraph).
	containerNodes = map[string]bool{
		"doc": false, "paragraph": true, "heading": true, "bulletList": false, "orderedList": false,
		"listItem": false, "taskList": false, "taskItem": false, "blockquote": false, "codeBlock": true,
	}
	// leafNodes carry no content.
	leafNodes  = map[string]bool{"horizontalRule": true, "hardBreak": true, "text": true, "mention": true}
	plainMarks = map[string]bool{"bold": true, "italic": true, "strike": true, "code": true}
	languageRe = regexp.MustCompile(`^[a-z0-9+#-]{1,20}$`)
)

// NormalizePageDoc rewrites a ProseMirror/TipTap page document to the strict
// page schema before it is stored as pages.content (read mode, revisions,
// email snippets and the token API render from it; the binding render gate
// in the web applies the same schema, and ydoc_state is never altered).
//
//   - Nodes: doc, paragraph, heading, bulletList, orderedList, listItem,
//     taskList, taskItem, blockquote, codeBlock, horizontalRule, hardBreak,
//     text, mention. A node keeps only the keys type, attrs, content (only
//     container nodes), text (only text nodes) and marks (only text and
//     mention).
//   - An unknown node (P11) becomes {"type":"paragraph","content":[{"type":
//     "text","text":<its plain text>}]}, or a text node when its parent holds
//     inline content; it is dropped when its text is empty.
//   - Attributes: heading.level (clamped to 1..3; not a number: 1),
//     orderedList.start (an integer in 1..100000, else 1), taskItem.checked
//     (a bool, else false), codeBlock.language (1-20 chars of [a-z0-9+#-],
//     else removed), mention.id (a UUID, canonicalised; else the mention is
//     removed; label is dropped: names are looked up by id). Nothing else.
//   - Marks: bold, italic, strike, code (no attributes) and link with only
//     href: SafePageHref (http, https or mailto, at most 2,048 characters);
//     anything else removes the mark and keeps its text. Unknown and
//     repeated marks go.
//   - Text: empty text nodes are dropped; U+0000 (which jsonb cannot hold)
//     is removed.
//
// The output is canonical JSON (object keys sorted, no HTML escaping, no
// trailing newline) and NormalizePageDoc is idempotent. It does not enforce ProseMirror content expressions (P11): the
// web renderer falls back to plain-text paragraphs for a document that does
// not fit. Input that is not a JSON object with "type":"doc", is larger than
// MaxPageDocBytes (before or after normalising), has a node path longer than
// MaxPageDocDepth or more than 200,000 objects is ErrInvalidPageDoc.
func NormalizePageDoc(raw json.RawMessage) (json.RawMessage, error) {
	if len(raw) == 0 || len(raw) > MaxPageDocBytes {
		return nil, ErrInvalidPageDoc
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, ErrInvalidPageDoc
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, ErrInvalidPageDoc
	}
	root, ok := v.(map[string]any)
	if !ok || root["type"] != "doc" {
		return nil, ErrInvalidPageDoc
	}
	nodes := 0
	out, err := normalizeNode(root, 1, false, &nodes)
	if err != nil {
		return nil, err
	}
	// Not json.Marshal: it escapes <, > and & to six bytes each, which would
	// let ~350 KB of code cross MaxPageDocBytes and fail the next pass. The
	// output is JSON for jsonb, never HTML.
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(out); err != nil {
		return nil, ErrInvalidPageDoc
	}
	b := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	if len(b) > MaxPageDocBytes {
		return nil, ErrInvalidPageDoc
	}
	return b, nil
}

// normalizeNode returns the normalised node, or nil when it is dropped.
// inline reports whether n sits in inline content.
func normalizeNode(n map[string]any, depth int, inline bool, nodes *int) (map[string]any, error) {
	if *nodes++; depth > MaxPageDocDepth || *nodes > maxPageDocNodes {
		return nil, ErrInvalidPageDoc
	}
	typ, _ := n["type"].(string)
	inlineKids, container := containerNodes[typ]
	if !container && !leafNodes[typ] {
		return unknownNode(n, depth, inline, nodes)
	}
	out := map[string]any{"type": typ}
	attrs, _ := n["attrs"].(map[string]any)
	switch typ {
	case "text":
		s, _ := n["text"].(string)
		s = strings.ReplaceAll(s, "\x00", "")
		if s == "" {
			return nil, nil
		}
		out["text"] = s
	case "mention":
		s, _ := attrs["id"].(string)
		id, err := uuid.Parse(s)
		if err != nil {
			return nil, nil
		}
		out["attrs"] = map[string]any{"id": id.String()}
	case "heading":
		out["attrs"] = map[string]any{"level": headingLevel(attrs["level"])}
	case "orderedList":
		out["attrs"] = map[string]any{"start": listStart(attrs["start"])}
	case "taskItem":
		checked, _ := attrs["checked"].(bool)
		out["attrs"] = map[string]any{"checked": checked}
	case "codeBlock":
		if s, ok := attrs["language"].(string); ok && languageRe.MatchString(s) {
			out["attrs"] = map[string]any{"language": s}
		}
	}
	if typ == "text" || typ == "mention" {
		if marks := normalizeMarks(n["marks"]); len(marks) > 0 {
			out["marks"] = marks
		}
	}
	if container {
		kids, _ := n["content"].([]any)
		var content []any
		for _, k := range kids {
			km, ok := k.(map[string]any)
			if !ok {
				continue
			}
			c, err := normalizeNode(km, depth+1, inlineKids, nodes)
			if err != nil {
				return nil, err
			}
			if c != nil {
				content = append(content, c)
			}
		}
		if len(content) > 0 {
			out["content"] = content
		}
	}
	return out, nil
}

// unknownNode converts a node outside the schema to its text (P11): a text
// node in inline content, else a paragraph holding it; nil when its text is
// empty or only whitespace.
func unknownNode(n map[string]any, depth int, inline bool, nodes *int) (map[string]any, error) {
	text, err := unknownText(n, depth, nodes)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(text) == "" {
		return nil, nil
	}
	t := map[string]any{"type": "text", "text": text}
	if inline {
		return t, nil
	}
	return map[string]any{"type": "paragraph", "content": []any{t}}, nil
}

// unknownText is the text of an unknown subtree: inline runs (text, hard
// breaks as newlines) are joined as they are, and a newline separates each
// block child from what comes before and after it. Mentions and attributes
// contribute nothing. A path deeper than MaxPageDocDepth, or more than
// maxPageDocNodes objects, is ErrInvalidPageDoc, as anywhere else.
func unknownText(n map[string]any, depth int, nodes *int) (string, error) {
	if *nodes++; depth > MaxPageDocDepth || *nodes > maxPageDocNodes {
		return "", ErrInvalidPageDoc
	}
	switch n["type"] {
	case "text":
		s, _ := n["text"].(string)
		return strings.ReplaceAll(s, "\x00", ""), nil
	case "hardBreak":
		return "\n", nil
	}
	kids, _ := n["content"].([]any)
	var b strings.Builder
	afterBlock := false
	for _, k := range kids {
		km, ok := k.(map[string]any)
		if !ok {
			continue
		}
		s, err := unknownText(km, depth+1, nodes)
		if err != nil {
			return "", err
		}
		if s == "" {
			continue
		}
		t, _ := km["type"].(string)
		block := t != "text" && t != "hardBreak"
		if b.Len() > 0 && (block || afterBlock) {
			b.WriteString("\n")
		}
		b.WriteString(s)
		afterBlock = block
	}
	return b.String(), nil
}

// num reads a JSON number (decoded with UseNumber); ok=false otherwise.
func num(v any) (float64, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	f, err := n.Float64()
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}

// headingLevel clamps to 1..3 (P11); a non-number is 1.
func headingLevel(v any) int {
	f, ok := num(v)
	if !ok || f < 1 {
		return 1
	}
	if f > 3 {
		return 3
	}
	return int(f)
}

// listStart is an integer in 1..maxListStart, else 1 (P11).
func listStart(v any) int {
	f, ok := num(v)
	if !ok || f != math.Trunc(f) || f < 1 || f > maxListStart {
		return 1
	}
	return int(f)
}

// normalizeMarks keeps allowed marks in order, each type once.
func normalizeMarks(v any) []any {
	list, _ := v.([]any)
	var out []any
	seen := map[string]bool{}
	for _, m := range list {
		mm, ok := m.(map[string]any)
		if !ok {
			continue
		}
		typ, _ := mm["type"].(string)
		if seen[typ] {
			continue
		}
		switch {
		case plainMarks[typ]:
			out = append(out, map[string]any{"type": typ})
		case typ == "link":
			attrs, _ := mm["attrs"].(map[string]any)
			href, _ := attrs["href"].(string)
			if !SafePageHref(href) {
				continue
			}
			out = append(out, map[string]any{"type": "link", "attrs": map[string]any{"href": href}})
		default:
			continue
		}
		seen[typ] = true
	}
	return out
}

// SafePageHref reports whether href may stay a link in a page document:
// http or https with a host name, or mailto with an address; at most 2,048
// characters; no whitespace, C0/C1 control characters, DEL or backslash
// anywhere (browsers strip some of them inside a scheme, "java\tscript:")
// and none of " ' < > ` (not valid unescaped in a URI, RFC 3986, and the
// usual attribute breakers); the scheme compared case-insensitively.
// Everything else (javascript:, data:, vbscript:, relative and
// protocol-relative URLs, entity-encoded schemes) is unsafe.
func SafePageHref(href string) bool {
	if href == "" || !utf8.ValidString(href) || utf8.RuneCountInString(href) > maxLinkHref {
		return false
	}
	for _, c := range href {
		switch {
		case c <= 0x20, c == 0x7f, c >= 0x80 && c <= 0x9f:
			return false
		case c == '\\', c == '"', c == '\'', c == '<', c == '>', c == '`':
			return false
		}
	}
	u, err := url.Parse(href)
	if err != nil {
		return false
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		return u.Hostname() != ""
	case "mailto":
		return u.Opaque != ""
	}
	return false
}

// TruncateUTF8 returns the longest prefix of s of at most maxBytes bytes that
// does not split a rune.
func TruncateUTF8(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	i := maxBytes
	for i > 0 && !utf8.RuneStart(s[i]) {
		i--
	}
	return s[:i]
}
