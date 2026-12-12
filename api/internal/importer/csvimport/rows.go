package csvimport

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"pmapp/internal/importer/csvx"
	"pmapp/internal/wib"
)

// Shared row readers of the Jira and Linear parsers. Warnings name the
// column, never the cell.

// FirstOf returns the first non-empty value among the columns.
func FirstOf(r csvx.Row, cols ...string) string {
	for _, c := range cols {
		if v := r.Get(c); v != "" {
			return v
		}
	}
	return ""
}

// Instant reads a date-time column with the parser's parse; an unparsable
// value is nil with the warning invalid_date.
func Instant(w *csvx.Warnings, r csvx.Row, col string, parse func(string) (time.Time, bool)) *time.Time {
	v := r.Get(col)
	if v == "" {
		return nil
	}
	t, ok := parse(v)
	if !ok {
		w.Add(r.Line, "invalid_date", fmt.Sprintf("Tanggal di kolom %s tidak bisa dibaca; dikosongkan.", col))
		return nil
	}
	return &t
}

// CalendarDate reads a date column as its WIB calendar date, as midnight
// UTC (the form of a date column).
func CalendarDate(w *csvx.Warnings, r csvx.Row, col string, parse func(string) (time.Time, bool)) *time.Time {
	t := Instant(w, r, col, parse)
	if t == nil {
		return nil
	}
	y, m, d := t.In(wib.Loc).Date()
	day := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	return &day
}

// Estimate reads the first non-empty of cols as story points: a decimal
// comma is accepted, the value is rounded (math.Round); outside 0–100 or not
// a number it is nil with the warning invalid_estimate naming label.
func Estimate(w *csvx.Warnings, r csvx.Row, label string, cols ...string) *int16 {
	v := FirstOf(r, cols...)
	if v == "" {
		return nil
	}
	f, err := strconv.ParseFloat(strings.Replace(v, ",", ".", 1), 64)
	if err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
		if n := math.Round(f); n >= 0 && n <= 100 {
			e := int16(n)
			return &e
		}
	}
	w.Add(r.Line, "invalid_estimate", label+" bukan angka 0–100; estimasi dikosongkan.")
	return nil
}

func (f *File) warnings() *csvx.Warnings {
	if f.Warnings == nil {
		f.Warnings = &csvx.Warnings{}
	}
	return f.Warnings
}

// Parents applies the one-level rule: an issue whose parent has a parent of
// its own (by the parents as read, so chains and cycles detach every
// nested issue) is detached with parent_nested; pm-app sub-tasks have no
// sub-tasks.
func (f *File) Parents() {
	w := f.warnings()
	parentOf := make(map[string]string, len(f.Issues))
	for _, is := range f.Issues {
		parentOf[is.Ref] = is.ParentRef
	}
	for i := range f.Issues {
		is := &f.Issues[i]
		if p := is.ParentRef; p != "" && parentOf[p] != "" {
			is.ParentRef = ""
			w.Add(is.Line, "parent_nested", "Induk issue juga punya induk; issue diimpor tanpa induk (satu tingkat).")
		}
	}
}

// CountIgnored fills Ignored: for each distinct (case-insensitive, full)
// header not in used (lower-cased names), the rows with a value, shown as
// the header cleaned and cut to MaxNameRunes (two long names equal after
// the cut add their counts).
func (f *File) CountIgnored(t *csvx.Table, used map[string]bool) {
	if f.Ignored == nil {
		f.Ignored = map[string]int{}
	}
	counted := map[string]bool{}
	for _, h := range t.Header {
		k := strings.ToLower(h)
		if h == "" || used[k] || counted[k] {
			continue
		}
		counted[k] = true
		if n := t.Count(h); n > 0 {
			f.Ignored[csvx.CleanName(h, MaxNameRunes)] += n
		}
	}
}

// SetPeople sets People from the collected map, by count (descending) then
// key.
func (f *File) SetPeople(people map[string]*Person) {
	f.People = f.People[:0]
	for _, p := range people {
		f.People = append(f.People, *p)
	}
	sort.Slice(f.People, func(i, j int) bool {
		if f.People[i].Count != f.People[j].Count {
			return f.People[i].Count > f.People[j].Count
		}
		return f.People[i].Key < f.People[j].Key
	})
}
