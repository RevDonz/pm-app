// Package jira parses a Jira "Export Excel CSV (all fields)" file into the
// source-neutral csvimport.File (spec §5.10.2). It reads only: nothing is
// written, and warnings never echo cell content (column names only).
package jira

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"pmapp/internal/importer/csvimport"
	"pmapp/internal/importer/csvx"
	"pmapp/internal/items"
	"pmapp/internal/wib"
)

// ErrNotJira: the header lacks Summary or Issue key (422 not_jira_csv).
var ErrNotJira = errors.New("jira: not a Jira CSV export")

// MsgNotJira is the message of 422 not_jira_csv.
const MsgNotJira = "Berkas bukan ekspor CSV Jira (kolom Summary dan Issue key tidak ditemukan)."

// Columns read (matched trimmed, case-insensitive).
const (
	colSummary     = "Summary"
	colKey         = "Issue key"
	colID          = "Issue id"
	colType        = "Issue Type"
	colStatus      = "Status"
	colStatusCat   = "Status Category"
	colResolution  = "Resolution"
	colPriority    = "Priority"
	colAssignee    = "Assignee"
	colAssigneeID  = "Assignee Id"
	colReporter    = "Reporter"
	colReporterID  = "Reporter Id"
	colCreator     = "Creator"
	colCreatorID   = "Creator Id"
	colCreated     = "Created"
	colResolved    = "Resolved"
	colDue         = "Due Date"
	colStart       = "Custom field (Start date)"
	colPoints      = "Custom field (Story Points)"
	colPointsNew   = "Custom field (Story point estimate)"
	colLabels      = "Labels"
	colComponents  = "Component/s"
	colDescription = "Description"
	colEnvironment = "Environment"
	colComment     = "Comment"
	colParent      = "Parent"
	colParentID    = "Parent id"
	colParentSum   = "Parent summary"
	colSprint      = "Sprint"
)

// linkColumns are the issue-link columns: outward lists the issues this one
// points to, inward the issues pointing to it.
var linkColumns = []struct {
	col, kind string
	inward    bool
}{
	{"Outward issue link (Blocks)", csvimport.LinkBlocks, false},
	{"Inward issue link (Blocks)", csvimport.LinkBlocks, true},
	{"Outward issue link (Relates)", csvimport.LinkRelatesTo, false},
	{"Inward issue link (Relates)", csvimport.LinkRelatesTo, true},
	{"Outward issue link (Duplicate)", csvimport.LinkDuplicateOf, false},
	{"Inward issue link (Duplicate)", csvimport.LinkDuplicateOf, true},
}

// used are the columns the import reads; any other non-empty column is
// counted in File.Ignored.
var used = func() map[string]bool {
	m := map[string]bool{}
	for _, c := range []string{colSummary, colKey, colID, colType, colStatus, colStatusCat, colResolution, colPriority,
		colAssignee, colAssigneeID, colReporter, colReporterID, colCreator, colCreatorID, colCreated, colResolved,
		colDue, colStart, colPoints, colPointsNew, colLabels, colComponents, colDescription, colEnvironment,
		colComment, colParent, colParentID, colParentSum, colSprint} {
		m[strings.ToLower(c)] = true
	}
	for _, l := range linkColumns {
		m[strings.ToLower(l.col)] = true
	}
	return m
}()

// Field limits of pm-app (items, labels, modules).
const (
	maxTitleRunes  = 300
	maxLabelRunes  = 50
	maxModuleRunes = 80
	untitled       = "(tanpa judul)"
	noStatus       = "(tanpa status)" // (plan)
)

// Resolutions that close an issue without doing it (→ cancelled).
var cancelResolutions = map[string]bool{"won't do": true, "won't fix": true, "duplicate": true, "cannot reproduce": true}

// row is one usable data row.
type row struct {
	r    csvx.Row
	ref  string
	epic bool
}

// Parse maps the table to a File. Rows without a usable key are skipped
// with a warning; the Epic rows become modules of their children. Errors:
// ErrNotJira, csvimport.ErrTooManyComments, ErrTooManyStatuses,
// ErrTooManyPeople, ErrTooManyLabels.
func Parse(t *csvx.Table) (csvimport.File, error) {
	if !t.HasColumn(colSummary) || !t.HasColumn(colKey) {
		return csvimport.File{}, ErrNotJira
	}
	f := csvimport.File{Source: csvimport.SourceJira, Warnings: t.Warnings, Ignored: map[string]int{}}
	if f.Warnings == nil {
		f.Warnings = &csvx.Warnings{}
	}
	w := f.Warnings
	now := time.Now()

	// Pass 1: keys, epics, Issue id -> key, account id -> name.
	var rows []row
	seen := map[string]bool{}
	idToKey := map[string]string{}
	epics := map[string]string{} // key -> module name
	names := map[string]string{}
	for _, r := range t.Rows {
		ref, err := items.NormalizeImportRef(csvimport.SourceJira, r.Get(colKey))
		if err != nil {
			w.Add(r.Line, "invalid_key", "Kolom Issue key kosong atau tidak valid; baris dilewati.")
			continue
		}
		if seen[ref] {
			w.Add(r.Line, "duplicate_key", "Issue key muncul dua kali; baris berikutnya dilewati.")
			continue
		}
		seen[ref] = true
		x := row{r: r, ref: ref, epic: strings.EqualFold(r.Get(colType), "Epic")}
		if id := r.Get(colID); id != "" {
			idToKey[id] = ref
		}
		if x.epic {
			name := cut(r.Get(colSummary), maxModuleRunes)
			if name == "" {
				name = ref
			}
			epics[ref] = name
		}
		for _, p := range [][2]string{{colAssigneeID, colAssignee}, {colReporterID, colReporter}, {colCreatorID, colCreator}} {
			if id, n := r.Get(p[0]), r.Get(p[1]); id != "" && n != "" && names[id] == "" {
				names[id] = n
			}
		}
		rows = append(rows, x)
	}
	resolve := func(v string) string {
		if v == "" {
			return ""
		}
		if k, err := items.NormalizeImportRef(csvimport.SourceJira, v); err == nil && seen[k] {
			return k
		}
		return idToKey[v]
	}

	// Pass 2: issues.
	people := map[string]*csvimport.Person{}
	person := func(key, name string) {
		p := people[key]
		if p == nil {
			if name == "" {
				name = key
			}
			p = &csvimport.Person{Key: key, Name: name}
			people[key] = p
		}
		p.Count++
	}
	statuses := map[string]bool{}
	labels := map[string]bool{}
	totalComments := 0
	sprint := false
	for _, x := range rows {
		r := x.r
		if r.Has(colSprint) {
			sprint = true
		}
		if x.epic {
			continue
		}
		is := csvimport.Issue{Ref: x.ref, Line: r.Line, Title: title(r.Get(colSummary)), Type: issueType(r.Get(colType)),
			Priority: priority(r.Get(colPriority))}
		is.Status = r.Get(colStatus)
		if is.Status == "" {
			is.Status = noStatus
		}
		statuses[strings.ToLower(is.Status)] = true
		is.SuggestCategory = suggest(is.Status, r.Get(colStatusCat), r.Get(colResolution))

		is.AssigneeKey = r.Get(colAssigneeID)
		if is.AssigneeKey == "" {
			is.AssigneeKey = r.Get(colAssignee)
		}
		if is.AssigneeKey != "" {
			n := r.Get(colAssignee)
			if n == "" {
				n = names[is.AssigneeKey]
			}
			person(is.AssigneeKey, n)
		}

		is.Labels = uniqueFold(r.All(colLabels), maxLabelRunes)
		for _, l := range is.Labels {
			labels[strings.ToLower(l)] = true
		}
		modules := r.All(colComponents)

		// Parent: an Epic is a module, an issue of the file a parent.
		if pv := firstOf(r, colParent, colParentID); pv != "" {
			switch p := resolve(pv); {
			case p == x.ref:
			case epics[p] != "":
				modules = append(modules, epics[p])
			case p != "":
				is.ParentRef = p
			default:
				w.Add(r.Line, "parent_missing", "Induk issue tidak ada di berkas; issue diimpor tanpa induk.")
			}
		}
		is.Modules = uniqueFold(modules, maxModuleRunes)

		is.CreatedAt = instant(w, r, colCreated)
		is.ResolvedAt = instant(w, r, colResolved)
		is.DueDate = calendarDate(w, r, colDue)
		is.StartDate = calendarDate(w, r, colStart)
		if is.StartDate != nil && is.DueDate != nil && is.StartDate.After(*is.DueDate) {
			is.StartDate = nil
			w.Add(r.Line, "start_after_due", "Tanggal mulai setelah tenggat; tanggal mulai dikosongkan.")
		}
		is.Estimate = estimate(w, r)

		for _, c := range r.All(colComment) {
			cm := comment(w, r.Line, c, is.CreatedAt, now)
			if cm.Text == "" {
				continue
			}
			if cm.AuthorKey != "" {
				cm.AuthorName = names[cm.AuthorKey]
				person(cm.AuthorKey, cm.AuthorName)
			}
			is.Comments = append(is.Comments, cm)
		}
		is.Comments = capComments(is.Comments, w, r.Line)
		if totalComments += len(is.Comments); totalComments > csvx.MaxComments {
			return csvimport.File{}, csvimport.ErrTooManyComments
		}

		is.Description = description(x.ref, r, is.CreatedAt)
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
	if sprint {
		w.Add(0, "sprint_ignored", "Kolom Sprint tidak diimpor (tanggal sprint tidak ada di CSV).")
	}

	parents(&f)
	links(&f, rows, seen, epics)
	for _, p := range people {
		f.People = append(f.People, *p)
	}
	sort.Slice(f.People, func(i, j int) bool {
		if f.People[i].Count != f.People[j].Count {
			return f.People[i].Count > f.People[j].Count
		}
		return f.People[i].Key < f.People[j].Key
	})
	for _, h := range t.Header {
		if h == "" || used[strings.ToLower(h)] {
			continue
		}
		name := csvx.SafeName(h)
		if _, done := f.Ignored[name]; done {
			continue
		}
		n := 0
		for _, x := range rows {
			if x.r.Has(h) {
				n++
			}
		}
		if n > 0 {
			f.Ignored[name] = n
		}
	}
	f.NormalizeDates()
	return f, nil
}

// parents applies the one-level rule: an issue whose parent has a parent of
// its own is detached (pm-app sub-tasks have no sub-tasks).
func parents(f *csvimport.File) {
	parentOf := map[string]string{}
	for _, is := range f.Issues {
		parentOf[is.Ref] = is.ParentRef
	}
	for i := range f.Issues {
		is := &f.Issues[i]
		if p := is.ParentRef; p != "" && parentOf[p] != "" {
			is.ParentRef = ""
			f.Warnings.Add(is.Line, "parent_nested", "Induk issue juga punya induk; issue diimpor tanpa induk (satu tingkat).")
		}
	}
}

// links reads the issue-link columns into Issue.Links, from the issue that
// blocks / duplicates / relates. A link is kept only when both ends are
// issues of the file (not Epics); a self link is dropped; the same link
// written on both ends (outward on one, inward on the other) is kept once;
// the reverse of a kept blocks or duplicate_of link (a two-way cycle) is
// dropped with a warning.
func links(f *csvimport.File, rows []row, seen map[string]bool, epics map[string]string) {
	index := map[string]int{}
	for i, is := range f.Issues {
		index[is.Ref] = i
	}
	type edge struct{ from, to, kind string }
	have := map[edge]bool{}
	for _, x := range rows {
		if x.epic {
			continue
		}
		for _, lc := range linkColumns {
			for _, v := range x.r.All(lc.col) {
				other, err := items.NormalizeImportRef(csvimport.SourceJira, v)
				if err != nil || !seen[other] || epics[other] != "" {
					f.Warnings.Add(x.r.Line, "link_outside_file", "Tautan ke issue di luar berkas dilewati.")
					continue
				}
				if other == x.ref {
					continue
				}
				e := edge{x.ref, other, lc.kind}
				if lc.inward {
					e = edge{other, x.ref, lc.kind}
				}
				if lc.kind == csvimport.LinkRelatesTo && e.from > e.to {
					e.from, e.to = e.to, e.from
				}
				if have[e] {
					continue
				}
				if have[edge{e.to, e.from, e.kind}] {
					f.Warnings.Add(x.r.Line, "link_cycle", "Tautan dua arah dilewati.")
					continue
				}
				have[e] = true
				is := &f.Issues[index[e.from]]
				is.Links = append(is.Links, csvimport.Link{Kind: e.kind, ToRef: e.to})
			}
		}
	}
}

// capComments keeps the first MaxCommentsPerIssue comments, with a warning.
func capComments(c []csvimport.Comment, w *csvx.Warnings, line int) []csvimport.Comment {
	if len(c) <= csvx.MaxCommentsPerIssue {
		return c
	}
	w.Add(line, "too_many_comments", fmt.Sprintf("Lebih dari %d komentar; sisanya tidak diimpor.", csvx.MaxCommentsPerIssue))
	return c[:csvx.MaxCommentsPerIssue]
}

// comment reads "date;accountId;text". Any other shape is imported as text
// alone (no author), dated at the issue's creation or the parse time.
func comment(w *csvx.Warnings, line int, cell string, created *time.Time, now time.Time) csvimport.Comment {
	fallback := now
	if created != nil {
		fallback = *created
	}
	if parts := strings.SplitN(cell, ";", 3); len(parts) == 3 {
		if at, ok := parseTime(strings.TrimSpace(parts[0])); ok {
			return csvimport.Comment{At: at, AuthorKey: strings.TrimSpace(parts[1]), Text: strings.TrimSpace(parts[2])}
		}
	}
	w.Add(line, "comment_format", "Format komentar tidak dikenal; diimpor tanpa penulis dan tanggal.")
	return csvimport.Comment{At: fallback, Text: strings.TrimSpace(cell)}
}

// description is the plain-text description: the Description cell, the
// Environment as its own paragraph, and the closing paragraph
// "— Diimpor dari Jira {KEY} · dilaporkan oleh {nama} · dibuat {tanggal}"
// (parts without a value left out).
func description(ref string, r csvx.Row, created *time.Time) string {
	var paras []string
	if d := r.Get(colDescription); d != "" {
		paras = append(paras, d)
	}
	if env := r.Get(colEnvironment); env != "" {
		paras = append(paras, "Environment: "+env)
	}
	closing := []string{"— Diimpor dari Jira " + ref}
	reporter := r.Get(colReporter)
	if reporter == "" {
		reporter = r.Get(colCreator)
	}
	if reporter != "" {
		closing = append(closing, "dilaporkan oleh "+reporter)
	}
	if created != nil {
		closing = append(closing, "dibuat "+IndonesianDate(*created))
	}
	return strings.Join(append(paras, strings.Join(closing, " · ")), "\n\n")
}

// idMonths are the Indonesian month abbreviations.
var idMonths = [12]string{"Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"}

// IndonesianDate writes t's WIB date as "3 Des 2026".
func IndonesianDate(t time.Time) string {
	t = t.In(wib.Loc)
	return fmt.Sprintf("%d %s %d", t.Day(), idMonths[t.Month()-1], t.Year())
}

// layouts are tried in this order (spec §5.10.2); a value without a zone is
// WIB.
var layouts = []string{"02/Jan/06 3:04 PM", "2/Jan/06 3:04 PM", "02/Jan/06", "2006-01-02 15:04",
	"2006-01-02T15:04:05.000-0700", "2006-01-02"}

// idMonth matches an Indonesian month abbreviation that differs from the
// English one, between slashes.
var idMonth = regexp.MustCompile(`(?i)/(mei|agu|okt|des)/`)

var toEnglish = map[string]string{"mei": "May", "agu": "Aug", "okt": "Oct", "des": "Dec"}

func parseTime(s string) (time.Time, bool) {
	if s == "" {
		return time.Time{}, false
	}
	s = idMonth.ReplaceAllStringFunc(s, func(m string) string { return "/" + toEnglish[strings.ToLower(m[1:len(m)-1])] + "/" })
	for _, l := range layouts {
		if t, err := time.ParseInLocation(l, s, wib.Loc); err == nil {
			return t, true
		}
	}
	return time.Time{}, false
}

// instant reads a date-time column; unparsable → nil + warning.
func instant(w *csvx.Warnings, r csvx.Row, col string) *time.Time {
	v := r.Get(col)
	if v == "" {
		return nil
	}
	t, ok := parseTime(v)
	if !ok {
		w.Add(r.Line, "invalid_date", fmt.Sprintf("Tanggal di kolom %s tidak bisa dibaca; dikosongkan.", col))
		return nil
	}
	return &t
}

// calendarDate reads a date column as its WIB calendar date (midnight UTC,
// the form of a date column).
func calendarDate(w *csvx.Warnings, r csvx.Row, col string) *time.Time {
	t := instant(w, r, col)
	if t == nil {
		return nil
	}
	y, m, d := t.In(wib.Loc).Date()
	day := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	return &day
}

// estimate reads Story Points (or the newer Story point estimate), rounded;
// outside 0–100 or not a number → nil + warning.
func estimate(w *csvx.Warnings, r csvx.Row) *int16 {
	v := firstOf(r, colPoints, colPointsNew)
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
	w.Add(r.Line, "invalid_estimate", "Story Points bukan angka 0–100; estimasi dikosongkan.")
	return nil
}

func firstOf(r csvx.Row, cols ...string) string {
	for _, c := range cols {
		if v := r.Get(c); v != "" {
			return v
		}
	}
	return ""
}

func issueType(v string) string {
	switch strings.ToLower(v) {
	case "bug":
		return "bug"
	case "story", "new feature", "feature", "improvement":
		return "feature"
	}
	return "task"
}

func priority(v string) string {
	switch strings.ToLower(v) {
	case "highest", "blocker":
		return "urgent"
	case "high", "critical":
		return "high"
	case "medium":
		return "medium"
	case "low", "lowest", "trivial", "minor":
		return "low"
	}
	return "none"
}

// suggest is the suggested category of a status: from Status Category (To
// Do → unstarted, In Progress → started, Done → done), else a heuristic on
// the status name; a done suggestion with a "not done" resolution (Won't
// Do, Won't Fix, Duplicate, Cannot Reproduce) becomes cancelled.
func suggest(status, category, resolution string) string {
	var c string
	switch strings.ToLower(category) {
	case "to do":
		c = "unstarted"
	case "in progress":
		c = "started"
	case "done":
		c = "done"
	default:
		c = byName(status)
	}
	if c == "done" && cancelResolutions[strings.ToLower(resolution)] {
		c = "cancelled"
	}
	return c
}

// byName guesses a category from a status name (English and Indonesian);
// "" when nothing matches.
func byName(name string) string {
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
	case has("cancel", "batal", "won't", "reject", "tolak"):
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

func title(v string) string {
	if t := cut(v, maxTitleRunes); t != "" {
		return t
	}
	return untitled
}

// uniqueFold cuts each value to n runes and keeps the first of each
// case-insensitive name.
func uniqueFold(vs []string, n int) []string {
	var out []string
	seen := map[string]bool{}
	for _, v := range vs {
		v = cut(v, n)
		k := strings.ToLower(v)
		if v == "" || seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, v)
	}
	return out
}

func cut(s string, n int) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return strings.TrimSpace(string([]rune(s)[:n]))
}
