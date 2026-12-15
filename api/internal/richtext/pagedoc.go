package richtext

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"golang.org/x/net/idna"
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
// deep). ErrPageDocTooLarge, which wraps it, says it is too large: the input
// or its normalised form is over MaxPageDocBytes.
var (
	ErrInvalidPageDoc  = errors.New("richtext: invalid page document")
	ErrPageDocTooLarge = fmt.Errorf("%w: over %d bytes", ErrInvalidPageDoc, MaxPageDocBytes)
)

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
// trailing newline) and NormalizePageDoc is idempotent. It does not enforce
// ProseMirror content expressions (P11): the web renderer falls back to plain-text paragraphs for a document that does
// not fit. Input that is not a JSON object with "type":"doc", has a node
// path longer than MaxPageDocDepth or more than 200,000 objects is
// ErrInvalidPageDoc; over MaxPageDocBytes, before or after normalising, is
// ErrPageDocTooLarge.
func NormalizePageDoc(raw json.RawMessage) (json.RawMessage, error) {
	d, err := ParsePageDoc(raw)
	if err != nil {
		return nil, err
	}
	return d.JSON, nil
}

// PageDoc is a normalised page document: its canonical JSON and the decoded
// tree that JSON was written from, so its text needs no second parse.
type PageDoc struct {
	JSON json.RawMessage
	root map[string]any
}

// ParsePageDoc is NormalizePageDoc keeping the tree.
func ParsePageDoc(raw json.RawMessage) (*PageDoc, error) {
	out, err := parsePageTree(raw, nil)
	if err != nil {
		return nil, err
	}
	b, err := encodePageDoc(out)
	if err != nil {
		return nil, err
	}
	return &PageDoc{JSON: b, root: out}, nil
}

// parsePageTree reads raw and builds the normalised tree.
func parsePageTree(raw json.RawMessage, image imageRule) (map[string]any, error) {
	if len(raw) > MaxPageDocBytes {
		return nil, ErrPageDocTooLarge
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
	out, err := normalizeNode(root, 1, false, &nodes, image)
	if err != nil {
		return nil, err
	}
	return out, nil
}

// encodePageDoc writes a normalised tree as canonical JSON. Not json.Marshal:
// it escapes <, > and & to six bytes each, which would let ~350 KB of code
// cross MaxPageDocBytes and fail the next pass. The output is JSON for jsonb
// and API responses, never HTML.
func encodePageDoc(root map[string]any) (json.RawMessage, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(root); err != nil {
		return nil, ErrInvalidPageDoc
	}
	b := bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
	if len(b) > MaxPageDocBytes {
		return nil, ErrPageDocTooLarge
	}
	return b, nil
}

// PublicPageDoc is the document as a stranger may read it (public share
// links): rebuilt from the allow-list by ParsePageDoc, whatever was stored,
// and every mention replaced by the plain text mentionText, so no user id or
// name leaves.
func PublicPageDoc(raw json.RawMessage, mentionText string) (json.RawMessage, error) {
	return publicDoc(raw, mentionText, nil)
}

// PublicTaskDoc is PublicPageDoc for a task description, which may hold image
// nodes (written through the API; the editor has none). An image whose src
// show accepts becomes {"type":"image","attrs":{"id":<attachment id>}}, with
// nothing else of it; any other becomes the text placeholder. No src leaves.
func PublicTaskDoc(raw json.RawMessage, mentionText, placeholder string, show func(src string) (string, bool)) (json.RawMessage, error) {
	hidden := 0
	return publicDoc(raw, mentionText, func(attrs map[string]any, inline bool) map[string]any {
		src, _ := attrs["src"].(string)
		if id, ok := show(src); ok {
			return map[string]any{"type": "image", "attrs": map[string]any{"id": id}}
		}
		if hidden++; hidden > MaxImagePlaceholders {
			return nil
		}
		t := map[string]any{"type": "text", "text": placeholder}
		if inline {
			return t
		}
		return map[string]any{"type": "paragraph", "content": []any{t}}
	})
}

// MaxImagePlaceholders is how often a task description says that an image is
// not shown: a placeholder is many times the size of the node it replaces.
const MaxImagePlaceholders = 20

// imageRule says what an image node becomes (nil: dropped); inline: it sits in
// inline content.
type imageRule func(attrs map[string]any, inline bool) map[string]any

func publicDoc(raw json.RawMessage, mentionText string, image imageRule) (json.RawMessage, error) {
	// Compacted first: jsonb comes back with spaces, which would push a stored
	// document near MaxPageDocBytes over it.
	var compact bytes.Buffer
	if err := json.Compact(&compact, raw); err != nil {
		return nil, ErrInvalidPageDoc
	}
	root, err := parsePageTree(compact.Bytes(), image)
	if err != nil {
		return nil, err
	}
	hideMentions(root, mentionText) // before encoding: written once
	return encodePageDoc(root)
}

// hideMentions rewrites the mention nodes of a normalised tree in place.
func hideMentions(n map[string]any, text string) {
	if n["type"] == "mention" {
		n["type"], n["text"] = "text", text
		delete(n, "attrs")
		return
	}
	kids, _ := n["content"].([]any)
	for _, k := range kids {
		hideMentions(k.(map[string]any), text)
	}
}

// Text is PlainText of the document with every mention rendered as "@" +
// mentionLabel(id): names come from the member store, never from the
// document (G74). mentionLabel is called once per mention, in document order.
// One walk, one buffer: linear in the document, however deep it nests.
func (d *PageDoc) Text(mentionLabel func(uuid.UUID) string) string {
	w := textWriter{label: mentionLabel}
	w.block(d.root, false)
	return string(w.buf)
}

// textWriter writes the text blocks of a normalised tree: each block's text
// trimmed, empty blocks left out, a blank line between blocks. A node with
// any inline child is one block; blocks nested inside it join its text
// without a separator, each trimmed first.
type textWriter struct {
	buf   []byte
	label func(uuid.UUID) string
}

// block writes n; nested says that it sits inside a text block.
func (w *textWriter) block(n map[string]any, nested bool) {
	kids, _ := n["content"].([]any)
	inline := false
	for _, k := range kids {
		typ, _ := k.(map[string]any)["type"].(string)
		inline = inline || isInline(typ)
	}
	if !inline {
		for _, k := range kids {
			w.block(k.(map[string]any), nested)
		}
		return
	}
	before := len(w.buf)
	if !nested && before > 0 {
		w.buf = append(w.buf, "\n\n"...)
	}
	start := len(w.buf)
	for _, k := range kids {
		km := k.(map[string]any)
		switch km["type"] {
		case "text":
			w.inline(start, km["text"].(string))
		case "hardBreak":
			w.inline(start, "\n")
		case "mention":
			id, _ := km["attrs"].(map[string]any)["id"].(string)
			w.inline(start, "@"+w.label(uuid.MustParse(id)))
		default:
			w.block(km, true)
		}
	}
	w.buf = w.buf[:start+len(bytes.TrimRightFunc(w.buf[start:], unicode.IsSpace))]
	if len(w.buf) == start {
		w.buf = w.buf[:before]
	}
}

// inline appends s to the block that begins at start, without the block's
// leading white space.
func (w *textWriter) inline(start int, s string) {
	if len(w.buf) == start {
		s = strings.TrimLeftFunc(s, unicode.IsSpace)
	}
	w.buf = append(w.buf, s...)
}

// normalizeNode returns the normalised node, or nil when it is dropped.
// inline reports whether n sits in inline content.
func normalizeNode(n map[string]any, depth int, inline bool, nodes *int, image imageRule) (map[string]any, error) {
	if *nodes++; depth > MaxPageDocDepth || *nodes > maxPageDocNodes {
		return nil, ErrInvalidPageDoc
	}
	typ, _ := n["type"].(string)
	inlineKids, container := containerNodes[typ]
	if typ == "image" && image != nil {
		attrs, _ := n["attrs"].(map[string]any)
		return image(attrs, inline), nil
	}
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
			c, err := normalizeNode(km, depth+1, inlineKids, nodes, image)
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
	b, err := unknownText(nil, n, depth, nodes)
	if err != nil {
		return nil, err
	}
	text := string(b)
	if strings.TrimSpace(text) == "" {
		return nil, nil
	}
	t := map[string]any{"type": "text", "text": text}
	if inline {
		return t, nil
	}
	return map[string]any{"type": "paragraph", "content": []any{t}}, nil
}

// unknownText appends the text of an unknown subtree to buf: inline runs
// (text, hard breaks as newlines) are joined as they are, and a newline
// separates each block child from what comes before and after it. Mentions
// and attributes contribute nothing. A path deeper than MaxPageDocDepth, or
// more than maxPageDocNodes objects, is ErrInvalidPageDoc, as anywhere else.
func unknownText(buf []byte, n map[string]any, depth int, nodes *int) ([]byte, error) {
	if *nodes++; depth > MaxPageDocDepth || *nodes > maxPageDocNodes {
		return nil, ErrInvalidPageDoc
	}
	switch n["type"] {
	case "text":
		s, _ := n["text"].(string)
		return append(buf, strings.ReplaceAll(s, "\x00", "")...), nil
	case "hardBreak":
		return append(buf, '\n'), nil
	}
	kids, _ := n["content"].([]any)
	start, afterBlock := len(buf), false
	for _, k := range kids {
		km, ok := k.(map[string]any)
		if !ok {
			continue
		}
		t, _ := km["type"].(string)
		block := t != "text" && t != "hardBreak"
		before := len(buf)
		if before > start && (block || afterBlock) {
			buf = append(buf, '\n')
		}
		body := len(buf)
		var err error
		if buf, err = unknownText(buf, km, depth+1, nodes); err != nil {
			return nil, err
		}
		if len(buf) == body { // no text: no separator either
			buf = buf[:before]
			continue
		}
		afterBlock = block
	}
	return buf, nil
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
// http or https with a host name and nothing before it (see safeAuthority),
// or mailto with an address; at most 2,048 characters; no whitespace, line
// separators, C0/C1 control characters, DEL or backslash anywhere (browsers
// strip some of them inside a scheme, "java\tscript:") and none of " ' < > `
// (not valid unescaped in a URI, RFC 3986, and the usual attribute breakers);
// the scheme compared case-insensitively. Everything else (javascript:,
// data:, vbscript:, relative and protocol-relative URLs, entity-encoded
// schemes) is unsafe. It refuses whatever the web's isAllowedPageHref refuses
// (web/src/components/pages/pageSchema.ts), so a stored link is one that the
// web shows.
func SafePageHref(href string) bool {
	if href == "" || !utf8.ValidString(href) || utf8.RuneCountInString(href) > maxLinkHref {
		return false
	}
	for _, c := range href {
		switch {
		case c <= 0x20, c == 0x7f, c >= 0x80 && c <= 0x9f, c == 0x2028, c == 0x2029:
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
		return safeAuthority(href, u)
	case "mailto":
		return u.Opaque != ""
	}
	return false
}

// hostNames maps and checks a host name as browsers do (UTS 46,
// non-transitional, without the DNS rules on hyphens and lengths).
var hostNames = idna.New(idna.MapForLookup(), idna.Transitional(false), idna.BidiRule(), idna.CheckJoiners(true),
	idna.StrictDomainName(false), idna.CheckHyphens(false), idna.VerifyDNSLength(false))

// safeAuthority reports whether the authority of u (parsed from href) is a
// host that a browser opens, with or without a port. User info is refused:
// https://bank.co.id@evil.example goes to evil.example. So are escapes in the
// host, a port over 65535, a number that is not a whole IPv4 address
// (https://2130706433 is 127.0.0.1), and names longer than DNS allows, whose
// encoding would take quadratic time.
func safeAuthority(href string, u *url.URL) bool {
	_, authority, ok := strings.Cut(href, "://")
	if !ok {
		return false
	}
	if i := strings.IndexAny(authority, "/?#"); i >= 0 {
		authority = authority[:i]
	}
	if strings.ContainsAny(authority, "@%") {
		return false
	}
	if p := u.Port(); p != "" {
		if _, err := strconv.ParseUint(p, 10, 16); err != nil {
			return false
		}
	}
	if strings.HasPrefix(authority, "[") {
		a, err := netip.ParseAddr(u.Hostname())
		return err == nil && a.Is6()
	}
	if utf8.RuneCountInString(u.Hostname()) > 253 {
		return false
	}
	// An "xn--" label must be ASCII and encode a name beyond ASCII: idna would
	// silently decode "xn--bank-" to "bank", browsers refuse it.
	beyondASCII := func(s string) bool { return strings.ContainsFunc(s, func(r rune) bool { return r > unicode.MaxASCII }) }
	for label := range strings.SplitSeq(strings.ToLower(u.Hostname()), ".") {
		if utf8.RuneCountInString(label) > 63 {
			return false
		}
		if strings.Contains(label, "xn--") {
			name, err := hostNames.ToUnicode(label)
			if err != nil || beyondASCII(label) || !beyondASCII(name) {
				return false
			}
		}
	}
	host, err := hostNames.ToASCII(u.Hostname())
	if err != nil || len(host) > 254 { // 253 and the final dot
		return false
	}
	for label := range strings.SplitSeq(host, ".") {
		if len(label) > 63 {
			return false
		}
	}
	// Once more: the rules on writing direction then see the mapped letters.
	if again, err := hostNames.ToASCII(host); err != nil || again != host {
		return false
	}
	for _, c := range []byte(host) {
		if !('a' <= c && c <= 'z' || '0' <= c && c <= '9' || c == '-' || c == '.' || c == '_') {
			return false
		}
	}
	host = strings.TrimSuffix(host, ".")
	last := host[strings.LastIndexByte(host, '.')+1:]
	if last == "" {
		return false
	}
	if strings.Trim(last, "0123456789") == "" || strings.HasPrefix(last, "0x") && strings.Trim(last[2:], "0123456789abcdef") == "" {
		a, err := netip.ParseAddr(host)
		return err == nil && a.Is4()
	}
	return true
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
