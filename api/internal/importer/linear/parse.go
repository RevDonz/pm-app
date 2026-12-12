// Package linear parses a Linear CSV export (Settings › Import/Export ›
// Export CSV) into the source-neutral csvimport.File (spec §5.10.3). It
// reads only: nothing is written, and warnings never echo cell content
// (column names only).
package linear

import (
	"bytes"
	"errors"
	"fmt"
	"net/mail"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"

	"pmapp/internal/importer/csvimport"
	"pmapp/internal/importer/csvx"
	"pmapp/internal/items"
	"pmapp/internal/wib"
)

// ErrNotLinear: the header lacks ID or Title (422 not_linear_csv).
var ErrNotLinear = errors.New("linear: not a Linear CSV export")

// MsgNotLinear is the message of 422 not_linear_csv.
const MsgNotLinear = "Berkas bukan ekspor CSV Linear (kolom ID dan Title tidak ditemukan)."

// NoteNoComments is the preview note of every Linear file.
const NoteNoComments = "Komentar tidak tersedia di ekspor CSV Linear."

// Columns read (matched trimmed, case-insensitive).
const (
	colID          = "ID"
	colTeam        = "Team"
	colTitle       = "Title"
	colDescription = "Description"
	colStatus      = "Status"
	colEstimate    = "Estimate"
	colPriority    = "Priority"
	colProject     = "Project"
	colCreator     = "Creator"
	colAssignee    = "Assignee"
	colLabels      = "Labels"
	colCycleNumber = "Cycle Number"
	colCycleName   = "Cycle Name"
	colCycleStart  = "Cycle Start"
	colCycleEnd    = "Cycle End"
	colCreated     = "Created"
	colCompleted   = "Completed"
	colCanceled    = "Canceled"
	colArchived    = "Archived"
	colDue         = "Due Date"
	colParent      = "Parent issue"
)

var used = func() map[string]bool {
	m := map[string]bool{}
	for _, c := range []string{colID, colTeam, colTitle, colDescription, colStatus, colEstimate, colPriority, colProject,
		colCreator, colAssignee, colLabels, colCycleNumber, colCycleName, colCycleStart, colCycleEnd, colCreated,
		colCompleted, colCanceled, colArchived, colDue, colParent} {
		m[strings.ToLower(c)] = true
	}
	return m
}()

// maxCycleDays is the longest importable cycle (spec §5.10.3: 1–60 days).
const maxCycleDays = 60

// statusCategories are the suggestions for Linear's own status names
// (§5.10.3); Triage, when not turned into an Intake request, is suggested as
// backlog. Other names fall back to csvimport.CategoryByName.
var statusCategories = map[string]string{
	"backlog": "backlog", "todo": "unstarted", "in progress": "started", "in review": "review", "done": "done",
	"canceled": "cancelled", "cancelled": "cancelled", "duplicate": "cancelled", "triage": "backlog",
}

var priorities = map[string]string{
	"urgent": "urgent", "1": "urgent", "high": "high", "2": "high", "medium": "medium", "3": "medium",
	"low": "low", "4": "low", "no priority": "none", "0": "none",
}

type row struct {
	r   csvx.Row
	ref string
}

// cycleAcc is a cycle as read from its first row.
type cycleAcc struct {
	c     csvimport.Cycle
	line  int
	valid bool
}

// Parse maps the table to a File. Rows without a usable ID are skipped with
// a warning. Errors: ErrNotLinear, csvimport.ErrTooManyStatuses,
// ErrTooManyPeople, ErrTooManyLabels.
func Parse(t *csvx.Table) (csvimport.File, error) {
	if !t.HasColumn(colID) || !t.HasColumn(colTitle) {
		return csvimport.File{}, ErrNotLinear
	}
	f := csvimport.File{Source: csvimport.SourceLinear, Warnings: t.Warnings, Ignored: map[string]int{},
		Notes: []string{NoteNoComments}}
	if f.Warnings == nil {
		f.Warnings = &csvx.Warnings{}
	}
	w := f.Warnings

	var rows []row
	seen := map[string]bool{}
	teams := map[string]bool{}
	for _, r := range t.Rows {
		ref, err := items.NormalizeImportRef(csvimport.SourceLinear, r.Get(colID))
		if err != nil {
			w.Add(r.Line, "invalid_key", "Kolom ID kosong atau tidak valid; baris dilewati.")
			continue
		}
		if seen[ref] {
			w.Add(r.Line, "duplicate_key", "ID muncul dua kali; baris berikutnya dilewati.")
			continue
		}
		seen[ref] = true
		if tm := strings.ToLower(name(r.Get(colTeam))); tm != "" {
			teams[tm] = true
		}
		rows = append(rows, row{r: r, ref: ref})
	}
	oneTeam := len(teams) <= 1

	people := map[string]*csvimport.Person{}
	statuses := map[string]bool{}
	labels := map[string]bool{}
	cycles := map[string]*cycleAcc{}
	var cycleOrder []string
	cycleWarned := false
	for _, x := range rows {
		r := x.r
		is := csvimport.Issue{Ref: x.ref, Line: r.Line, Title: csvimport.Title(r.Get(colTitle)), Type: "task"}
		is.Status = name(r.Get(colStatus))
		if is.Status == "" {
			is.Status = "(tanpa status)" // (plan)
		}
		statuses[strings.ToLower(is.Status)] = true
		is.Triage = strings.EqualFold(is.Status, "Triage")
		is.SuggestCategory = suggest(is.Status)
		is.Priority = priorities[strings.ToLower(r.Get(colPriority))]
		if is.Priority == "" {
			is.Priority = "none"
		}
		is.Estimate = estimate(w, r)

		if v := r.Get(colAssignee); v != "" {
			p := personOf(v)
			if p.Key != "" {
				is.AssigneeKey = p.Key
				if have := people[p.Key]; have != nil {
					have.Count++
				} else {
					p.Count = 1
					people[p.Key] = &p
				}
			}
		}
		is.Labels = splitLabels(w, r)
		for _, l := range is.Labels {
			labels[strings.ToLower(l)] = true
		}
		if m := csvx.CleanName(r.Get(colProject), csvimport.MaxModuleRunes); m != "" {
			is.Modules = []string{m}
		}
		if pv := r.Get(colParent); pv != "" {
			p, err := items.NormalizeImportRef(csvimport.SourceLinear, pv)
			switch {
			case err == nil && p == x.ref:
			case err == nil && seen[p]:
				is.ParentRef = p
			default:
				w.Add(r.Line, "parent_missing", "Induk issue tidak ada di berkas; issue diimpor tanpa induk.")
			}
		}

		is.CreatedAt = instant(w, r, colCreated)
		is.ResolvedAt = instant(w, r, colCompleted)
		if canceled := instant(w, r, colCanceled); is.ResolvedAt == nil {
			is.ResolvedAt = canceled
		}
		is.ArchivedAt = instant(w, r, colArchived)
		is.DueDate = calendarDate(w, r, colDue)

		// Cycles: only from a file of one team (§5.10.3).
		if key := name(firstOf(r, colCycleNumber, colCycleName)); key != "" {
			if !oneTeam {
				if !cycleWarned {
					cycleWarned = true
					w.Add(0, "cycles_many_teams", "Siklus tidak diimpor karena berkas berisi lebih dari satu tim.")
				}
			} else {
				acc := cycles[key]
				if acc == nil {
					acc = readCycle(r, key)
					cycles[key] = acc
					cycleOrder = append(cycleOrder, key)
				}
				acc.c.Count++
				is.CycleKey = key
			}
		}

		desc := r.Get(colDescription)
		closing := csvimport.Closing("Linear", x.ref, reporter(r.Get(colCreator)), is.CreatedAt)
		if desc != "" {
			is.Description = desc + "\n\n" + closing
		} else {
			is.Description = closing
		}
		f.Issues = append(f.Issues, is)
	}
	if len(statuses) > csvx.MaxStatuses {
		return csvimport.File{}, csvimport.ErrTooManyStatuses
	}
	if len(labels) > csvx.MaxLabels {
		return csvimport.File{}, csvimport.ErrTooManyLabels
	}
	if len(people) > csvx.MaxPeople {
		return csvimport.File{}, csvimport.ErrTooManyPeople
	}

	keep := checkCycles(w, cycles, cycleOrder)
	for _, k := range cycleOrder {
		if keep[k] {
			f.Cycles = append(f.Cycles, cycles[k].c)
		}
	}
	for i := range f.Issues {
		if k := f.Issues[i].CycleKey; k != "" && !keep[k] {
			f.Issues[i].CycleKey = ""
		}
	}

	f.Parents()
	f.SetPeople(people)
	f.CountIgnored(t, used)
	f.NormalizeDates()
	return f, nil
}

// readCycle reads a cycle from its first row. Both instants are taken in
// WIB and snapped to the nearest WIB midnight (right for teams within ±12 h
// of WIB, where a cycle boundary is local midnight); Start is the snapped
// start's date and End the day before the snapped (exclusive) end, so
// back-to-back cycles never share a day. Dates are midnight UTC, the form of
// a date column.
func readCycle(r csvx.Row, key string) *cycleAcc {
	acc := &cycleAcc{line: r.Line}
	acc.c.Key = key
	acc.c.Name = csvx.CleanName(r.Get(colCycleName), csvimport.MaxModuleRunes)
	if acc.c.Name == "" {
		acc.c.Name = "Siklus " + key // (plan)
	}
	start, ok1 := parseTime(r.Get(colCycleStart))
	end, ok2 := parseTime(r.Get(colCycleEnd))
	if !ok1 || !ok2 || !end.After(start) {
		return acc
	}
	acc.c.Start = dateOf(snapWIB(start))
	acc.c.End = dateOf(snapWIB(end).AddDate(0, 0, -1))
	days := int(acc.c.End.Sub(acc.c.Start).Hours()/24) + 1
	acc.valid = days >= 1 && days <= maxCycleDays
	return acc
}

// snapWIB is the WIB midnight nearest to t.
func snapWIB(t time.Time) time.Time {
	t = t.In(wib.Loc)
	y, m, d := t.Date()
	day := time.Date(y, m, d, 0, 0, 0, 0, wib.Loc)
	if t.Sub(day) >= 12*time.Hour {
		day = day.AddDate(0, 0, 1)
	}
	return day
}

// dateOf is t's calendar date (in t's zone) as midnight UTC.
func dateOf(t time.Time) time.Time {
	y, m, d := t.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
}

// checkCycles keeps the valid cycles (dates readable, 1–maxCycleDays days)
// that overlap no other valid cycle of the file; each dropped cycle gets a
// warning on its first row. Overlap with the project's own cycles is the
// runner's check.
func checkCycles(w *csvx.Warnings, cycles map[string]*cycleAcc, order []string) map[string]bool {
	keep := map[string]bool{}
	var valid []*cycleAcc
	for _, k := range order {
		acc := cycles[k]
		if !acc.valid {
			w.Add(acc.line, "cycle_invalid_dates",
				fmt.Sprintf("Siklus tidak diimpor: tanggalnya tidak terbaca atau lamanya di luar 1–%d hari.", maxCycleDays))
			continue
		}
		valid = append(valid, acc)
		keep[k] = true
	}
	// Sort by start and sweep with the running maximum end: a cycle that
	// starts on or before it overlaps the cycle holding it (both marked).
	// Every cycle overlapping another is marked: for a pair a ≤ b by start,
	// b is marked at its turn, and a is either marked at its own turn or
	// holds the maximum until a cycle that overlaps it marks it. O(n log n).
	sort.SliceStable(valid, func(i, j int) bool { return valid[i].c.Start.Before(valid[j].c.Start) })
	overlapping := map[string]bool{}
	holder := -1
	for i, c := range valid {
		if holder >= 0 && !c.c.Start.After(valid[holder].c.End) {
			overlapping[c.c.Key], overlapping[valid[holder].c.Key] = true, true
		}
		if holder < 0 || c.c.End.After(valid[holder].c.End) {
			holder = i
		}
	}
	for _, k := range order {
		if overlapping[k] {
			keep[k] = false
			w.Add(cycles[k].line, "cycle_overlap", "Siklus tidak diimpor: tanggalnya bertumpuk dengan siklus lain di berkas.")
		}
	}
	return keep
}

// splitLabels splits the Labels cell on ", " into at most
// csvimport.MaxLabelsPerIssue distinct (case-insensitive) cleaned labels,
// reading the cell in place (csvx.Row.Each) and allocating only for the
// labels it keeps; a further distinct label warns too_many_labels.
func splitLabels(w *csvx.Warnings, r csvx.Row) []string {
	var out []string
	sep := []byte(", ")
	r.Each(colLabels, func(cell []byte) bool {
		for len(cell) > 0 {
			var v []byte
			if i := bytes.Index(cell, sep); i >= 0 {
				v, cell = cell[:i], cell[i+len(sep):]
			} else {
				v, cell = cell, nil
			}
			v = bytes.TrimSpace(v)
			if len(v) == 0 || containsFold(out, v) {
				continue
			}
			n := csvx.CleanName(string(v), csvimport.MaxLabelRunes)
			if n == "" || containsFoldString(out, n) {
				continue
			}
			if len(out) == csvimport.MaxLabelsPerIssue {
				w.Add(r.Line, "too_many_labels",
					fmt.Sprintf("Lebih dari %d label; sisanya tidak diimpor.", csvimport.MaxLabelsPerIssue))
				return false
			}
			out = append(out, n)
		}
		return false // one Labels column
	})
	return out
}

func containsFold(out []string, v []byte) bool {
	for _, k := range out {
		if csvimport.EqualFoldASCII(k, v) {
			return true
		}
	}
	return false
}

func containsFoldString(out []string, n string) bool {
	for _, k := range out {
		if strings.EqualFold(k, n) {
			return true
		}
	}
	return false
}

// personOf reads an Assignee cell: an e-mail address ("budi@x.id" or
// "Budi <budi@x.id>") keys by the lower-cased address, with the display name
// or else the local part as Name; anything else keys by the cleaned name.
func personOf(v string) csvimport.Person {
	if strings.Contains(v, "@") {
		if a, err := mail.ParseAddress(v); err == nil {
			email := strings.ToLower(a.Address)
			n := name(a.Name)
			if n == "" {
				n = name(email[:strings.IndexByte(email, '@')])
			}
			if key := name(email); key == email {
				return csvimport.Person{Key: key, Name: n, Email: email}
			}
		}
	}
	n := name(v)
	return csvimport.Person{Key: n, Name: n}
}

// reporter is the Creator as named in the closing paragraph, which every
// project viewer reads: never an address. A display name ("Budi <b@x.id>")
// is used when there is one; otherwise every token holding "@" is cut to
// its local part ("Budi budi@x.id;" → "Budi budi").
func reporter(v string) string {
	if v == "" {
		return ""
	}
	if a, err := mail.ParseAddress(v); err == nil && strings.TrimSpace(a.Name) != "" {
		v = a.Name
	}
	tokens := strings.FieldsFunc(v, func(r rune) bool {
		return unicode.IsSpace(r) || strings.ContainsRune(";,<>()\"'", r)
	})
	for i, tk := range tokens {
		if at := strings.IndexByte(tk, '@'); at >= 0 {
			tokens[i] = tk[:at]
		}
	}
	return name(strings.Join(tokens, " "))
}

func suggest(status string) string {
	if c, ok := statusCategories[strings.ToLower(status)]; ok {
		return c
	}
	return csvimport.CategoryByName(status)
}

// layouts are tried in order; a value without a zone is WIB.
var layouts = []string{time.RFC3339Nano, "2006-01-02T15:04:05.000Z07:00", "2006-01-02T15:04:05",
	"2006-01-02 15:04:05", "2006-01-02 15:04", "2006-01-02", "Mon Jan 02 2006 15:04:05 GMT-0700"}

// jsZoneName is the "(Western Indonesia Time)" tail of a JavaScript date.
var jsZoneName = regexp.MustCompile(`\s*\([^)]*\)\s*$`)

func parseTime(s string) (time.Time, bool) {
	if s == "" {
		return time.Time{}, false
	}
	s = jsZoneName.ReplaceAllString(s, "")
	for _, l := range layouts {
		if t, err := time.ParseInLocation(l, s, wib.Loc); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// name cleans a status, team, cycle key or person (csvx.CleanName,
// csvimport.MaxNameRunes).
func name(s string) string { return csvx.CleanName(s, csvimport.MaxNameRunes) }

func instant(w *csvx.Warnings, r csvx.Row, col string) *time.Time {
	return csvimport.Instant(w, r, col, parseTime)
}

func calendarDate(w *csvx.Warnings, r csvx.Row, col string) *time.Time {
	return csvimport.CalendarDate(w, r, col, parseTime)
}

func estimate(w *csvx.Warnings, r csvx.Row) *int16 {
	return csvimport.Estimate(w, r, "Estimate", colEstimate)
}

var firstOf = csvimport.FirstOf
