package csvimport_test

import (
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/importer/csvimport"
	"pmapp/internal/importer/csvx"
	"pmapp/internal/wib"
)

func read(t *testing.T, s string) *csvx.Table {
	t.Helper()
	tb, err := csvx.Read(strings.NewReader(s))
	require.NoError(t, err)
	return tb
}

func parseISO(s string) (time.Time, bool) {
	t, err := time.ParseInLocation("2006-01-02 15:04", s, wib.Loc)
	return t, err == nil
}

func TestSharedRowHelpers(t *testing.T) {
	tb := read(t, "Due,Created,Points,Alt\n2026-01-05 23:30,kemarin,3.5,\n,2026-01-05 01:00,,\"2,4\"\n,,150,\n")
	w := &csvx.Warnings{}
	r0, r1, r2 := tb.Rows[0], tb.Rows[1], tb.Rows[2]

	due := csvimport.CalendarDate(w, r0, "Due", parseISO)
	require.NotNil(t, due)
	assert.Equal(t, time.Date(2026, 1, 5, 0, 0, 0, 0, time.UTC), *due, "the WIB calendar date, as midnight UTC")
	assert.Nil(t, csvimport.Instant(w, r0, "Created", parseISO))
	at := csvimport.Instant(w, r1, "Created", parseISO)
	require.NotNil(t, at)
	assert.True(t, time.Date(2026, 1, 5, 1, 0, 0, 0, wib.Loc).Equal(*at))

	assert.Equal(t, int16(4), *csvimport.Estimate(w, r0, "Story Points", "Points", "Alt"))
	assert.Equal(t, int16(2), *csvimport.Estimate(w, r1, "Story Points", "Points", "Alt"), "decimal comma, second column")
	assert.Nil(t, csvimport.Estimate(w, r2, "Estimate", "Points"))
	ws := w.List()
	require.Len(t, ws, 2)
	assert.Equal(t, "invalid_date", ws[0].Code)
	assert.Contains(t, ws[0].Message, "Created")
	assert.NotContains(t, ws[0].Message, "kemarin")
	assert.Equal(t, "invalid_estimate", ws[1].Code)
	assert.Contains(t, ws[1].Message, "Estimate")
	assert.Equal(t, "2,4", csvimport.FirstOf(r1, "Points", "Alt"))
}

func TestParentsOneLevel(t *testing.T) {
	f := csvimport.File{Issues: []csvimport.Issue{
		{Ref: "A", Line: 2}, {Ref: "B", ParentRef: "A", Line: 3}, {Ref: "C", ParentRef: "B", Line: 4},
		{Ref: "D", ParentRef: "E", Line: 5}, {Ref: "E", ParentRef: "D", Line: 6},
	}}
	f.Parents()
	got := map[string]string{}
	for _, is := range f.Issues {
		got[is.Ref] = is.ParentRef
	}
	assert.Equal(t, map[string]string{"A": "", "B": "A", "C": "", "D": "", "E": ""}, got)
	assert.Len(t, f.Warnings.List(), 3)
}

func TestCountIgnoredAndSortPeople(t *testing.T) {
	tb := read(t, "ID,Started,started,X,Y\n1,a,,,\n2,,b,,c\n")
	f := csvimport.File{}
	f.CountIgnored(tb, map[string]bool{"id": true})
	assert.Equal(t, map[string]int{"Started": 2, "Y": 1}, f.Ignored)

	people := map[string]*csvimport.Person{"b": {Key: "b", Count: 1}, "a": {Key: "a", Count: 1}, "z": {Key: "z", Count: 5}}
	f.SetPeople(people)
	assert.Equal(t, []string{"z", "a", "b"}, []string{f.People[0].Key, f.People[1].Key, f.People[2].Key})
}
