package httpx

import "unicode"

// BadLabelRune refuses characters that could disguise or break a one-line
// label (a token name, a webhook description) in a list or an email: control
// (Cc), format (Cf: bidi overrides, zero-width characters), line and
// paragraph separators (Zl, Zp). The zero-width joiner stays, emoji
// sequences need it.
func BadLabelRune(r rune) bool {
	const zwj = '\u200d'
	return r != zwj && unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp)
}
