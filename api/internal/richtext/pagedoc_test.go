package richtext_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/richtext"
)

func readDoc(t testing.TB, name string) json.RawMessage {
	t.Helper()
	b, err := os.ReadFile("testdata/pagedoc/" + name)
	require.NoError(t, err)
	return b
}

// remarshal is raw in canonical form: decoded to generic JSON and encoded
// again (object keys sorted, no HTML escaping, no trailing newline).
func remarshal(t testing.TB, raw []byte) string {
	t.Helper()
	var v any
	require.NoError(t, json.Unmarshal(raw, &v))
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	require.NoError(t, enc.Encode(v))
	return strings.TrimSuffix(buf.String(), "\n")
}

func norm(t testing.TB, doc string) map[string]any {
	t.Helper()
	out, err := richtext.NormalizePageDoc(json.RawMessage(doc))
	require.NoError(t, err, doc)
	var v map[string]any
	require.NoError(t, json.Unmarshal(out, &v))
	return v
}

// para wraps inline nodes (JSON) in a doc with one paragraph.
func para(inline ...string) string {
	return `{"type":"doc","content":[{"type":"paragraph","content":[` + strings.Join(inline, ",") + `]}]}`
}

// firstInline is the paragraph's inline content of a para() document.
func firstInline(t testing.TB, v map[string]any) []any {
	t.Helper()
	blocks := v["content"].([]any)
	p := blocks[0].(map[string]any)
	require.Equal(t, "paragraph", p["type"])
	c, _ := p["content"].([]any)
	return c
}

func TestNormalizeKeepsAllowedDoc(t *testing.T) {
	raw := readDoc(t, "allowed.json")
	out, err := richtext.NormalizePageDoc(raw)
	require.NoError(t, err)
	assert.Equal(t, remarshal(t, raw), string(out))
}

func TestNormalizeDropsForbiddenAttrs(t *testing.T) {
	evil := `"class":"fixed inset-0","style":"opacity:0","target":"_self","rel":"opener","onclick":"alert(1)","id":"x"`
	doc := `{"type":"doc","attrs":{` + evil + `},"content":[
	  {"type":"paragraph","attrs":{` + evil + `},"content":[{"type":"text","text":"a","attrs":{` + evil + `},
	     "marks":[{"type":"bold","attrs":{` + evil + `}},{"type":"link","attrs":{"href":"https://a.b",` + evil + `}}]}]},
	  {"type":"heading","attrs":{"level":7,` + evil + `},"content":[{"type":"text","text":"h7"}]},
	  {"type":"heading","attrs":{"level":0},"content":[{"type":"text","text":"h0"}]},
	  {"type":"heading","attrs":{"level":2.9},"content":[{"type":"text","text":"h2"}]},
	  {"type":"orderedList","attrs":{"start":"x","type":"a"},"content":[{"type":"listItem","attrs":{` + evil + `},"content":[{"type":"paragraph"}]}]},
	  {"type":"orderedList","attrs":{"start":100001},"content":[]},
	  {"type":"orderedList","attrs":{"start":42},"content":[]},
	  {"type":"codeBlock","attrs":{"language":"<script>"},"content":[{"type":"text","text":"x"}]},
	  {"type":"codeBlock","attrs":{"language":"c++"},"content":[{"type":"text","text":"y"}]},
	  {"type":"codeBlock","attrs":{"language":"abcdefghijklmnopqrstu"}},
	  {"type":"taskList","content":[{"type":"taskItem","attrs":{"checked":"yes"}},{"type":"taskItem","attrs":{"checked":true,` + evil + `}},{"type":"taskItem"}]},
	  {"type":"blockquote","attrs":{` + evil + `}},
	  {"type":"horizontalRule","attrs":{` + evil + `},"content":[{"type":"text","text":"anak"}],"marks":[{"type":"bold"}]},
	  {"type":"bulletList","attrs":{` + evil + `}}
	]}`
	out, err := richtext.NormalizePageDoc(json.RawMessage(doc))
	require.NoError(t, err)
	s := string(out)
	for _, k := range []string{"class", "style", "target", "rel", "onclick", `"id"`, "fixed inset", "opener", "alert"} {
		assert.NotContains(t, s, k)
	}
	var v map[string]any
	require.NoError(t, json.Unmarshal(out, &v))
	_, hasAttrs := v["attrs"]
	assert.False(t, hasAttrs, "doc has no attributes")
	b := v["content"].([]any)
	attrs := func(i int) map[string]any {
		a, _ := b[i].(map[string]any)["attrs"].(map[string]any)
		return a
	}
	assert.Nil(t, attrs(0), "paragraph has no attributes")
	text := b[0].(map[string]any)["content"].([]any)[0].(map[string]any)
	_, hasAttrs = text["attrs"]
	assert.False(t, hasAttrs, "text has no attributes")
	assert.Equal(t, []any{map[string]any{"type": "bold"}, map[string]any{"type": "link", "attrs": map[string]any{"href": "https://a.b"}}}, text["marks"])
	assert.Equal(t, map[string]any{"level": 3.0}, attrs(1))
	assert.Equal(t, map[string]any{"level": 1.0}, attrs(2))
	assert.Equal(t, map[string]any{"level": 2.0}, attrs(3))
	assert.Equal(t, map[string]any{"start": 1.0}, attrs(4))
	assert.Nil(t, b[4].(map[string]any)["content"].([]any)[0].(map[string]any)["attrs"], "listItem has no attributes")
	assert.Equal(t, map[string]any{"start": 1.0}, attrs(5))
	assert.Equal(t, map[string]any{"start": 42.0}, attrs(6))
	assert.Nil(t, attrs(7), "<script> language removed")
	assert.Equal(t, map[string]any{"language": "c++"}, attrs(8))
	assert.Nil(t, attrs(9), "21 characters removed")
	items := b[10].(map[string]any)["content"].([]any)
	for i, want := range []bool{false, true, false} {
		assert.Equal(t, map[string]any{"checked": want}, items[i].(map[string]any)["attrs"], i)
	}
	assert.Nil(t, attrs(11))
	hr := b[12].(map[string]any)
	assert.Equal(t, map[string]any{"type": "horizontalRule"}, hr, "no attrs, content or marks on a leaf block")
	assert.Nil(t, attrs(13))
}

func TestNormalizeLinks(t *testing.T) {
	long := "https://contoh.co.id/" + strings.Repeat("a", 2048-len("https://contoh.co.id/"))
	require.Len(t, long, 2048)
	// The limit counts characters (ruling 3b T5): 2,048 "é"-heavy runes are
	// more than 2,048 bytes and still fine.
	longRunes := "https://contoh.co.id/" + strings.Repeat("é", 2048-len("https://contoh.co.id/"))
	require.Equal(t, 2048, utf8.RuneCountInString(longRunes))
	kept := []string{
		"http://contoh.co.id", "https://contoh.co.id/a?b=c#d", "HTTPS://CONTOH.CO.ID", "HtTp://x.y", "mailto:tim@contoh.co.id",
		"MAILTO:a@b.c", long, longRunes, "https://contoh.co.id:8443/x",
	}
	removed := []string{
		"javascript:x", "JaVaScRiPt:x", " javascript:x", "javascript :x", "java\tscript:x", "java\nscript:x", "\x01javascript:x",
		"javascript&#58;x", "&#106;avascript:x", "javascript&colon;x", "jav&#x61;script:x",
		"data:text/html,x", "DATA:text/html;base64,PHNjcmlwdD4=", "vbscript:x", "file:///etc/passwd", "ftp://x.y",
		"//evil", "/x", "x", "#a", "", " ", "https:", "https://", "https:\\\\evil", "https:evil", "mailto:", "http ://x",
		"https://contoh.co.id/ a", "https://x.y\u0000", long + "a", "javascript\uFF1Ax", "\u0085javascript:x",
		longRunes + "é", "http://:80", "https://:443/x", `https://x.y/"onmouseover="alert(1)`, "https://x.y/'a'", "https://x.y/<script>",
		"https://x.y/a>b", "https://x.y/`a`", `mailto:a@b.c"`,
	}
	for _, href := range kept {
		b, _ := json.Marshal(href)
		in := firstInline(t, norm(t, para(`{"type":"text","text":"t","marks":[{"type":"link","attrs":{"href":`+string(b)+`}}]}`)))
		require.Len(t, in, 1, href)
		assert.Equal(t, []any{map[string]any{"type": "link", "attrs": map[string]any{"href": href}}}, in[0].(map[string]any)["marks"], href)
	}
	for _, href := range removed {
		b, _ := json.Marshal(href)
		in := firstInline(t, norm(t, para(`{"type":"text","text":"t","marks":[{"type":"bold"},{"type":"link","attrs":{"href":`+string(b)+`}}]}`)))
		require.Len(t, in, 1, href)
		assert.Equal(t, map[string]any{"type": "text", "text": "t", "marks": []any{map[string]any{"type": "bold"}}}, in[0], "%q: mark removed, text kept", href)
	}
	// A link without href, with a non-string href, or a mark that is not an object.
	for _, m := range []string{`{"type":"link"}`, `{"type":"link","attrs":{"href":7}}`, `"link"`, `{"type":7}`, `{"type":"underline"}`} {
		in := firstInline(t, norm(t, para(`{"type":"text","text":"t","marks":[`+m+`]}`)))
		assert.Equal(t, map[string]any{"type": "text", "text": "t"}, in[0], m)
	}
}

func TestNormalizeMentions(t *testing.T) {
	id := uuid.Must(uuid.NewV7())
	in := firstInline(t, norm(t, para(
		`{"type":"mention","attrs":{"id":"`+id.String()+`","label":"Admin palsu","mentionSuggestionChar":"@"}}`,
		`{"type":"mention","attrs":{"id":"x","label":"Siapa"}}`,
		`{"type":"mention","attrs":{"id":"`+strings.ToUpper(id.String())+`"}}`,
		`{"type":"mention"}`,
		`{"type":"text","text":"!"}`,
	)))
	require.Len(t, in, 3)
	assert.Equal(t, map[string]any{"type": "mention", "attrs": map[string]any{"id": id.String()}}, in[0], "label removed")
	assert.Equal(t, map[string]any{"type": "mention", "attrs": map[string]any{"id": id.String()}}, in[1], "id canonicalised")
	assert.Equal(t, "!", in[2].(map[string]any)["text"])
}

func TestNormalizeUnknownNodes(t *testing.T) {
	v := norm(t, `{"type":"doc","content":[
	  {"type":"iframe","attrs":{"src":"https://evil"},"content":[{"type":"text","text":"isi iframe"}]},
	  {"type":"image","attrs":{"src":"x"}},
	  {"type":"table","content":[{"type":"tableRow","content":[
	    {"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":"sel satu"}]}]},
	    {"type":"tableCell","content":[{"type":"paragraph","content":[{"type":"text","text":"sel dua"}]}]}]}]},
	  {"type":"script","content":[{"type":"text","text":"alert(1)"}]},
	  {"type":"paragraph","content":[{"type":"text","text":"a"},{"type":"emoji","content":[{"type":"text","text":"senyum"}]},{"type":"emoji"}]}
	]}`)
	b := v["content"].([]any)
	require.Len(t, b, 4, "the empty image is removed")
	p := func(text string) map[string]any {
		return map[string]any{"type": "paragraph", "content": []any{map[string]any{"type": "text", "text": text}}}
	}
	assert.Equal(t, p("isi iframe"), b[0])
	assert.Equal(t, p("sel satu\nsel dua"), b[1])
	assert.Equal(t, p("alert(1)"), b[2])
	assert.Equal(t, map[string]any{"type": "paragraph", "content": []any{
		map[string]any{"type": "text", "text": "a"}, map[string]any{"type": "text", "text": "senyum"},
	}}, b[3], "an unknown inline node becomes a text node; an empty one goes")

	raw := readDoc(t, "hostile.json")
	out, err := richtext.NormalizePageDoc(raw)
	require.NoError(t, err)
	plain := richtext.PlainText(out)
	for _, run := range textRuns(t, raw) {
		assert.Contains(t, plain, run, "text run kept")
	}
	assert.NoError(t, checkAllowed(out))
}

// textRuns collects every non-empty "text" string of a JSON document, except
// under the leaf nodes horizontalRule, hardBreak and mention: content there
// is outside the schema, never shown by the editor, and dropped on purpose
// (controller ruling 3b T5, rulings.md "Controller rulings during
// execution").
func textRuns(t testing.TB, raw []byte) []string {
	var v any
	require.NoError(t, json.Unmarshal(raw, &v))
	var out []string
	var walk func(v any)
	walk = func(v any) {
		switch x := v.(type) {
		case map[string]any:
			if s, ok := x["text"].(string); ok && s != "" {
				out = append(out, s)
			}
			switch x["type"] {
			case "horizontalRule", "hardBreak", "mention":
				return
			}
			for _, c := range x {
				walk(c)
			}
		case []any:
			for _, c := range x {
				walk(c)
			}
		}
	}
	walk(v)
	return out
}

// inflating is under 2 MiB but normalises to more: every tiny unknown node
// becomes a paragraph holding a text node.
func inflating() string {
	return `{"type":"doc","content":[` + strings.TrimSuffix(strings.Repeat(`{"type":"q","content":[{"type":"text","text":"a"}]},`, 40000), ",") + `]}`
}

// deep is a doc whose longest node path has exactly n nodes (n >= 3): doc,
// n-3 blockquotes, a paragraph and a text node.
func deep(n int) string {
	var b strings.Builder
	b.WriteString(`{"type":"doc","content":[`)
	for i := 0; i < n-3; i++ {
		b.WriteString(`{"type":"blockquote","content":[`)
	}
	b.WriteString(`{"type":"paragraph","content":[{"type":"text","text":"x"}]}`)
	for i := 0; i < n-3; i++ {
		b.WriteString(`]}`)
	}
	b.WriteString(`]}`)
	return b.String()
}

func TestNormalizeRejects(t *testing.T) {
	big := para(`{"type":"text","text":"` + strings.Repeat("a", richtext.MaxPageDocBytes) + `"}`)
	for name, doc := range map[string]string{
		"empty": ``, "null": `null`, "array": `[]`, "string": `"doc"`, "number": `1`, "missing type": `{"content":[]}`,
		"type not string": `{"type":1}`, "root paragraph": `{"type":"paragraph"}`, "trailing": `{"type":"doc"} {}`, "broken": `{"type":"doc"`,
		"depth 65": deep(65), "over 2 MiB": big,
		"deep unknown": strings.Replace(deep(65), `"blockquote"`, `"weird"`, 1),
		"deep arrays":  `{"type":"doc","content":` + strings.Repeat("[", 20000) + strings.Repeat("]", 20000) + `}`,
		"deep lists": `{"type":"doc","content":[` + strings.Repeat(`{"type":"bulletList","content":[{"type":"listItem","content":[`, 32) +
			`{"type":"paragraph"}` + strings.Repeat(`]}]}`, 32) + `]}`,
		"output over 2 MiB": inflating(),
		"over 200k nodes":   `{"type":"doc","content":[` + strings.TrimSuffix(strings.Repeat(`{},`, 210000), ",") + `]}`,
	} {
		_, err := richtext.NormalizePageDoc(json.RawMessage(doc))
		assert.ErrorIs(t, err, richtext.ErrInvalidPageDoc, name)
	}
	_, err := richtext.NormalizePageDoc(json.RawMessage(deep(64)))
	assert.NoError(t, err, "depth 64 is allowed")
	require.Less(t, len(inflating()), richtext.MaxPageDocBytes, "the input itself is under the limit")
	_, err = richtext.NormalizePageDoc(json.RawMessage(`{"type":"doc","content":[` + strings.TrimSuffix(strings.Repeat(`{},`, 1000), ",") + `]}`))
	assert.NoError(t, err, "a thousand empty unknown nodes are fine")
	for _, doc := range []string{`{"type":"doc"}`, `{"type":"doc","content":[]}`, `{"type":"doc","content":"x"}`} {
		out, err := richtext.NormalizePageDoc(json.RawMessage(doc))
		require.NoError(t, err, doc)
		assert.JSONEq(t, `{"type":"doc"}`, string(out), doc)
	}
}

func TestNormalizeStripsNUL(t *testing.T) {
	// jsonb cannot hold U+0000; a text run keeps the rest.
	in := firstInline(t, norm(t, para(`{"type":"text","text":"a\u0000b"}`, `{"type":"text","text":"\u0000"}`)))
	assert.Equal(t, []any{map[string]any{"type": "text", "text": "ab"}}, in)
}

func TestNormalizeIdempotent(t *testing.T) {
	for _, f := range []string{"allowed.json", "hostile.json"} {
		once, err := richtext.NormalizePageDoc(readDoc(t, f))
		require.NoError(t, err, f)
		twice, err := richtext.NormalizePageDoc(once)
		require.NoError(t, err, f)
		assert.Equal(t, string(once), string(twice), f)
	}
}

func TestTruncateUTF8(t *testing.T) {
	s := strings.Repeat("é", 100)
	got := richtext.TruncateUTF8(s, 51)
	assert.Len(t, got, 50)
	assert.True(t, utf8.ValidString(got))
	assert.Equal(t, s, richtext.TruncateUTF8(s, 200))
	assert.Equal(t, "", richtext.TruncateUTF8(s, 1))
	assert.Equal(t, "ab", richtext.TruncateUTF8("abc", 2))
	assert.Equal(t, "", richtext.TruncateUTF8("abc", 0))
	emoji := "a😀b"
	assert.Equal(t, "a", richtext.TruncateUTF8(emoji, 4))
	assert.Equal(t, "a😀", richtext.TruncateUTF8(emoji, 5))
}

func TestPageDocText(t *testing.T) {
	a, unknown := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	doc := para(`{"type":"text","text":"Halo "}`, `{"type":"mention","attrs":{"id":"`+a.String()+`","label":"Palsu"}}`,
		`{"type":"text","text":" dan "}`, `{"type":"mention","attrs":{"id":"`+unknown.String()+`"}}`, `{"type":"mention","attrs":{"id":"bukan"}}`)
	d, err := richtext.ParsePageDoc(json.RawMessage(doc))
	require.NoError(t, err)
	var ids []uuid.UUID
	got := d.Text(func(id uuid.UUID) string {
		ids = append(ids, id)
		if id == a {
			return "Budi"
		}
		return ""
	})
	assert.Equal(t, "Halo @Budi dan @", got)
	assert.Equal(t, []uuid.UUID{a, unknown}, ids)
}

// sameText checks PageDoc.Text against PlainText, an independent (slower)
// walk over the JSON: without labels both render a mention as "@" + its id.
func sameText(d *richtext.PageDoc) error {
	want := richtext.PlainText(d.JSON)
	var ids []uuid.UUID
	got := d.Text(func(id uuid.UUID) string {
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
		return id.String()
	})
	if got != want {
		return fmt.Errorf("text %q, PlainText %q", got, want)
	}
	if want := richtext.ExtractMentions(d.JSON); !slices.Equal(ids, want) {
		return fmt.Errorf("mentions %v, ExtractMentions %v", ids, want)
	}
	return nil
}

func TestPageDocTextEqualsPlainText(t *testing.T) {
	x, sp := `{"type":"text","text":" x "}`, `{"type":"text","text":" \t "}`
	p := func(kids ...string) string { return `{"type":"paragraph","content":[` + strings.Join(kids, ",") + `]}` }
	q := func(kids ...string) string {
		return `{"type":"blockquote","content":[` + strings.Join(kids, ",") + `]}`
	}
	docs := []string{deep(64), para(), para(sp), para(x, sp, `{"type":"hardBreak"}`), `{"type":"doc"}`}
	for _, body := range []string{
		p(x) + "," + p(sp) + "," + p(x), p() + "," + p(x), q(q(p(x), p(x)), p(x)),
		// Inline beside block content: the normaliser allows it (P11).
		q(x, p(x), p(x), x), q(sp, p(sp), q(sp, p(x)), sp), q(p(x), x, q(p(x), p(x))) + "," + p(x), q(sp, q(p(sp))) + "," + x, x + "," + p(x),
	} {
		docs = append(docs, `{"type":"doc","content":[`+body+`]}`)
	}
	for _, doc := range docs {
		d, err := richtext.ParsePageDoc(json.RawMessage(doc))
		require.NoError(t, err, doc)
		assert.NoError(t, sameText(d), doc)
	}
	for _, f := range []string{"allowed.json", "hostile.json"} {
		d, err := richtext.ParsePageDoc(readDoc(t, f))
		require.NoError(t, err)
		assert.NoError(t, sameText(d), f)
	}
}

func TestPageDocTooLarge(t *testing.T) {
	for name, doc := range map[string]string{
		"input": para(`{"type":"text","text":"` + strings.Repeat("a", richtext.MaxPageDocBytes) + `"}`), "output": inflating(),
	} {
		_, err := richtext.NormalizePageDoc(json.RawMessage(doc))
		assert.ErrorIs(t, err, richtext.ErrPageDocTooLarge, name)
	}
	_, err := richtext.NormalizePageDoc(json.RawMessage(deep(65)))
	assert.NotErrorIs(t, err, richtext.ErrPageDocTooLarge)
}

// The authority of a link, and everything the web's isAllowedPageHref
// refuses (its own table in pageSchema.test.tsx holds the same cases).
func TestSafePageHrefAuthority(t *testing.T) {
	for _, href := range []string{
		"https://contoh.co.id/@budi", "https://contoh.co.id/a?b=c@d", "https://contoh.co.id?x=a@b", "https://contoh.co.id/#a@b", "mailto:a@b.c?subject=Halo%20tim",
		"http://localhost:8780/p/HAL", "https://[::1]:8080/x", "http://172.30.81.2:8790", "https://contoh.co.id.", "https://contoh.co.id:/x",
		"https://bücher.example/ß", "https://日本.example", "https://xn--bcher-kva.example", "https://sub_domain.contoh.co.id", "https://a--b.example",
		"https://1a.example", "https://a.b?x=%zz", "https://a.b/%C3%A9#bagian-2", "https://a.b:65535", "https://3com.example",
	} {
		assert.True(t, richtext.SafePageHref(href), "%q", href)
	}
	for _, href := range []string{
		// Not the place it looks like.
		"https://bank.co.id@evil.example", "https://bank.co.id@evil.example/login", "https://bank.co.id:443@evil.example", "https://u@a.b/", "http://u:p@a.b",
		"HTTPS://BANK.CO.ID@evil.example", "https://@a.b", "https://@", "https://a@b@c.d", "https://bank.co.id%40evil.example", "https://bank.co.id%2F@evil.example",
		// What url.Parse refuses and browsers repair, and the other way round.
		"https://a.b/%zz", "https://a.b/#%g1", "https://%41.b/", "https://%C3%A9.b", "https://a.b:8x/", "https://[::1", "mailto:/a@b.c", "mailto:?subject=x", "mailto:#x",
		"https://a.b/#x\u2028y", "https://a.b/\u2029", "https:/a.b", "https://?x", "https://#x", "https://a{b}.c", "https://a|b.c", "https://a^b.c", "https://a.b:65536", "https://a.b:99999/",
		// Numbers that are another address than they look like, or none.
		"http://2130706433", "http://0x7f000001", "http://0x7f.1", "http://127.1", "http://0177.0.0.1", "http://1.2.3.256", "http://1.2.3.4.5", "http://a.b.999",
		"http://[1.2.3.4]", "http://[::1%25eth0]/", "http://[g::1]",
		// Names that are none.
		"https://" + strings.Repeat("a", 64) + ".id", "https://" + strings.Repeat("a.", 127) + "id",
		"https://xn--/", "https://xn--a", "https://xn--xn--", "https://xn--..x", "https://xn--bank-", "https://xn--\u0627-", "https://a\u2135b.co", "https://\u00ad/", "https://a\uFF0Fb.c", "https://a\uFF20b.c", "https://.", "https://a\u200db.c",
	} {
		assert.False(t, richtext.SafePageHref(href), "%q", href)
	}
}

// A fixed table for the href rule, independent of the fuzz oracle.
func TestSafePageHref(t *testing.T) {
	for href, want := range map[string]bool{
		"https://contoh.co.id":    true,
		"http://a.b:8080/x?y=1#z": true,
		"mailto:a@b.c":            true,
		"MaIlTo:a@b.c":            true,
		"https://a.b/%22%3C%3E":   true,
		"javascript:alert(1)":     false,
		"https://a.b/\"x":         false,
		"https://a.b/'x":          false,
		"https://a.b/<x":          false,
		"https://a.b/>x":          false,
		"https://a.b/`x":          false,
		"http://:80":              false,
		"https://":                false,
		"https:///x":              false,
		"mailto:":                 false,
		"https://a.b/\\x":         false,
		"https://a.b/ x":          false,
		"\x00https://a.b":         false,
		"https://a.b/\x7f":        false,
		"tel:123":                 false,
		"https://a.b/" + strings.Repeat("x", 2048-len("https://a.b/")):       true,
		"https://a.b/" + strings.Repeat("x", 2048-len("https://a.b/")) + "x": false,
	} {
		assert.Equal(t, want, richtext.SafePageHref(href), "%q", href)
	}
}

// json.Marshal would escape <, > and & to six bytes each, so ~400 KB of them
// in a code block would cross 2 MiB and fail a second pass. The output is
// written without HTML escaping (it is JSON for jsonb, not HTML).
func TestNormalizeKeepsHTMLCharacters(t *testing.T) {
	code := strings.Repeat("<>&", 140000)
	doc := `{"type":"doc","content":[{"type":"codeBlock","content":[{"type":"text","text":"` + code + `"}]}]}`
	out, err := richtext.NormalizePageDoc(json.RawMessage(doc))
	require.NoError(t, err)
	assert.Contains(t, string(out), "<>&<>&")
	assert.NotContains(t, string(out), `\u003c`)
	assert.False(t, bytes.HasSuffix(out, []byte("\n")), "no trailing newline")
	again, err := richtext.NormalizePageDoc(out)
	require.NoError(t, err)
	assert.Equal(t, string(out), string(again))
}

func TestNormalizeUnknownKeepsInnerSpaces(t *testing.T) {
	in := firstInline(t, norm(t, para(`{"type":"text","text":"x"}`,
		`{"type":"emoji","content":[{"type":"text","text":" a "},{"type":"text","text":"b "},{"type":"hardBreak"},{"type":"text","text":"c"}]}`)))
	assert.Equal(t, " a b \nc", in[1].(map[string]any)["text"], "inline runs joined as they are")
	b := norm(t, `{"type":"doc","content":[{"type":"box","content":[
	  {"type":"text","text":"a "},{"type":"paragraph","content":[{"type":"text","text":"b"}]},{"type":"text","text":" c"},
	  {"type":"paragraph","content":[{"type":"text","text":"d"}]},{"type":"paragraph","content":[{"type":"text","text":"e"}]}]}]}`)["content"].([]any)
	assert.Equal(t, "a \nb\n c\nd\ne", b[0].(map[string]any)["content"].([]any)[0].(map[string]any)["text"], "only block children get newlines")
	assert.Nil(t, norm(t, `{"type":"doc","content":[{"type":"box","content":[{"type":"text","text":"  "}]}]}`)["content"], "whitespace-only: dropped")
}

// --- independent allow-list walker (does not share code with pagedoc.go) ---

var (
	languageRe = regexp.MustCompile(`^[a-z0-9+#-]{1,20}$`)
	allowNodes = map[string]bool{"doc": true, "paragraph": true, "heading": true, "bulletList": true, "orderedList": true,
		"listItem": true, "taskList": true, "taskItem": true, "blockquote": true, "codeBlock": true, "horizontalRule": true,
		"hardBreak": true, "text": true, "mention": true}
	allowMarks = map[string]bool{"bold": true, "italic": true, "strike": true, "code": true, "link": true}
	nodeKeys   = map[string]bool{"type": true, "attrs": true, "content": true, "text": true, "marks": true}
)

func safeHref(h string) bool {
	if h == "" || utf8.RuneCountInString(h) > 2048 || strings.ContainsAny(h, "\\\"'<>`") {
		return false
	}
	for _, c := range h {
		if c <= 0x20 || c == 0x7f || (c >= 0x80 && c <= 0x9f) {
			return false
		}
	}
	u, err := url.Parse(h)
	if err != nil {
		return false
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		return u.Hostname() != "" && u.User == nil
	case "mailto":
		return u.Opaque != ""
	}
	return false
}

func checkAllowed(raw []byte) error {
	var v any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&v); err != nil {
		return err
	}
	root, ok := v.(map[string]any)
	if !ok || root["type"] != "doc" {
		return errors.New("root is not a doc")
	}
	var walk func(n map[string]any, depth int) error
	walk = func(n map[string]any, depth int) error {
		if depth > richtext.MaxPageDocDepth {
			return errors.New("too deep")
		}
		for k := range n {
			if !nodeKeys[k] {
				return errors.New("key " + k)
			}
		}
		typ, _ := n["type"].(string)
		if !allowNodes[typ] {
			return errors.New("node " + typ)
		}
		if _, ok := n["text"]; ok != (typ == "text") {
			return errors.New("text key on " + typ)
		}
		if typ == "text" {
			s, _ := n["text"].(string)
			if s == "" || strings.ContainsRune(s, 0) {
				return errors.New("bad text")
			}
		}
		if a, ok := n["attrs"]; ok {
			attrs, ok := a.(map[string]any)
			if !ok || len(attrs) == 0 {
				return errors.New("bad attrs on " + typ)
			}
			for k, val := range attrs {
				switch {
				case typ == "heading" && k == "level":
					if val != json.Number("1") && val != json.Number("2") && val != json.Number("3") {
						return errors.New("level")
					}
				case typ == "orderedList" && k == "start":
					num, ok := val.(json.Number)
					i, err := num.Int64()
					if !ok || err != nil || i < 1 || i > 100000 {
						return errors.New("start")
					}
				case typ == "taskItem" && k == "checked":
					if _, ok := val.(bool); !ok {
						return errors.New("checked")
					}
				case typ == "codeBlock" && k == "language":
					s, _ := val.(string)
					if !languageRe.MatchString(s) {
						return errors.New("language")
					}
				case typ == "mention" && k == "id":
					s, _ := val.(string)
					if id, err := uuid.Parse(s); err != nil || id.String() != s {
						return errors.New("mention id")
					}
				default:
					return errors.New("attr " + typ + "." + k)
				}
			}
		}
		if typ == "mention" {
			if a, _ := n["attrs"].(map[string]any); a == nil || a["id"] == nil {
				return errors.New("mention without id")
			}
		}
		if m, ok := n["marks"]; ok {
			marks, ok := m.([]any)
			if !ok || len(marks) == 0 || (typ != "text" && typ != "mention") {
				return errors.New("marks on " + typ)
			}
			for _, mk := range marks {
				mm, ok := mk.(map[string]any)
				if !ok {
					return errors.New("mark not object")
				}
				mt, _ := mm["type"].(string)
				if !allowMarks[mt] {
					return errors.New("mark " + mt)
				}
				for k := range mm {
					if k != "type" && k != "attrs" {
						return errors.New("mark key " + k)
					}
				}
				a, hasAttrs := mm["attrs"].(map[string]any)
				if mt != "link" && hasAttrs {
					return errors.New("attrs on mark " + mt)
				}
				if mt == "link" {
					h, _ := a["href"].(string)
					if len(a) != 1 || !safeHref(h) {
						return errors.New("unsafe link " + h)
					}
				}
			}
		}
		if c, ok := n["content"]; ok {
			kids, ok := c.([]any)
			if !ok || len(kids) == 0 {
				return errors.New("bad content on " + typ)
			}
			for _, k := range kids {
				km, ok := k.(map[string]any)
				if !ok {
					return errors.New("child not object")
				}
				if err := walk(km, depth+1); err != nil {
					return err
				}
			}
		}
		return nil
	}
	return walk(root, 1)
}

func FuzzNormalizePageDoc(f *testing.F) {
	for _, name := range []string{"allowed.json", "hostile.json"} {
		f.Add(string(readDoc(f, name)))
	}
	f.Add(deep(64))
	f.Add(para(`{"type":"text","text":"x","marks":[{"type":"link","attrs":{"href":"javascript:x"}}]}`))
	f.Add(`{"type":"doc","content":[{"type":"x","content":[{"type":"y","content":[{"type":"text","text":"z"}]}]}]}`)
	f.Add(inflating())
	f.Add(`{"type":"doc","content":[{"type":"blockquote","content":[{"type":"text","text":" a "},{"type":"paragraph","content":[{"type":"text","text":" b "}]},{"type":"mention","attrs":{"id":"01937a2c-1b2c-7d3e-8f40-123456789abc"}}]}]}`)
	f.Add(`{"type":"doc","content":[{"type":"codeBlock","content":[{"type":"text","text":"` + strings.Repeat("<>&", 1000) + `"}]}]}`)
	f.Add("{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\",\"content\":[{\"type\":\"text\",\"text\":\"a\xff\xfeb\"}]}]}")
	f.Add(para(`{"type":"text","text":"x","marks":[{"type":"link","attrs":{"href":"http://:80"}}]}`))
	f.Fuzz(func(t *testing.T, in string) {
		d, err := richtext.ParsePageDoc(json.RawMessage(in))
		if err != nil {
			if !errors.Is(err, richtext.ErrInvalidPageDoc) {
				t.Fatalf("unexpected error %v", err)
			}
			return
		}
		out := d.JSON
		if err := sameText(d); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		if len(out) > richtext.MaxPageDocBytes {
			t.Fatalf("output over the limit: %d", len(out))
		}
		if err := checkAllowed(out); err != nil {
			t.Fatalf("output not allowed: %v\n%s", err, out)
		}
		again, err := richtext.NormalizePageDoc(out)
		if err != nil || !bytes.Equal(again, out) {
			t.Fatalf("not idempotent: %v\n%s\n%s", err, out, again)
		}
	})
}
