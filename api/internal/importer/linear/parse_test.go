package linear

import (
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
	"pmapp/internal/wib"
)

func table(t testing.TB, csv string) *csvx.Table {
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

func file(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	require.NoError(t, err)
	return string(b)
}

func byRef(f csvimport.File) map[string]csvimport.Issue {
	out := map[string]csvimport.Issue{}
	for _, is := range f.Issues {
		out[is.Ref] = is
	}
	return out
}

func codes(f csvimport.File) []string {
	var out []string
	for _, w := range f.Warnings.List() {
		out = append(out, w.Code)
	}
	return out
}

func date(y int, m time.Month, d int) *time.Time {
	t := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	return &t
}

func at(s string) *time.Time {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		panic(err)
	}
	return &t
}

func TestLinearFixtureMapsEveryRow(t *testing.T) {
	f := parse(t, file(t, "linear.csv"))
	assert.Equal(t, csvimport.SourceLinear, f.Source)
	require.Len(t, f.Issues, 10)
	is := byRef(f)
	pts := func(n int16) *int16 { return &n }
	type want struct {
		Status, Suggest, Priority string
		Labels, Modules           []string
		Parent, Cycle             string
		Estimate                  *int16
		Due                       *time.Time
	}
	cases := map[string]want{
		"ENG-1":  {Status: "Done", Suggest: "done", Priority: "urgent", Labels: []string{"backend", "api"}, Modules: []string{"Platform"}, Cycle: "1", Estimate: pts(3)},
		"ENG-2":  {Status: "In Progress", Suggest: "started", Priority: "high", Modules: []string{"Platform"}, Parent: "ENG-1", Cycle: "2"},
		"ENG-3":  {Status: "Todo", Suggest: "unstarted", Priority: "medium", Cycle: "2"},
		"ENG-4":  {Status: "Triage", Suggest: "backlog", Priority: "none"},
		"ENG-5":  {Status: "Canceled", Suggest: "cancelled", Priority: "low"},
		"ENG-6":  {Status: "Duplicate", Suggest: "cancelled", Priority: "none"},
		"ENG-7":  {Status: "Done", Suggest: "done", Priority: "medium", Cycle: "1"},
		"ENG-8":  {Status: "Backlog", Suggest: "backlog", Priority: "low"},
		"ENG-9":  {Status: "In Review", Suggest: "review", Priority: "high", Modules: []string{"Aplikasi Web"}, Estimate: pts(3), Due: date(2026, 12, 31)},
		"ENG-10": {Status: "Todo", Suggest: "unstarted", Priority: "urgent", Labels: []string{"docs"}},
	}
	for ref, w := range cases {
		got, ok := is[ref]
		require.True(t, ok, ref)
		assert.Equal(t, w.Status, got.Status, ref)
		assert.Equal(t, w.Suggest, got.SuggestCategory, ref)
		assert.Equal(t, w.Priority, got.Priority, ref)
		assert.Equal(t, w.Labels, got.Labels, ref)
		assert.Equal(t, w.Modules, got.Modules, ref)
		assert.Equal(t, w.Parent, got.ParentRef, ref)
		assert.Equal(t, w.Cycle, got.CycleKey, ref)
		assert.Equal(t, w.Estimate, got.Estimate, ref)
		assert.Equal(t, w.Due, got.DueDate, ref)
		assert.Equal(t, "task", got.Type, ref)
		assert.Positive(t, got.Line, ref)
		assert.Empty(t, got.Comments, ref)
		assert.Empty(t, got.Links, ref)
	}
	assert.Equal(t, "Rancang skema", is["ENG-1"].Title)
	assert.True(t, at("2026-01-05T02:00:00Z").Equal(*is["ENG-1"].CreatedAt))
	assert.True(t, at("2026-01-10T03:00:00Z").Equal(*is["ENG-1"].ResolvedAt), "Completed")
	assert.True(t, at("2026-02-01T00:00:00Z").Equal(*is["ENG-5"].ResolvedAt), "Canceled")
	assert.Nil(t, is["ENG-2"].ResolvedAt)

	// People: key = email when the cell is one, else the name.
	assert.Equal(t, "budi@contoh.test", is["ENG-1"].AssigneeKey)
	assert.Equal(t, "Rina Contoh", is["ENG-2"].AssigneeKey)
	people := map[string]csvimport.Person{}
	for _, p := range f.People {
		people[p.Key] = p
	}
	assert.Equal(t, csvimport.Person{Key: "budi@contoh.test", Name: "budi", Email: "budi@contoh.test", Count: 1}, people["budi@contoh.test"])
	assert.Equal(t, csvimport.Person{Key: "Rina Contoh", Name: "Rina Contoh", Count: 1}, people["Rina Contoh"])
	assert.Len(t, f.People, 2, "creators are not people to map")

	// Description: Markdown as plain text, then the closing paragraph; an
	// e-mail creator is named by the local part only (no address in text).
	assert.Equal(t, "Skema **awal**.\n\n- tabel a\n- tabel b\n\n— Diimpor dari Linear ENG-1 · dilaporkan oleh Rina Contoh · dibuat 5 Jan 2026", is["ENG-1"].Description)
	assert.Equal(t, "— Diimpor dari Linear ENG-9 · dilaporkan oleh sari · dibuat 1 Des 2026", is["ENG-9"].Description)

	assert.Equal(t, map[string]int{"Project ID": 1, "Started": 2, "SLA Status": 1, "Roadmaps": 1}, f.Ignored)
	assert.NotContains(t, codes(f), "invalid_date")
}

func TestLinearTriageFlagged(t *testing.T) {
	is := byRef(parse(t, file(t, "linear.csv")))
	assert.True(t, is["ENG-4"].Triage)
	for ref, x := range is {
		if ref != "ENG-4" {
			assert.False(t, x.Triage, ref)
		}
	}
}

func TestLinearCycles(t *testing.T) {
	f := parse(t, file(t, "linear.csv"))
	require.Len(t, f.Cycles, 2)
	c := map[string]csvimport.Cycle{}
	for _, x := range f.Cycles {
		c[x.Key] = x
	}
	assert.Equal(t, csvimport.Cycle{Key: "1", Name: "Sprint 1", Start: *date(2026, 1, 5), End: *date(2026, 1, 18), Count: 2}, c["1"],
		"an exclusive end instant becomes the last day before it; an ended cycle is kept")
	assert.Equal(t, csvimport.Cycle{Key: "2", Name: "Sprint 2", Start: *date(2026, 12, 7), End: *date(2026, 12, 20), Count: 2}, c["2"])

	f = parse(t, file(t, "linear-two-teams.csv"))
	assert.Empty(t, f.Cycles)
	for _, is := range f.Issues {
		assert.Empty(t, is.CycleKey)
	}
	assert.Equal(t, []string{"cycles_many_teams"}, codes(f))

	const head = "ID,Team,Title,Cycle Number,Cycle Name,Cycle Start,Cycle End\n"
	f = parse(t, head+
		"E-1,ENG,a,1,A,2026-01-01,2026-01-15\n"+ // overlaps 2
		"E-2,ENG,b,2,B,2026-01-10,2026-01-24\n"+
		"E-3,ENG,c,3,C,2026-02-01,2026-04-03\n"+ // 61 days
		"E-4,ENG,d,4,D,2026-05-01,2026-05-15\n"+ // fine
		"E-5,ENG,e,5,E,2026-06-10,2026-06-01\n"+ // end before start
		"E-6,ENG,f,6,,2026-07-01,2026-07-02\n") // one day, no name
	require.Len(t, f.Cycles, 2)
	assert.Equal(t, "4", f.Cycles[0].Key)
	assert.Equal(t, "6", f.Cycles[1].Key)
	assert.Equal(t, "Siklus 6", f.Cycles[1].Name)
	is := byRef(f)
	for _, ref := range []string{"E-1", "E-2", "E-3", "E-5"} {
		assert.Empty(t, is[ref].CycleKey, ref)
	}
	assert.Equal(t, "4", is["E-4"].CycleKey)
	assert.ElementsMatch(t, []string{"cycle_overlap", "cycle_overlap", "cycle_invalid_dates", "cycle_invalid_dates"}, codes(f))
	for _, w := range f.Warnings.List() {
		assert.Positive(t, w.Row, "points at the first row of the cycle")
	}
}

func TestLinearGrandchildDetached(t *testing.T) {
	f := parse(t, file(t, "linear.csv"))
	is := byRef(f)
	assert.Equal(t, "ENG-1", is["ENG-2"].ParentRef)
	assert.Empty(t, is["ENG-3"].ParentRef)
	assert.Contains(t, codes(f), "parent_nested")

	f = parse(t, "ID,Title,Parent issue\nE-1,a,E-9\nE-2,b,e-1\nE-3,c,E-3\n")
	is = byRef(f)
	assert.Empty(t, is["E-1"].ParentRef)
	assert.Equal(t, "E-1", is["E-2"].ParentRef, "keys are normalised")
	assert.Empty(t, is["E-3"].ParentRef, "no self parent")
	assert.Equal(t, []string{"parent_missing"}, codes(f))
}

func TestLinearArchived(t *testing.T) {
	is := byRef(parse(t, file(t, "linear.csv")))
	assert.True(t, at("2026-03-01T00:00:00Z").Equal(*is["ENG-7"].ArchivedAt))
	assert.True(t, at("2026-03-02T00:00:00Z").Equal(*is["ENG-8"].ArchivedAt))
	assert.Nil(t, is["ENG-1"].ArchivedAt)
}

func TestLinearCommentsNote(t *testing.T) {
	f := parse(t, file(t, "linear.csv"))
	assert.Contains(t, f.Notes, "Komentar tidak tersedia di ekspor CSV Linear.")
}

func TestLinearNotLinear(t *testing.T) {
	_, err := Parse(table(t, file(t, "linear-not-linear.csv")))
	assert.ErrorIs(t, err, ErrNotLinear)
	_, err = Parse(table(t, "ID,Name\nE-1,a\n"))
	assert.ErrorIs(t, err, ErrNotLinear)
}

func TestLinearLabelsSplitCappedAndCleaned(t *testing.T) {
	many := make([]string, csvimport.MaxLabelsPerIssue+10)
	for i := range many {
		many[i] = fmt.Sprintf("L%d", i)
	}
	f := parse(t, "ID,Title,Labels\nE-1,a,\"x, X ,  y, , "+strings.Join(many, ", ")+"\"\nE-2,b,\"bad\u0007 label, ok\u200b\"\n")
	is := byRef(f)
	assert.Len(t, is["E-1"].Labels, csvimport.MaxLabelsPerIssue)
	assert.Equal(t, []string{"x", "y"}, is["E-1"].Labels[:2], "split on ', ', trimmed, case-insensitive unique")
	assert.Equal(t, []string{"bad label", "ok"}, is["E-2"].Labels)
	assert.Equal(t, []string{"too_many_labels"}, codes(f))
}

func TestLinearRowsWithBadKeysSkipped(t *testing.T) {
	f := parse(t, "ID,Title\nE-1,a\n,b\nE 2,c\ne-1,d\nE-3,\n")
	assert.Len(t, f.Issues, 2)
	assert.Equal(t, csvimport.Untitled, byRef(f)["E-3"].Title)
	assert.Equal(t, []string{"invalid_key", "invalid_key", "duplicate_key"}, codes(f))
}

func TestLinearDatesAndEstimate(t *testing.T) {
	f := parse(t, "ID,Title,Created,Due Date,Estimate,Completed\n"+
		"E-1,a,2026-01-05 10:00,2026-01-31,1,\n"+
		"E-2,b,Mon Jan 05 2026 10:00:00 GMT+0700 (Western Indonesia Time),kemarin,150,\n"+
		"E-3,c,,,x,2026-02-01T00:00:00Z\n")
	is := byRef(f)
	assert.True(t, time.Date(2026, 1, 5, 10, 0, 0, 0, wib.Loc).Equal(*is["E-1"].CreatedAt), "no zone: WIB")
	assert.Equal(t, date(2026, 1, 31), is["E-1"].DueDate)
	assert.True(t, time.Date(2026, 1, 5, 10, 0, 0, 0, wib.Loc).Equal(*is["E-2"].CreatedAt), "JavaScript Date string")
	assert.Nil(t, is["E-2"].DueDate)
	assert.Nil(t, is["E-2"].Estimate)
	require.NotNil(t, is["E-3"].CreatedAt, "NormalizeDates: the resolution stands in")
	assert.ElementsMatch(t, []string{"invalid_date", "invalid_estimate", "invalid_estimate", "created_from_resolved"}, codes(f))
	for _, w := range f.Warnings.List() {
		assert.NotContains(t, w.Message, "kemarin")
	}
}

func TestLinearNamesBoundedAndIgnoredDeduped(t *testing.T) {
	long := strings.Repeat("S", csvimport.MaxNameRunes+20)
	f := parse(t, "ID,Title,Status,Assignee,Project,Started,started\n"+
		"E-1,a,\"In\u202e Pro\u200bgress\",\""+long+"\",\"Pro\u0007yek\",x,\n")
	is := f.Issues[0]
	assert.Equal(t, "In Progress", is.Status)
	assert.Equal(t, csvimport.MaxNameRunes, utf8.RuneCountInString(is.AssigneeKey))
	assert.Equal(t, []string{"Pro yek"}, is.Modules)
	assert.Equal(t, map[string]int{"Started": 1}, f.Ignored)
}

func TestLinearLimits(t *testing.T) {
	var b strings.Builder
	b.WriteString("ID,Title,Status\n")
	for i := 1; i <= csvx.MaxStatuses+1; i++ {
		fmt.Fprintf(&b, "E-%d,t,S%d\n", i, i)
	}
	_, err := Parse(table(t, b.String()))
	assert.ErrorIs(t, err, csvimport.ErrTooManyStatuses)
	b.Reset()
	b.WriteString("ID,Title,Assignee\n")
	for i := 1; i <= csvx.MaxPeople+1; i++ {
		fmt.Fprintf(&b, "E-%d,t,P%d\n", i, i)
	}
	_, err = Parse(table(t, b.String()))
	assert.ErrorIs(t, err, csvimport.ErrTooManyPeople)
	b.Reset()
	b.WriteString("ID,Title,Labels\n")
	for i := 1; i <= csvx.MaxLabels+1; i++ {
		fmt.Fprintf(&b, "E-%d,t,L%d\n", i, i)
	}
	_, err = Parse(table(t, b.String()))
	assert.ErrorIs(t, err, csvimport.ErrTooManyLabels)
}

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
	labels := func() string {
		// 5000 rows, each with a ~3.5 KiB Labels cell of ~700 short labels.
		var cell strings.Builder
		cell.WriteByte('"')
		for j := 0; j < 700; j++ {
			if j > 0 {
				cell.WriteString(", ")
			}
			fmt.Fprintf(&cell, "l%d", j)
		}
		cell.WriteByte('"')
		var b strings.Builder
		b.WriteString("ID,Title,Labels\n")
		for i := 0; i < csvx.MaxIssues; i++ {
			fmt.Fprintf(&b, "E-%d,t,%s\n", i, cell.String())
		}
		return b.String()
	}()
	wide := func() string {
		// 5000 rows x 480 ignored columns, plus cycles on every row.
		var b strings.Builder
		b.WriteString("ID,Title,Team,Cycle Number,Cycle Start,Cycle End")
		for j := 0; j < 480; j++ {
			fmt.Fprintf(&b, ",X%d", j)
		}
		b.WriteString("\n")
		for i := 0; i < csvx.MaxIssues; i++ {
			fmt.Fprintf(&b, "E-%d,t,ENG,%d,2026-01-01,2026-01-08", i, i)
			b.WriteString(strings.Repeat(",x", 480))
			b.WriteString("\n")
		}
		return b.String()
	}()
	for name, in := range map[string]string{"labels": labels, "wide": wide} {
		tb := table(t, in)
		var err error
		n := allocDuring(func() { _, err = Parse(tb) })
		t.Logf("%s: file %.1f MiB, Parse allocated %.1f MiB (budget %d MiB)", name, float64(len(in))/(1<<20), float64(n)/(1<<20), budget>>20)
		require.NoError(t, err, name)
		assert.Less(t, n, uint64(budget), name)
	}
}

// sentinel is a cell value that must never reach a warning.
const sentinel = "QQSENTINELQQ"

func checkInvariants(t *testing.T, tb *csvx.Table, f csvimport.File) {
	t.Helper()
	index := map[string]csvimport.Issue{}
	for _, is := range f.Issues {
		index[is.Ref] = is
	}
	cycles := map[string]csvimport.Cycle{}
	for _, c := range f.Cycles {
		if _, dup := cycles[c.Key]; dup {
			t.Fatalf("cycle %q twice", c.Key)
		}
		days := int(c.End.Sub(c.Start).Hours()/24) + 1
		if days < 1 || days > maxCycleDays {
			t.Fatalf("cycle %+v spans %d days", c, days)
		}
		for _, o := range f.Cycles {
			if o.Key != c.Key && !c.Start.After(o.End) && !o.Start.After(c.End) {
				t.Fatalf("cycles %+v and %+v overlap", c, o)
			}
		}
		cycles[c.Key] = c
	}
	people := map[string]bool{}
	for _, p := range f.People {
		people[p.Key] = true
	}
	for _, is := range f.Issues {
		if is.Ref == "" || is.Title == "" || is.Type != "task" {
			t.Fatalf("issue %+v", is)
		}
		if is.ParentRef != "" {
			p, ok := index[is.ParentRef]
			if !ok || is.ParentRef == is.Ref || p.ParentRef != "" {
				t.Fatalf("parent of %s: %q", is.Ref, is.ParentRef)
			}
		}
		if _, ok := cycles[is.CycleKey]; is.CycleKey != "" && !ok {
			t.Fatalf("%s in unknown cycle %q", is.Ref, is.CycleKey)
		}
		if is.AssigneeKey != "" && !people[is.AssigneeKey] {
			t.Fatalf("%s assignee %q not in People", is.Ref, is.AssigneeKey)
		}
		if len(is.Labels) > csvimport.MaxLabelsPerIssue || len(is.Modules) > csvimport.MaxModulesPerIssue {
			t.Fatalf("%s: %d labels, %d modules", is.Ref, len(is.Labels), len(is.Modules))
		}
		if utf8.RuneCountInString(is.Status) > csvimport.MaxNameRunes || utf8.RuneCountInString(is.AssigneeKey) > csvimport.MaxNameRunes {
			t.Fatalf("%s: status %q, assignee %q", is.Ref, is.Status, is.AssigneeKey)
		}
		if is.ResolvedAt != nil && (is.CreatedAt == nil || is.ResolvedAt.Before(*is.CreatedAt)) {
			t.Fatalf("%s: dates %v %v", is.Ref, is.CreatedAt, is.ResolvedAt)
		}
	}
	inHeader := false
	for _, h := range tb.Header {
		inHeader = inHeader || strings.Contains(h, sentinel)
	}
	if !inHeader {
		for _, w := range f.Warnings.List() {
			if strings.Contains(w.Message, sentinel) {
				t.Fatalf("warning echoes a cell: %+v", w)
			}
		}
	}
}

func TestLinearInvariantsOnFixtures(t *testing.T) {
	for _, n := range []string{"linear.csv", "linear-two-teams.csv"} {
		tb := table(t, file(t, n))
		f, err := Parse(tb)
		require.NoError(t, err)
		checkInvariants(t, tb, f)
	}
}

func FuzzLinearParse(f *testing.F) {
	b, err := os.ReadFile("testdata/linear.csv")
	require.NoError(f, err)
	f.Add(b)
	f.Add([]byte("ID,Title,Team,Status,Assignee,Labels,Project,Parent issue,Cycle Number,Cycle Start,Cycle End,Created,Completed,Due Date,Estimate\n" +
		"E-1," + sentinel + ",ENG," + sentinel + "," + sentinel + ",\"" + sentinel + ", x\"," + sentinel + ",E-2,1," + sentinel + ",2026-01-02," + sentinel + "," + sentinel + "," + sentinel + "," + sentinel + "\n" +
		"E-2,b,ENG,Triage,a@b.c,,,E-1,1,2026-01-01,2026-01-02,2026-01-03,2026-01-01,,\n"))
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

func TestLinearCycleDaysSnapToWIBMidnight(t *testing.T) {
	// Back-to-back cycles of a team at UTC+7 (17:00Z = 00:00 WIB) and of a
	// team at UTC (00:00Z = 07:00 WIB): both snap to WIB midnights, End is
	// the day before the snapped end, and neither pair overlaps.
	const head = "ID,Team,Title,Cycle Number,Cycle Start,Cycle End\n"
	for name, rows := range map[string]string{
		"17:00Z": "E-1,ENG,a,1,2026-01-04T17:00:00.000Z,2026-01-18T17:00:00.000Z\nE-2,ENG,b,2,2026-01-18T17:00:00.000Z,2026-02-01T17:00:00.000Z\n",
		"00:00Z": "E-1,ENG,a,1,2026-01-05T00:00:00.000Z,2026-01-19T00:00:00.000Z\nE-2,ENG,b,2,2026-01-19T00:00:00.000Z,2026-02-02T00:00:00.000Z\n",
	} {
		f := parse(t, head+rows)
		require.Len(t, f.Cycles, 2, name)
		assert.Empty(t, codes(f), name)
		c1, c2 := f.Cycles[0], f.Cycles[1]
		assert.Equal(t, *date(2026, 1, 5), c1.Start, name)
		assert.Equal(t, *date(2026, 1, 18), c1.End, name)
		assert.Equal(t, *date(2026, 1, 19), c2.Start, name)
		assert.True(t, c2.Start.After(c1.End), name)
	}
	// A cycle shorter than half a day snaps to nothing: invalid.
	f := parse(t, head+"E-1,ENG,a,1,2026-01-05T00:00:00.000Z,2026-01-05T03:00:00.000Z\n")
	assert.Empty(t, f.Cycles)
	assert.Equal(t, []string{"cycle_invalid_dates"}, codes(f))
}

func TestLinearReporterNeverAnAddress(t *testing.T) {
	long := strings.Repeat("b", csvimport.MaxNameRunes+10) + "@x.id"
	for in, want := range map[string]string{
		"Budi budi@x.id":        "Budi budi",
		"budi@x.id;":            "budi",
		"Budi <budi@x.id>":      "Budi",
		"budi@x.id":             "budi",
		"<budi@x.id>, ani@y.id": "budi ani",
		long:                    "",
		"Rina Contoh":           "Rina Contoh",
	} {
		f := parse(t, "ID,Title,Creator\nE-1,a,\""+in+"\"\n")
		d := f.Issues[0].Description
		assert.NotContains(t, d, "@", in)
		if want != "" {
			assert.True(t, strings.HasSuffix(d, " · dilaporkan oleh "+want), "%q: %q", in, d)
		}
		if !strings.Contains(d, "dilaporkan oleh") {
			assert.Equal(t, "— Diimpor dari Linear E-1", d, in)
		}
	}
}

func TestLinearCycleOverlapSweep(t *testing.T) {
	// A long cycle with a short one inside it, then a separate one; and a
	// chain where each overlaps the next.
	const head = "ID,Team,Title,Cycle Number,Cycle Start,Cycle End\n"
	f := parse(t, head+
		"E-1,ENG,a,1,2026-01-01,2026-01-11\n"+
		"E-2,ENG,b,2,2026-01-05,2026-01-07\n"+
		"E-3,ENG,c,3,2026-01-20,2026-01-26\n"+
		"E-4,ENG,d,4,2026-03-01,2026-03-10\n"+
		"E-5,ENG,e,5,2026-03-09,2026-03-20\n"+
		"E-6,ENG,f,6,2026-03-19,2026-03-30\n"+
		"E-7,ENG,g,7,2026-04-01,2026-04-08\n")
	var kept []string
	for _, c := range f.Cycles {
		kept = append(kept, c.Key)
	}
	assert.Equal(t, []string{"3", "7"}, kept)
	assert.Len(t, codes(f), 5)
}
