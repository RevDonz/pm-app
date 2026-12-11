package search

import "strings"

// Snippet markers: ts_headline wraps each hit in hitStart…hitStop (control
// characters that the source text is stripped of first, see searchSQL), and
// SplitSnippet turns them into segments. The api never sends HTML: the web
// renders the segments as plain text, hits inside <mark>.
const (
	hitStart = '\u0001'
	hitStop  = '\u0002'
)

// Segment is one run of snippet text; Hit marks a matched word.
type Segment struct {
	Text string `json:"text"`
	Hit  bool   `json:"hit"`
}

// SplitSnippet splits a ts_headline result marked with \u0001…\u0002 into
// segments, merging neighbours of the same kind and dropping empty ones. An
// unclosed \u0001 runs to the end; a stray \u0002 is dropped. nil for "".
func SplitSnippet(s string) []Segment {
	var out []Segment
	var b strings.Builder
	hit := false
	flush := func() {
		if b.Len() == 0 {
			return
		}
		if n := len(out); n > 0 && out[n-1].Hit == hit {
			out[n-1].Text += b.String()
		} else {
			out = append(out, Segment{Text: b.String(), Hit: hit})
		}
		b.Reset()
	}
	for _, r := range s {
		switch r {
		case hitStart:
			flush()
			hit = true
		case hitStop:
			flush()
			hit = false
		default:
			b.WriteRune(r)
		}
	}
	flush()
	return out
}
