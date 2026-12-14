package search

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// isWordRune reports whether r is part of a search token: a Unicode letter
// or digit, or a combining mark (so a decomposed "naïve" stays one word).
func isWordRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || unicode.Is(unicode.Mn, r)
}

// tokens splits q into its runs of letters and digits. Everything else
// (tsquery operators & | ! ( ) : * < > ', quotes, backslashes, spaces,
// punctuation, emoji) separates tokens and is dropped.
func tokens(q string) []string {
	return strings.FieldsFunc(q, func(r rune) bool { return !isWordRune(r) })
}

// BuildPrefixQuery turns user text into a to_tsquery string: the Unicode
// letter/digit runs of q joined with " & ", the last one suffixed ":*" so a
// word still being typed matches as a prefix. Operators are dropped, so the
// result is always valid tsquery syntax; "" when q has no token.
//
//	"login gagal" → "login & gagal:*"   "a&b|c:*" → "a & b & c:*"   "!!!" → ""
func BuildPrefixQuery(q string) string {
	ts := tokens(q)
	if len(ts) == 0 {
		return ""
	}
	return strings.Join(ts, " & ") + ":*"
}

// searchTSQuery is the tsquery the search runs: BuildPrefixQuery, except that
// a q ending in something other than a letter or digit ("100%", "login ")
// has a finished last word, so it is matched whole, not as a prefix ("100%"
// must not find "1000").
func searchTSQuery(q string) string {
	tsq := BuildPrefixQuery(q)
	if tsq == "" {
		return ""
	}
	if last, _ := utf8.DecodeLastRuneInString(q); !isWordRune(last) {
		tsq = strings.TrimSuffix(tsq, ":*")
	}
	return tsq
}

// maxHeadlineWords bounds the query ts_headline gets.
const maxHeadlineWords = 8

// anyWord turns the AND query tsq of searchTSQuery into an OR of its first
// maxHeadlineWords distinct words, for ts_headline. A word that also occurs
// as the prefix being typed counts as that prefix ("a & a:*" → "a:*").
func anyWord(tsq string) string {
	if tsq == "" {
		return ""
	}
	var words []string
	for _, w := range strings.Split(tsq, " & ") {
		bare := strings.TrimSuffix(w, ":*")
		if i := slices.Index(words, bare); i >= 0 {
			words[i] = w
		} else if len(words) < maxHeadlineWords {
			words = append(words, w)
		}
	}
	return strings.Join(words, " | ")
}

// escapeLike makes s a literal inside an ILIKE pattern whose escape
// character is backslash: % and _ match only themselves.
func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// keyRe is an item key as a user types it ("BIL-142", "bil-142"): a project
// key (^[A-Z][A-Z0-9]{1,9}$, case-insensitive) and a number.
var keyRe = regexp.MustCompile(`^([A-Za-z][A-Za-z0-9]{1,9})-([0-9]+)$`)

var numberRe = regexp.MustCompile(`^[0-9]+$`)

// itemKey is a parsed key; project is "" for a bare number.
type itemKey struct {
	project string
	number  int32
}

// parseKey parses a full item key ("BIL-142", any case). ok is false for
// anything else, including a number beyond int32 (no item has it).
func parseKey(s string) (itemKey, bool) {
	m := keyRe.FindStringSubmatch(s)
	if m == nil {
		return itemKey{}, false
	}
	n, ok := parseNumber(m[2])
	if !ok {
		return itemKey{}, false
	}
	return itemKey{project: strings.ToUpper(m[1]), number: n}, true
}

// parseNumber parses a positive item number that fits work_items.number.
func parseNumber(s string) (int32, bool) {
	n, err := strconv.ParseInt(s, 10, 32)
	if err != nil || n <= 0 {
		return 0, false
	}
	return int32(n), true
}

// parseKeyOrNumber reads q as an exact key or a bare number ("142": that
// number in every visible project). ok is false when q is neither.
func parseKeyOrNumber(q string) (itemKey, bool) {
	if k, ok := parseKey(q); ok {
		return k, true
	}
	if numberRe.MatchString(q) {
		if n, ok := parseNumber(q); ok {
			return itemKey{number: n}, true
		}
	}
	return itemKey{}, false
}
