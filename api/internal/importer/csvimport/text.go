package csvimport

import (
	"fmt"
	"net/mail"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"pmapp/internal/importer/csvx"
	"pmapp/internal/wib"
)

// Field limits shared by the parsers: pm-app's own (items, labels, modules)
// and the import's bounds on what a file may make one issue carry.
const (
	MaxTitleRunes  = 300
	MaxLabelRunes  = 50
	MaxModuleRunes = 80
	// MaxNameRunes bounds a status name, person key or name. (plan)
	MaxNameRunes = 100
	// MaxLabelsPerIssue and MaxModulesPerIssue (plan): pm-app has no
	// per-task limit, but a 20 MiB file could otherwise give each of 5000
	// issues hundreds.
	MaxLabelsPerIssue  = 50
	MaxModulesPerIssue = 50
	// Untitled is the title of an issue without one.
	Untitled = "(tanpa judul)"
)

// Title is a summary as a title: trimmed, at most MaxTitleRunes, Untitled
// when empty. It is not otherwise cleaned: the API's title validator is
// the authority (T11).
func Title(v string) string {
	if t := Cut(v, MaxTitleRunes); t != "" {
		return t
	}
	return Untitled
}

// Cut trims s and cuts it to n runes.
func Cut(s string, n int) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return strings.TrimSpace(string([]rune(s)[:n]))
}

// idMonths are the Indonesian month abbreviations.
var idMonths = [12]string{"Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"}

// IndonesianDate writes t's WIB date as "3 Des 2026".
func IndonesianDate(t time.Time) string {
	t = t.In(wib.Loc)
	return fmt.Sprintf("%d %s %d", t.Day(), idMonths[t.Month()-1], t.Year())
}

// Closing is the description's closing paragraph (spec §5.10.1):
// "— Diimpor dari {Jira|Linear} {KEY} · dilaporkan oleh {nama} · dibuat
// {tanggal}", the parts without a value left out.
func Closing(sourceName, ref, reporter string, created *time.Time) string {
	parts := []string{"— Diimpor dari " + sourceName + " " + ref}
	if reporter != "" {
		parts = append(parts, "dilaporkan oleh "+reporter)
	}
	if created != nil {
		parts = append(parts, "dibuat "+IndonesianDate(*created))
	}
	return strings.Join(parts, " · ")
}

// Reporter is a reporter or creator cell as named in the closing paragraph,
// which every project viewer reads: never an address. A display name
// ("Budi <b@x.id>") is used when there is one; otherwise every token holding
// "@" is cut to its local part ("Budi budi@x.id;" → "Budi budi").
func Reporter(v string) string {
	if v == "" {
		return ""
	}
	if a, err := mail.ParseAddress(v); err == nil && strings.TrimSpace(a.Name) != "" {
		v = a.Name
	}
	if !strings.Contains(v, "@") {
		return csvx.CleanName(v, MaxNameRunes)
	}
	tokens := strings.FieldsFunc(v, func(r rune) bool {
		return unicode.IsSpace(r) || strings.ContainsRune(";,<>()\"'", r)
	})
	for i, tk := range tokens {
		if at := strings.IndexByte(tk, '@'); at >= 0 {
			tokens[i] = tk[:at]
		}
	}
	return csvx.CleanName(strings.Join(tokens, " "), MaxNameRunes)
}

// CategoryByName guesses a status category from a status name (English and
// Indonesian words); "" when nothing matches.
func CategoryByName(name string) string {
	n := strings.ToLower(name)
	has := func(words ...string) bool {
		for _, w := range words {
			if strings.Contains(n, w) {
				return true
			}
		}
		return false
	}
	switch {
	case has("cancel", "batal", "won't", "reject", "tolak", "duplicate"):
		return "cancelled"
	case has("done", "closed", "resolved", "complete", "selesai"):
		return "done"
	case has("review", "qa", "test", "tinjau"):
		return "review"
	case has("progress", "doing", "develop", "dikerjakan", "proses"):
		return "started"
	case has("backlog"):
		return "backlog"
	case has("to do", "todo", "open", "new", "selected", "baru"):
		return "unstarted"
	}
	return ""
}

// EqualFoldASCII reports whether s and b are equal ignoring ASCII case,
// without allocating (non-ASCII bytes must match exactly).
func EqualFoldASCII(s string, b []byte) bool {
	if len(s) != len(b) {
		return false
	}
	for i := 0; i < len(b); i++ {
		x, y := s[i], b[i]
		if 'A' <= x && x <= 'Z' {
			x += 'a' - 'A'
		}
		if 'A' <= y && y <= 'Z' {
			y += 'a' - 'A'
		}
		if x != y {
			return false
		}
	}
	return true
}
