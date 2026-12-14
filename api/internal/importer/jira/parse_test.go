package jira

import (
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/importer/csvimport"
	"pmapp/internal/importer/csvx"
	"pmapp/internal/relations"
	"pmapp/internal/wib"
)

func table(t *testing.T, csv string) *csvx.Table {
	t.Helper()
	tb, err := csvx.Read(strings.NewReader(csv))
	require.NoError(t, err)
	return tb
}

func parse(t *testing.T, csv string) csvimport.File {
	t.Helper()
	f, err := Parse(table(t, csv))
	require.NoError(t, err)
	return f
}

func fixture(t *testing.T) csvimport.File {
	t.Helper()
	b, err := os.ReadFile("testdata/jira-all-fields.csv")
	require.NoError(t, err)
	return parse(t, string(b))
}

func byRef(f csvimport.File) map[string]csvimport.Issue {
	out := map[string]csvimport.Issue{}
	for _, is := range f.Issues {
		out[is.Ref] = is
	}
	return out
}

func date(y int, m time.Month, d int) *time.Time {
	t := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	return &t
}

func codes(f csvimport.File) []string {
	var out []string
	for _, w := range f.Warnings.List() {
		out = append(out, w.Code)
	}
	return out
}

func TestJiraFixtureMapsEveryRow(t *testing.T) {
	f := fixture(t)
	assert.Equal(t, csvimport.SourceJira, f.Source)
	is := byRef(f)
	require.Len(t, f.Issues, 12, "13 rows, the Epic is a module")
	pts := func(n int16) *int16 { return &n }
	type want struct {
		Type, Title, Status, Suggest, Priority string
		Labels, Modules                        []string
		Parent                                 string
		Start, Due                             *time.Time
		Estimate                               *int16
		Comments                               int
		Links                                  []csvimport.Link
	}
	cases := map[string]want{
		"ABC-2": {Type: "feature", Title: "Checkout baru", Status: "In Progress", Suggest: "started", Priority: "high",
			Labels: []string{"frontend", "ux"}, Modules: []string{"Web", "API", "Pembayaran"},
			Start: date(2026, 1, 5), Due: date(2026, 1, 20), Estimate: pts(4), Comments: 3,
			Links: []csvimport.Link{{Kind: "blocks", ToRef: "ABC-4"}}},
		"ABC-3":  {Type: "task", Title: "Integrasi bank", Status: "To Do", Suggest: "unstarted", Priority: "medium", Modules: []string{"Pembayaran"}},
		"ABC-4":  {Type: "bug", Title: "Tombol bayar mati", Status: "Done", Suggest: "cancelled", Priority: "urgent"},
		"ABC-5":  {Type: "task", Title: "Validasi form", Status: "To Do", Suggest: "unstarted", Priority: "low", Parent: "ABC-2"},
		"ABC-6":  {Type: "bug", Title: "Perbaiki tampilan", Status: "Done", Suggest: "done", Priority: "medium"},
		"ABC-7":  {Type: "feature", Title: "Percepat halaman", Status: "To Do", Suggest: "unstarted", Priority: "low", Due: date(2026, 2, 1)},
		"ABC-8":  {Type: "feature", Title: "Ekspor laporan", Status: "To Do", Suggest: "unstarted", Priority: "high", Links: []csvimport.Link{{Kind: "relates_to", ToRef: "ABC-9"}}},
		"ABC-9":  {Type: "task", Title: "Bersihkan log", Status: "To Do", Suggest: "unstarted", Priority: "low", Labels: []string{"backend"}},
		"ABC-10": {Type: "feature", Title: "Login SSO", Status: "Selected for Development", Suggest: "unstarted", Priority: "urgent"},
		"ABC-11": {Type: "task", Title: "Review kode", Status: "Code Review", Suggest: "started", Priority: "low"},
		"ABC-12": {Type: "task", Title: "Cek browser", Status: "To Do", Suggest: "unstarted", Priority: "none"},
		"ABC-13": {Type: "feature", Title: "Tulis dokumentasi", Status: "Backlog", Suggest: "unstarted", Priority: "medium"},
	}
	for ref, w := range cases {
		got, ok := is[ref]
		require.True(t, ok, ref)
		assert.Equal(t, w.Type, got.Type, ref)
		assert.Equal(t, w.Title, got.Title, ref)
		assert.Equal(t, w.Status, got.Status, ref)
		assert.Equal(t, w.Suggest, got.SuggestCategory, ref)
		assert.Equal(t, w.Priority, got.Priority, ref)
		assert.Equal(t, w.Labels, got.Labels, ref)
		assert.Equal(t, w.Modules, got.Modules, ref)
		assert.Equal(t, w.Parent, got.ParentRef, ref)
		assert.Equal(t, w.Start, got.StartDate, ref)
		assert.Equal(t, w.Due, got.DueDate, ref)
		assert.Equal(t, w.Estimate, got.Estimate, ref)
		assert.Len(t, got.Comments, w.Comments, ref)
		assert.Equal(t, w.Links, got.Links, ref)
		assert.Positive(t, got.Line, ref)
	}
	// Assignee key = account id; people carry the CSV names.
	assert.Equal(t, "fake-acc-rina", is["ABC-2"].AssigneeKey)
	people := map[string]csvimport.Person{}
	for _, p := range f.People {
		people[p.Key] = p
	}
	assert.Equal(t, "Rina Contoh", people["fake-acc-rina"].Name)
	assert.Equal(t, 2, people["fake-acc-rina"].Count, "one assignment, one comment")
	assert.Equal(t, "fake-acc-zed", people["fake-acc-zed"].Name, "an unknown account id names itself")
	// Created/Resolved are instants; ResolvedAt in WIB.
	require.NotNil(t, is["ABC-4"].ResolvedAt)
	assert.True(t, time.Date(2026, 12, 12, 9, 15, 0, 0, wib.Loc).Equal(*is["ABC-4"].ResolvedAt))
	assert.True(t, time.Date(2026, 1, 8, 16, 30, 0, 0, wib.Loc).Equal(*is["ABC-6"].ResolvedAt), "the zone in the value wins")
	assert.True(t, time.Date(2026, 1, 7, 10, 0, 0, 0, wib.Loc).Equal(*is["ABC-6"].CreatedAt))
	// Ignored: Watchers and Attachment (Updated is empty everywhere).
	assert.Equal(t, map[string]int{"Watchers": 1, "Attachment": 1}, f.Ignored)
	// Environment is appended to the description.
	assert.Contains(t, is["ABC-12"].Description, "Langkah 1\n\nEnvironment: Chrome 120\n\n— Diimpor dari Jira ABC-12")
}

func TestJiraEpicBecomesModule(t *testing.T) {
	f := fixture(t)
	is := byRef(f)
	_, epic := is["ABC-1"]
	assert.False(t, epic, "the Epic row is not an issue")
	assert.Contains(t, is["ABC-2"].Modules, "Pembayaran")
	assert.Contains(t, is["ABC-3"].Modules, "Pembayaran")
	assert.Empty(t, is["ABC-2"].ParentRef, "an Epic parent is a module, not a parent")
	assert.Empty(t, is["ABC-5"].Modules, "a sub-task does not inherit the epic")
}

func TestJiraDoneWontFixSuggestsCancelled(t *testing.T) {
	f := parse(t, "Summary,Issue key,Status,Status Category,Resolution\n"+
		"a,A-1,Done,Done,Won't Fix\nb,A-2,Done,Done,Duplicate\nc,A-3,Closed,Done,Fixed\nd,A-4,Selesai,,Won't Do\ne,A-5,In Review,,\n")
	is := byRef(f)
	assert.Equal(t, "cancelled", is["A-1"].SuggestCategory)
	assert.Equal(t, "cancelled", is["A-2"].SuggestCategory)
	assert.Equal(t, "done", is["A-3"].SuggestCategory)
	assert.Equal(t, "cancelled", is["A-4"].SuggestCategory, "no Status Category column value: name heuristic, then the resolution")
	assert.Equal(t, "review", is["A-5"].SuggestCategory)
	assert.True(t, is["A-1"].WontDo)
	assert.True(t, is["A-2"].WontDo)
	assert.False(t, is["A-3"].WontDo, "Fixed is done")
	assert.True(t, is["A-4"].WontDo)
	assert.False(t, is["A-5"].WontDo)
}

func TestJiraIndonesianMonths(t *testing.T) {
	f := parse(t, "Summary,Issue key,Created,Due Date\na,A-1,12/Des/26 9:15 AM,03/Mei/26\nb,A-2,1/agu/26 1:00 PM,31/Okt/26\n")
	is := byRef(f)
	assert.True(t, time.Date(2026, 12, 12, 9, 15, 0, 0, wib.Loc).Equal(*is["A-1"].CreatedAt))
	assert.Equal(t, date(2026, 5, 3), is["A-1"].DueDate)
	assert.True(t, time.Date(2026, 8, 1, 13, 0, 0, 0, wib.Loc).Equal(*is["A-2"].CreatedAt))
	assert.Equal(t, date(2026, 10, 31), is["A-2"].DueDate)
	assert.Empty(t, f.Warnings.List())
}

func TestJiraUnparsableDateWarns(t *testing.T) {
	f := parse(t, "Summary,Issue key,Due Date\na,A-1,kemarin\n")
	assert.Nil(t, f.Issues[0].DueDate)
	ws := f.Warnings.List()
	require.Len(t, ws, 1)
	assert.Equal(t, "invalid_date", ws[0].Code)
	assert.Equal(t, 2, ws[0].Row)
	assert.Contains(t, ws[0].Message, "Due Date")
	assert.NotContains(t, ws[0].Message, "kemarin", "cell content is never echoed")
}

func TestJiraStoryPoints(t *testing.T) {
	f := parse(t, "Summary,Issue key,Custom field (Story Points),Custom field (Story point estimate)\n"+
		"a,A-1,3.5,\nb,A-2,150,\nc,A-3,,2\nd,A-4,\"2,4\",\ne,A-5,banyak,\nf,A-6,-1,\n")
	is := byRef(f)
	assert.Equal(t, int16(4), *is["A-1"].Estimate)
	assert.Nil(t, is["A-2"].Estimate)
	assert.Equal(t, int16(2), *is["A-3"].Estimate, "the newer column name")
	assert.Equal(t, int16(2), *is["A-4"].Estimate, "decimal comma")
	assert.Nil(t, is["A-5"].Estimate)
	assert.Nil(t, is["A-6"].Estimate)
	assert.Equal(t, []string{"invalid_estimate", "invalid_estimate", "invalid_estimate"}, codes(f))
}

func TestJiraStartAfterDueDropsStart(t *testing.T) {
	f := fixture(t)
	is := byRef(f)
	assert.Nil(t, is["ABC-7"].StartDate)
	assert.Equal(t, date(2026, 2, 1), is["ABC-7"].DueDate)
	assert.Contains(t, codes(f), "start_after_due")
}

func TestJiraComments(t *testing.T) {
	f := parse(t, "Summary,Issue key,Assignee,Assignee Id,Comment,Comment\n"+
		"a,A-1,Rina,5b10ac8d,\"12/Dec/26 10:00 AM;5b10ac8d;Halo\nlagi\",tanpa format\n")
	c := f.Issues[0].Comments
	require.Len(t, c, 2)
	assert.Equal(t, "5b10ac8d", c[0].AuthorKey)
	assert.Equal(t, "Rina", c[0].AuthorName)
	assert.Equal(t, "Halo\nlagi", c[0].Text)
	assert.True(t, time.Date(2026, 12, 12, 10, 0, 0, 0, wib.Loc).Equal(c[0].At))
	assert.Equal(t, "", c[1].AuthorKey, "no date;id;text shape: text only")
	assert.Equal(t, "tanpa format", c[1].Text)
	assert.Equal(t, []string{"comment_format"}, codes(f))

	// The per-issue cap: a Jira CSV row cannot hold 1001 comments (500
	// columns), so the cap is exercised on the comment list directly.
	many := make([]csvimport.Comment, csvx.MaxCommentsPerIssue+1)
	var w csvx.Warnings
	kept := capComments(many, &w, 7)
	assert.Len(t, kept, csvx.MaxCommentsPerIssue)
	ws := w.List()
	require.Len(t, ws, 1)
	assert.Equal(t, "too_many_comments", ws[0].Code)
	assert.Equal(t, 7, ws[0].Row)
}

func TestJiraLinkOutsideFileWarns(t *testing.T) {
	f := fixture(t)
	is := byRef(f)
	assert.Equal(t, []csvimport.Link{{Kind: "blocks", ToRef: "ABC-4"}}, is["ABC-2"].Links, "outward and inward Blocks are one link")
	assert.Empty(t, is["ABC-4"].Links, "the link to ABC-99 is dropped")
	assert.Contains(t, codes(f), "link_outside_file")
	for _, w := range f.Warnings.List() {
		assert.NotContains(t, w.Message, "ABC-99")
	}

	// Inward links, duplicates and a two-way cycle.
	f = parse(t, "Summary,Issue key,Inward issue link (Blocks),Outward issue link (Blocks),Outward issue link (Duplicate),Inward issue link (Duplicate)\n"+
		"a,A-1,A-2,,A-3,\nb,A-2,,A-1,,\nc,A-3,,,,\nd,A-4,,A-4,,A-3\n")
	is = byRef(f)
	assert.Equal(t, []csvimport.Link{{Kind: "duplicate_of", ToRef: "A-3"}}, is["A-1"].Links)
	assert.Equal(t, []csvimport.Link{{Kind: "blocks", ToRef: "A-1"}}, is["A-2"].Links, "inward on A-1 and outward on A-2 are the same link")
	assert.Equal(t, []csvimport.Link{{Kind: "duplicate_of", ToRef: "A-4"}}, is["A-3"].Links, "inward Duplicate")
	assert.Empty(t, is["A-4"].Links, "a self link is dropped")

	f = parse(t, "Summary,Issue key,Outward issue link (Blocks)\na,A-1,A-2\nb,A-2,A-1\n")
	is = byRef(f)
	assert.Len(t, is["A-1"].Links, 1)
	assert.Empty(t, is["A-2"].Links, "the second direction of a two-way cycle is skipped")
	assert.Equal(t, []string{"link_cycle"}, codes(f))
}

func TestJiraSprintWarnedOnce(t *testing.T) {
	f := parse(t, "Summary,Issue key,Sprint,Sprint\na,A-1,S1,S2\nb,A-2,S2,\nc,A-3,,\n")
	assert.Equal(t, []string{"sprint_ignored"}, codes(f))
	assert.Zero(t, f.Warnings.List()[0].Row, "a file-level warning")
	f = parse(t, "Summary,Issue key,Sprint\na,A-1,\n")
	assert.Empty(t, codes(f), "an empty Sprint column is not worth a warning")
}

func TestJiraClosingParagraph(t *testing.T) {
	f := parse(t, "Summary,Issue key,Reporter,Created,Description\n"+
		"a,ABC-1,Rina,03/Dec/26 10:00 PM,Isi\nb,ABC-2,,,\nc,abc-3,,2026-12-03,\n")
	is := byRef(f)
	assert.Equal(t, "Isi\n\n— Diimpor dari Jira ABC-1 · dilaporkan oleh Rina · dibuat 3 Des 2026", is["ABC-1"].Description)
	assert.True(t, strings.HasSuffix(is["ABC-1"].Description, "— Diimpor dari Jira ABC-1 · dilaporkan oleh Rina · dibuat 3 Des 2026"))
	assert.Equal(t, "— Diimpor dari Jira ABC-2", is["ABC-2"].Description)
	assert.Equal(t, "— Diimpor dari Jira ABC-3 · dibuat 3 Des 2026", is["ABC-3"].Description, "keys are normalised")
}

func TestJiraNotJira(t *testing.T) {
	b, err := os.ReadFile("testdata/jira-not-jira.csv")
	require.NoError(t, err)
	_, err = Parse(table(t, string(b)))
	assert.ErrorIs(t, err, ErrNotJira)
	_, err = Parse(table(t, "Summary,Key\na,b\n"))
	assert.ErrorIs(t, err, ErrNotJira)

	// The other fixtures fail in the reader.
	b, err = os.ReadFile("testdata/jira-latin1.csv")
	require.NoError(t, err)
	_, err = csvx.Read(strings.NewReader(string(b)))
	assert.ErrorIs(t, err, csvx.ErrNotUTF8)
	b, err = os.ReadFile("testdata/jira-long-cell.csv")
	require.NoError(t, err)
	f := parse(t, string(b))
	assert.LessOrEqual(t, len(f.Issues[0].Description), csvx.MaxCellBytes+200)
	assert.Equal(t, "cell_truncated", f.Warnings.List()[0].Code)
}

func TestJiraRowsWithBadKeysSkipped(t *testing.T) {
	f := parse(t, "Summary,Issue key\na,A-1\nb,\nc,A 2\nd,a-1\ne,A-3\n")
	assert.Len(t, f.Issues, 2)
	assert.Equal(t, []string{"invalid_key", "invalid_key", "duplicate_key"}, codes(f))
	for _, w := range f.Warnings.List() {
		assert.NotContains(t, w.Message, "A 2")
	}
	assert.Equal(t, "(tanpa judul)", parse(t, "Summary,Issue key\n ,A-1\n").Issues[0].Title)
	long := strings.Repeat("é", 301)
	assert.Equal(t, 300, len([]rune(parse(t, "Summary,Issue key\n"+long+",A-1\n").Issues[0].Title)))
}

func TestJiraParentRules(t *testing.T) {
	f := parse(t, "Summary,Issue key,Issue id,Issue Type,Parent,Parent id\n"+
		"Epik,E-1,1,Epic,,\nInduk,A-1,2,Story,E-1,\nAnak,A-2,3,Sub-task,,2\nCucu,A-3,4,Sub-task,A-2,\nYatim,A-4,5,Task,999,\n")
	is := byRef(f)
	assert.Equal(t, []string{"Epik"}, is["A-1"].Modules, "a parent given by key")
	assert.Equal(t, "A-1", is["A-2"].ParentRef, "a parent given by issue id")
	assert.Empty(t, is["A-3"].ParentRef, "one level: a grandchild is detached")
	assert.Empty(t, is["A-4"].ParentRef)
	assert.ElementsMatch(t, []string{"parent_nested", "parent_missing"}, codes(f))
}

func TestJiraClosedWithoutCreatedKeepsResolution(t *testing.T) {
	f := parse(t, "Summary,Issue key,Resolved\na,A-1,2026-02-01\n")
	require.NotNil(t, f.Issues[0].CreatedAt, "NormalizeDates ran")
	assert.Equal(t, []string{"created_from_resolved"}, codes(f))
}

func TestJiraLimitsGenerated(t *testing.T) {
	var b strings.Builder
	b.WriteString("Summary,Issue key\n")
	for i := 1; i <= csvx.MaxIssues+1; i++ {
		fmt.Fprintf(&b, "t,A-%d\n", i)
	}
	_, err := csvx.Read(strings.NewReader(b.String()))
	assert.ErrorIs(t, err, csvx.ErrTooManyIssues)

	// 41 issues x 490 comments = 20090 > 20000 (a row holds < 500 columns).
	const perIssue = 490
	b.Reset()
	b.WriteString("Summary,Issue key" + strings.Repeat(",Comment", perIssue) + "\n")
	for i := 1; i <= 41; i++ {
		fmt.Fprintf(&b, "t,A-%d", i)
		for range perIssue {
			b.WriteString(",01/Jan/26 9:00 AM;x;k")
		}
		b.WriteString("\n")
	}
	_, err = Parse(table(t, b.String()))
	assert.True(t, errors.Is(err, csvimport.ErrTooManyComments), "%v", err)

	// Distinct statuses, labels and people are bounded too.
	b.Reset()
	b.WriteString("Summary,Issue key,Status\n")
	for i := 1; i <= csvx.MaxStatuses+1; i++ {
		fmt.Fprintf(&b, "t,A-%d,S%d\n", i, i)
	}
	_, err = Parse(table(t, b.String()))
	assert.ErrorIs(t, err, csvimport.ErrTooManyStatuses)
	b.Reset()
	b.WriteString("Summary,Issue key,Labels\n")
	for i := 1; i <= csvx.MaxLabels+1; i++ {
		fmt.Fprintf(&b, "t,A-%d,L%d\n", i, i)
	}
	_, err = Parse(table(t, b.String()))
	assert.ErrorIs(t, err, csvimport.ErrTooManyLabels)
	b.Reset()
	b.WriteString("Summary,Issue key,Assignee\n")
	for i := 1; i <= csvx.MaxPeople+1; i++ {
		fmt.Fprintf(&b, "t,A-%d,P%d\n", i, i)
	}
	_, err = Parse(table(t, b.String()))
	assert.ErrorIs(t, err, csvimport.ErrTooManyPeople)
}

// FuzzJiraParse: any table the reader accepts parses without panicking,
// and the File keeps the invariants the runner relies on.
func FuzzJiraParse(f *testing.F) {
	b, err := os.ReadFile("testdata/jira-all-fields.csv")
	require.NoError(f, err)
	f.Add(b)
	f.Add([]byte("Summary,Issue key,Parent,Outward issue link (Blocks),Comment\na,A-1,A-1,A-1,;;\nb,A-2,A-1,A-1,x;y\n"))
	f.Add([]byte("Summary,Issue key,Issue Type,Parent,Custom field (Epic Link),Due Date,Inward issue link (Duplicate),Outward issue link (Duplicate),Comment,Status,Assignee\n" +
		sentinel + ",A-1,Epic,,," + sentinel + ",,,," + sentinel + "," + sentinel + "\n" +
		"x,A-2,Story,A-1,A-1,3/Mei/26,A-3,A-3," + sentinel + ";" + sentinel + ";" + sentinel + ",,\n" +
		"y,A-3,Sub-task,A-2,A-9," + sentinel + ",A-2,A-2,,,\n"))
	f.Fuzz(func(t *testing.T, data []byte) {
		tb, err := csvx.Read(strings.NewReader(string(data)))
		if err != nil {
			return
		}
		file, err := Parse(tb)
		if err != nil {
			return
		}
		checkInvariants(t, tb, file)
	})
}

// sentinel is a cell value that must never reach a warning.
const sentinel = "QQSENTINELQQ"

func checkInvariants(t *testing.T, tb *csvx.Table, file csvimport.File) {
	t.Helper()
	index := map[string]csvimport.Issue{}
	for _, is := range file.Issues {
		index[is.Ref] = is
	}
	type edge struct{ from, to, kind string }
	edges := map[edge]bool{}
	ends := map[string]int{}
	comments := 0
	for _, is := range file.Issues {
		if is.Ref == "" || is.Title == "" {
			t.Fatalf("issue %+v", is)
		}
		if is.ParentRef != "" {
			p, ok := index[is.ParentRef]
			if !ok || is.ParentRef == is.Ref || p.ParentRef != "" {
				t.Fatalf("parent of %s: %q (in file %v, its parent %q)", is.Ref, is.ParentRef, ok, p.ParentRef)
			}
		}
		for _, l := range is.Links {
			if _, ok := index[l.ToRef]; !ok || l.ToRef == is.Ref {
				t.Fatalf("link %s -> %+v", is.Ref, l)
			}
			edges[edge{is.Ref, l.ToRef, l.Kind}] = true
			ends[is.Ref]++
			ends[l.ToRef]++
		}
		comments += len(is.Comments)
		if len(is.Labels) > maxLabelsPerIssue || len(is.Modules) > maxModulesPerIssue {
			t.Fatalf("%s: %d labels, %d modules", is.Ref, len(is.Labels), len(is.Modules))
		}
		if utf8.RuneCountInString(is.Status) > maxNameRunes || utf8.RuneCountInString(is.AssigneeKey) > maxNameRunes {
			t.Fatalf("%s: status %q, assignee %q", is.Ref, is.Status, is.AssigneeKey)
		}
	}
	for e := range edges {
		if e.kind != csvimport.LinkRelatesTo && edges[edge{e.to, e.from, e.kind}] {
			t.Fatalf("two-way %+v", e)
		}
	}
	for ref, n := range ends {
		if n > relations.MaxPerItem {
			t.Fatalf("%s takes part in %d links", ref, n)
		}
	}
	if comments > csvx.MaxComments {
		t.Fatalf("%d comments", comments)
	}
	inHeader := false
	for _, h := range tb.Header {
		inHeader = inHeader || strings.Contains(h, sentinel)
	}
	if !inHeader {
		for _, w := range file.Warnings.List() {
			if strings.Contains(w.Message, sentinel) {
				t.Fatalf("warning echoes a cell: %+v", w)
			}
		}
	}
}

func TestJiraInvariantsOnFixture(t *testing.T) {
	b, err := os.ReadFile("testdata/jira-all-fields.csv")
	require.NoError(t, err)
	tb := table(t, string(b))
	f, err := Parse(tb)
	require.NoError(t, err)
	checkInvariants(t, tb, f)
}

func TestJiraLinksCappedPerIssue(t *testing.T) {
	// A-1 links to 150 issues; each of those also links back (inward), and
	// B-1 links to A-1 once more: both ends count toward MaxPerItem.
	var b strings.Builder
	n := relations.MaxPerItem + 50
	b.WriteString("Summary,Issue key" + strings.Repeat(",Outward issue link (Relates)", n) + "\n")
	b.WriteString("a,A-1")
	for i := 1; i <= n; i++ {
		fmt.Fprintf(&b, ",T-%d", i)
	}
	b.WriteString("\n")
	for i := 1; i <= n; i++ {
		fmt.Fprintf(&b, "t,T-%d%s\n", i, strings.Repeat(",", n))
	}
	f := parse(t, b.String())
	is := byRef(f)
	assert.Len(t, is["A-1"].Links, relations.MaxPerItem)
	assert.Contains(t, codes(f), "too_many_links")
}

func TestJiraLabelsAndModulesCappedPerIssue(t *testing.T) {
	cols := strings.Repeat(",Labels", maxLabelsPerIssue+5) + strings.Repeat(",Component/s", maxModulesPerIssue+5)
	var row strings.Builder
	row.WriteString("a,A-1")
	for i := 0; i < maxLabelsPerIssue+5; i++ {
		fmt.Fprintf(&row, ",L%d", i)
	}
	for i := 0; i < maxModulesPerIssue+5; i++ {
		fmt.Fprintf(&row, ",M%d", i)
	}
	f := parse(t, "Summary,Issue key"+cols+"\n"+row.String()+"\n")
	assert.Len(t, f.Issues[0].Labels, maxLabelsPerIssue)
	assert.Len(t, f.Issues[0].Modules, maxModulesPerIssue)
	assert.Subset(t, codes(f), []string{"too_many_labels", "too_many_modules"})
}

// allocDuring returns the bytes allocated (garbage included) while fn runs.
func allocDuring(fn func()) uint64 {
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	fn()
	runtime.ReadMemStats(&after)
	return after.TotalAlloc - before.TotalAlloc
}

func TestParsePeakAllocation(t *testing.T) {
	if testing.Short() {
		t.Skip("builds large inputs")
	}
	const budget = 128 << 20
	const rows, per = csvx.MaxIssues, 480
	build := func(col string, val func(row, j int) string) string {
		var b strings.Builder
		b.WriteString("Summary,Issue key" + strings.Repeat(","+col, per) + "\n")
		for i := 0; i < rows; i++ {
			fmt.Fprintf(&b, "t,A-%d", i)
			for j := 0; j < per; j++ {
				b.WriteString("," + val(i, j))
			}
			b.WriteString("\n")
		}
		return b.String()
	}
	for name, in := range map[string]string{
		"links": build("Outward issue link (Blocks)", func(i, j int) string { return fmt.Sprintf("A-%d", (i+j+1)%rows) }),
		// Keys that miss the canonical fast path go through
		// NormalizeImportRef: lower-case keys of the file, and keys outside
		// it. (Space padding cannot reach the parser: csvx trims every cell,
		// so a padded key arrives as the plain key.)
		"links lower-case": build("Outward issue link (Blocks)", func(i, j int) string { return fmt.Sprintf("a-%d", (i+j+1)%rows) }),
		"links outside":    build("Outward issue link (Blocks)", func(i, j int) string { return fmt.Sprintf("z-%d", (i+j)%rows) }),
		"labels":           build("Labels", func(_, j int) string { return fmt.Sprintf("L%d", j) }),
		"components":       build("Component/s", func(_, j int) string { return fmt.Sprintf("M%d", j) }),
	} {
		tb, err := csvx.Read(strings.NewReader(in))
		require.NoError(t, err, name)
		var perr error
		n := allocDuring(func() { _, perr = Parse(tb) })
		t.Logf("%s: file %.1f MiB, Parse allocated %.1f MiB (budget %d MiB)", name, float64(len(in))/(1<<20), float64(n)/(1<<20), budget>>20)
		require.NoError(t, perr, name)
		assert.Less(t, n, uint64(budget), name)
	}
}

func TestJiraEpicLinkColumn(t *testing.T) {
	f := parse(t, "Summary,Issue key,Issue Type,Custom field (Epic Link),Parent\n"+
		"Epik,E-1,Epic,,\nCerita,A-1,Story,E-1,\nAnak,A-2,Sub-task,,A-1\nLain,A-3,Task,E-9,\nBukan,A-4,Task,A-1,\n")
	is := byRef(f)
	assert.Equal(t, []string{"Epik"}, is["A-1"].Modules, "company-managed Epic Link")
	assert.Equal(t, "A-1", is["A-2"].ParentRef)
	assert.Empty(t, is["A-3"].Modules)
	assert.Empty(t, is["A-4"].Modules)
	assert.Equal(t, []string{"epic_missing", "epic_missing"}, codes(f))
	_, ignored := f.Ignored["Custom field (Epic Link)"]
	assert.False(t, ignored)
}

func TestJiraLinkToEpicHasOwnCode(t *testing.T) {
	f := parse(t, "Summary,Issue key,Issue Type,Outward issue link (Relates)\nEpik,E-1,Epic,\na,A-1,Task,E-1\n")
	assert.Empty(t, f.Issues[0].Links)
	assert.Equal(t, []string{"link_to_epic"}, codes(f))
}

func TestJiraNamesBoundedAndSanitised(t *testing.T) {
	long := strings.Repeat("S", maxNameRunes+20)
	f := parse(t, "Summary,Issue key,Status,Assignee,Labels,Component/s\n"+
		"a,A-1,\"In\u202e Pro\u200bgress\nx\","+long+",lab\u0007el,mod\u200bul\n")
	is := f.Issues[0]
	assert.Equal(t, "In Progress x", is.Status)
	assert.Equal(t, maxNameRunes, utf8.RuneCountInString(is.AssigneeKey))
	assert.Equal(t, []string{"lab el"}, is.Labels)
	assert.Equal(t, []string{"modul"}, is.Modules)
	require.Len(t, f.People, 1)
	assert.Equal(t, maxNameRunes, utf8.RuneCountInString(f.People[0].Name))
}

func TestJiraIgnoredDedupedByFullHeader(t *testing.T) {
	a := "Custom field (" + strings.Repeat("x", 60) + " A)"
	b := "Custom field (" + strings.Repeat("x", 60) + " B)"
	f := parse(t, "Summary,Issue key,"+a+","+b+",watchers,Watchers\nt,A-1,1,2,u,v\nt,A-2,,3,,\n")
	assert.Len(t, f.Ignored, 3, "two long headers sharing a prefix stay apart; Watchers/watchers are one")
	assert.Equal(t, 1, f.Ignored[a])
	assert.Equal(t, 2, f.Ignored[b])
	assert.Equal(t, 1, f.Ignored["watchers"])
}

func TestJiraSingleDigitDayDate(t *testing.T) {
	f := parse(t, "Summary,Issue key,Due Date\na,A-1,3/Mei/26\n")
	assert.Equal(t, date(2026, 5, 3), f.Issues[0].DueDate)
	assert.Empty(t, codes(f))
}

func TestJiraDuplicateStatusSuggestsCancelled(t *testing.T) {
	// The shared heuristic maps a status named "Duplicate" (no Status
	// Category) to cancelled: a small, accepted change from T9.
	f := parse(t, "Summary,Issue key,Status\na,A-1,Duplicate\nb,A-2,Closed (duplicate)\n")
	is := byRef(f)
	assert.Equal(t, "cancelled", is["A-1"].SuggestCategory)
	assert.Equal(t, "cancelled", is["A-2"].SuggestCategory)
}

// The closing paragraph is read by every project viewer: a reporter (or
// creator) given as an address is cut to the name, as in the Linear parser.
func TestJiraReporterNeverAnAddress(t *testing.T) {
	for in, want := range map[string]string{
		"budi@x.id":          "budi",
		"Budi <budi@x.id>":   "Budi",
		"Budi (budi@x.id)":   "Budi budi",
		"Rina D'Angelo (PM)": "Rina D'Angelo (PM)",
	} {
		for _, col := range []string{"Reporter", "Creator"} {
			d := parse(t, "Summary,Issue key,"+col+"\na,A-1,\""+in+"\"\n").Issues[0].Description
			assert.Equal(t, "— Diimpor dari Jira A-1 · dilaporkan oleh "+want, d, "%s %s", col, in)
		}
	}
}

// An Epic's module name is cleaned like a component's: no line breaks, bidi
// or zero-width characters; nothing left falls back to the key.
func TestJiraEpicNameCleaned(t *testing.T) {
	f := parse(t, "Summary,Issue key,Issue Type,Parent\n"+
		"\"Bayar\n‮lunas​\",A-1,Epic,\n​,A-2,Epic,\na,A-3,Task,A-1\nb,A-4,Task,A-2\n")
	is := byRef(f)
	assert.Equal(t, []string{"Bayar lunas"}, is["A-3"].Modules)
	assert.Equal(t, []string{"A-2"}, is["A-4"].Modules)
}
