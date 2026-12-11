package cycles_test

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/cycles"
	"pmapp/internal/wib"
)

// wibT parses "2026-12-14 09:00" as a WIB wall-clock time.
func wibT(s string) time.Time {
	t, err := time.ParseInLocation("2006-01-02 15:04", s, wib.Loc)
	if err != nil {
		panic(err)
	}
	return t
}

func date(s string) time.Time {
	t, err := time.Parse(time.DateOnly, s)
	if err != nil {
		panic(err)
	}
	return t
}

func pts(v int16) *int16 { return &v }

// timeline builds the rows of a burndown input. Row ids are UUIDv7 in call
// order, so rows with the same at keep their written order.
type timeline struct {
	cycle   uuid.UUID
	items   map[string]uuid.UUID
	scope   []cycles.ScopeRow
	status  []cycles.StatusRow
	deleted map[uuid.UUID]time.Time
}

func newTimeline() *timeline {
	return &timeline{cycle: uuid.Must(uuid.NewV7()), items: map[string]uuid.UUID{}, deleted: map[uuid.UUID]time.Time{}}
}

func (tl *timeline) item(name string) uuid.UUID {
	if id, ok := tl.items[name]; ok {
		return id
	}
	id := uuid.Must(uuid.NewV7())
	tl.items[name] = id
	return id
}

// in records a scope row putting the item in the timeline's cycle; out one
// taking it out (cycle null); other one in another cycle.
func (tl *timeline) in(name, at string, p *int16) {
	c := tl.cycle
	tl.scope = append(tl.scope, cycles.ScopeRow{ID: uuid.Must(uuid.NewV7()), ItemID: tl.item(name), CycleID: &c, Points: p, At: wibT(at)})
}

func (tl *timeline) out(name, at string, p *int16) {
	tl.scope = append(tl.scope, cycles.ScopeRow{ID: uuid.Must(uuid.NewV7()), ItemID: tl.item(name), Points: p, At: wibT(at)})
}

func (tl *timeline) removed(name, at string, p *int16) {
	c := tl.cycle
	tl.scope = append(tl.scope, cycles.ScopeRow{ID: uuid.Must(uuid.NewV7()), ItemID: tl.item(name), CycleID: &c, Points: p, Removed: true, At: wibT(at)})
	tl.deleted[tl.item(name)] = wibT(at)
}

func (tl *timeline) st(name, at, category string) {
	tl.status = append(tl.status, cycles.StatusRow{ID: uuid.Must(uuid.NewV7()), ItemID: tl.item(name), Category: category, At: wibT(at)})
}

func (tl *timeline) input(start, end string, now time.Time, metric string) cycles.BurndownInput {
	return cycles.BurndownInput{CycleID: tl.cycle, Start: date(start), End: date(end), Now: now, Metric: metric,
		Scope: tl.scope, Status: tl.status, DeletedAt: tl.deleted}
}

func ip(v int) *int { return &v }

type wantDay struct {
	date             string
	scope, remaining *int
	ideal            float64
}

func requireDays(t *testing.T, want []wantDay, got []cycles.Day, msg string) {
	t.Helper()
	require.Len(t, got, len(want), msg)
	for i, w := range want {
		g := got[i]
		assert.Equal(t, w.date, g.Date, "%s day %d date", msg, i)
		assert.Equal(t, w.scope, g.Scope, "%s %s scope", msg, w.date)
		assert.Equal(t, w.remaining, g.Remaining, "%s %s remaining", msg, w.date)
		assert.InDelta(t, w.ideal, g.Ideal, 0.0001, "%s %s ideal", msg, w.date)
	}
}

// twoDays is the brief's two-day timeline.
func twoDays() *timeline {
	tl := newTimeline()
	tl.in("A", "2026-12-14 09:00", pts(3)) // 02:00Z
	tl.in("B", "2026-12-14 09:00", pts(5))
	tl.st("A", "2026-12-14 09:00", "unstarted")
	tl.st("B", "2026-12-14 09:00", "unstarted")
	tl.st("A", "2026-12-14 23:59", "done") // 16:59Z
	tl.st("B", "2026-12-15 00:01", "done") // 17:01Z, the next WIB day
	return tl
}

var twoDaysNow = time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC)

func TestBurndownTwoDays(t *testing.T) {
	tl := twoDays()
	b := cycles.Compute(tl.input("2026-12-14", "2026-12-15", twoDaysNow, "points"))
	assert.Equal(t, "points", b.Metric)
	requireDays(t, []wantDay{{"2026-12-14", ip(8), ip(5), 8}, {"2026-12-15", ip(8), ip(0), 0}}, b.Days, "points")
	assert.Equal(t, cycles.Current{Scope: 8, Remaining: 0, Done: 8}, b.Current)

	b = cycles.Compute(tl.input("2026-12-14", "2026-12-15", twoDaysNow, "count"))
	assert.Equal(t, "count", b.Metric)
	requireDays(t, []wantDay{{"2026-12-14", ip(2), ip(1), 2}, {"2026-12-15", ip(2), ip(0), 0}}, b.Days, "count")
	assert.Equal(t, cycles.Current{Scope: 2, Remaining: 0, Done: 2}, b.Current)
}

// TestBurndownMatchesHandCountedSprint is the spec §8 timeline: a 14-day
// cycle 14–27 Des 2026, 12 tasks A–L, read after it ended. All times WIB.
// The expected tables were counted by hand from the timeline (per-day
// in-scope and unfinished sets in the comment), never produced by Compute.
//
//	A 3 pts  in 14/09:00; Done 16/10:00; back to In Progress 28/10:00 (after the end)
//	B 5 pts  in 14/09:00; In Progress 15; Menunggu Konfirmasi 18/12:00; Done by the requester 20/08:00
//	C 2 pts  in 14/09:00; Menunggu 17/10:00; "belum sesuai" back to In Progress 19/10:00; Done 22/15:00
//	D 8 pts  in 14/09:00; Dibatalkan 19/11:00 (finished)
//	E 1 pt   created 10 Des outside; added 16/14:00; removed (cycle null) 21/09:00
//	F 2 pts  in 14/09:00; points 2→5 at 17/10:00; Done 24/12:00; removed 29/10:00 (after the end)
//	G 3 pts  in 14/09:00; deleted 18/16:00 (scope row removed + deleted_at)
//	H 4 pts  in 14/09:00; Done 20/10:00; archived 22 Des (no rows); reassign done→done 25/10:00
//	I no pts in 14/09:00; deleted 23/10:00 WITHOUT a scope row (deleted_at only)
//	J 3 pts  intake request 12 Des (Backlog); accepted into the cycle 15/11:00 (intake_accept); Done 26/10:00
//	K 2 pts  in 14/09:00; Done 20/23:59 (counts on the 20th); In Progress 28/09:00 (after the end)
//	L 3 pts  in 14/09:00; Done 21/00:01 (counts on the 21st, not the 20th)
//
//	day  in scope                         n  pts | unfinished              n  pts
//	14   A B C D F(2) G H I K L          10  32  | all                    10  32
//	15   + J                             11  35  | all                    11  35
//	16   + E                             12  36  | − A                    11  33
//	17   F→5                             12  39  | − A                    11  36
//	18   − G                             11  36  | − A                    10  33
//	19                                   11  36  | − A D                   9  25
//	20                                   11  36  | C E F I J L             6  14
//	21   − E                             10  35  | C F I J                 4  10
//	22                                   10  35  | F I J                   3   8
//	23   − I                              9  35  | F J                     2   8
//	24                                    9  35  | J                       1   3
//	25                                    9  35  | J                       1   3
//	26                                    9  35  |                         0   0
//	27                                    9  35  |                         0   0
//
// ideal(i) = scope(day 0) × (13 − i) / 13: count 10/13 = 0.7692 per day,
// points 32/13 = 2.4615 per day.
func TestBurndownMatchesHandCountedSprint(t *testing.T) {
	tl := newTimeline()
	other := uuid.Must(uuid.NewV7())
	for _, n := range []string{"A", "B", "C", "D", "F", "G", "H", "I", "K", "L"} {
		tl.st(n, "2026-12-14 09:00", "unstarted")
	}
	tl.in("A", "2026-12-14 09:00", pts(3))
	tl.in("B", "2026-12-14 09:00", pts(5))
	tl.in("C", "2026-12-14 09:00", pts(2))
	tl.in("D", "2026-12-14 09:00", pts(8))
	tl.in("F", "2026-12-14 09:00", pts(2))
	tl.in("G", "2026-12-14 09:00", pts(3))
	tl.in("H", "2026-12-14 09:00", pts(4))
	tl.in("I", "2026-12-14 09:00", nil)
	tl.in("K", "2026-12-14 09:00", pts(2))
	tl.in("L", "2026-12-14 09:00", pts(3))
	// An unrelated item of another cycle is never a candidate.
	tl.scope = append(tl.scope, cycles.ScopeRow{ID: uuid.Must(uuid.NewV7()), ItemID: tl.item("Z"), CycleID: &other, Points: pts(13), At: wibT("2026-12-14 09:00")})
	tl.st("Z", "2026-12-14 09:00", "unstarted")

	tl.st("A", "2026-12-16 10:00", "done")
	tl.st("A", "2026-12-28 10:00", "started")

	tl.st("B", "2026-12-15 10:00", "started")
	tl.st("B", "2026-12-18 12:00", "awaiting_confirmation")
	tl.st("B", "2026-12-20 08:00", "done")

	tl.st("C", "2026-12-17 10:00", "awaiting_confirmation")
	tl.st("C", "2026-12-19 10:00", "started")
	tl.st("C", "2026-12-22 15:00", "done")

	tl.st("D", "2026-12-19 11:00", "cancelled")

	tl.st("E", "2026-12-10 09:00", "unstarted")
	tl.in("E", "2026-12-16 14:00", pts(1))
	tl.out("E", "2026-12-21 09:00", pts(1))

	tl.in("F", "2026-12-17 10:00", pts(5))
	tl.st("F", "2026-12-24 12:00", "done")
	tl.out("F", "2026-12-29 10:00", pts(5))

	tl.removed("G", "2026-12-18 16:00", pts(3))

	tl.st("H", "2026-12-20 10:00", "done")
	tl.st("H", "2026-12-25 10:00", "done") // status reassign: done → done

	tl.deleted[tl.item("I")] = wibT("2026-12-23 10:00")

	tl.st("J", "2026-12-12 09:00", "backlog")
	tl.st("J", "2026-12-15 11:00", "unstarted")
	tl.in("J", "2026-12-15 11:00", pts(3))
	tl.st("J", "2026-12-26 10:00", "done")

	tl.st("K", "2026-12-20 23:59", "done")
	tl.st("K", "2026-12-28 09:00", "started")

	tl.st("L", "2026-12-21 00:01", "done")

	now := time.Date(2027, 1, 5, 0, 0, 0, 0, time.UTC)
	dates := []string{"2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20",
		"2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27"}
	table := func(scope, remaining []int, ideal []float64) []wantDay {
		out := make([]wantDay, len(dates))
		for i, d := range dates {
			out[i] = wantDay{d, ip(scope[i]), ip(remaining[i]), ideal[i]}
		}
		return out
	}

	b := cycles.Compute(tl.input("2026-12-14", "2026-12-27", now, "count"))
	requireDays(t, table(
		[]int{10, 11, 12, 12, 11, 11, 11, 10, 10, 9, 9, 9, 9, 9},
		[]int{10, 11, 11, 11, 10, 9, 6, 4, 3, 2, 1, 1, 0, 0},
		[]float64{10, 9.2308, 8.4615, 7.6923, 6.9231, 6.1538, 5.3846, 4.6154, 3.8462, 3.0769, 2.3077, 1.5385, 0.7692, 0},
	), b.Days, "count")
	assert.Equal(t, cycles.Current{Scope: 9, Remaining: 0, Done: 9}, b.Current)

	b = cycles.Compute(tl.input("2026-12-14", "2026-12-27", now, "points"))
	requireDays(t, table(
		[]int{32, 35, 36, 39, 36, 36, 36, 35, 35, 35, 35, 35, 35, 35},
		[]int{32, 35, 33, 36, 33, 25, 14, 10, 8, 8, 3, 3, 0, 0},
		[]float64{32, 29.5385, 27.0769, 24.6154, 22.1538, 19.6923, 17.2308, 14.7692, 12.3077, 9.8462, 7.3846, 4.9231, 2.4615, 0},
	), b.Days, "points")
	assert.Equal(t, cycles.Current{Scope: 35, Remaining: 0, Done: 35}, b.Current)

	assert.Equal(t, "points", cycles.Compute(tl.input("2026-12-14", "2026-12-27", now, "")).Metric)
}

func TestBurndownFutureDaysNull(t *testing.T) {
	tl := newTimeline()
	tl.in("A", "2026-12-14 09:00", pts(3))
	tl.st("A", "2026-12-14 09:00", "unstarted")
	tl.in("B", "2026-12-17 08:00", pts(1)) // added today, before now
	tl.st("B", "2026-12-17 08:00", "done")
	now := wibT("2026-12-17 12:00")
	b := cycles.Compute(tl.input("2026-12-14", "2026-12-20", now, "points"))
	// 7 days; ideal = 3 × (6 − i) / 6.
	requireDays(t, []wantDay{
		{"2026-12-14", ip(3), ip(3), 3},
		{"2026-12-15", ip(3), ip(3), 2.5},
		{"2026-12-16", ip(3), ip(3), 2},
		{"2026-12-17", ip(4), ip(3), 1.5}, // today: read at now
		{"2026-12-18", nil, nil, 1},
		{"2026-12-19", nil, nil, 0.5},
		{"2026-12-20", nil, nil, 0},
	}, b.Days, "future")
	assert.Equal(t, cycles.Current{Scope: 4, Remaining: 3, Done: 1}, b.Current, "current is now")

	// An upcoming cycle: every day null, the ideal starts from today's scope.
	b = cycles.Compute(tl.input("2026-12-21", "2026-12-22", now, "points"))
	requireDays(t, []wantDay{{"2026-12-21", nil, nil, 4}, {"2026-12-22", nil, nil, 0}}, b.Days, "upcoming")

	// A one-day cycle: ideal is [scope].
	b = cycles.Compute(tl.input("2026-12-17", "2026-12-17", now, "count"))
	requireDays(t, []wantDay{{"2026-12-17", ip(2), ip(1), 2}}, b.Days, "one day")
}

func TestBurndownCurrentOfEndedCycleIsLastDay(t *testing.T) {
	tl := twoDays()
	tl.in("C", "2026-12-14 09:00", pts(2))
	tl.st("C", "2026-12-14 09:00", "unstarted")
	tl.st("C", "2026-12-16 10:00", "done")      // after the end (15 Des)
	tl.out("A", "2026-12-16 11:00", pts(3))     // taken out after the end
	tl.removed("B", "2026-12-16 12:00", pts(5)) // deleted after the end
	b := cycles.Compute(tl.input("2026-12-14", "2026-12-15", wibT("2026-12-20 12:00"), "points"))
	requireDays(t, []wantDay{{"2026-12-14", ip(10), ip(7), 10}, {"2026-12-15", ip(10), ip(2), 0}}, b.Days, "ended")
	assert.Equal(t, cycles.Current{Scope: 10, Remaining: 2, Done: 8}, b.Current)
}

func TestBurndownDefaultMetric(t *testing.T) {
	tl := newTimeline()
	tl.in("A", "2026-12-14 09:00", nil)
	tl.st("A", "2026-12-14 09:00", "unstarted")
	now := wibT("2026-12-15 12:00")
	b := cycles.Compute(tl.input("2026-12-14", "2026-12-20", now, ""))
	assert.Equal(t, "count", b.Metric, "no in-scope item has points")
	assert.Equal(t, cycles.Current{Scope: 1, Remaining: 1}, b.Current)

	// An item with points that left the cycle does not count.
	tl.in("B", "2026-12-14 09:00", pts(5))
	tl.out("B", "2026-12-15 08:00", pts(5))
	assert.Equal(t, "count", cycles.Compute(tl.input("2026-12-14", "2026-12-20", now, "")).Metric)

	// A zero estimate is points.
	tl.in("C", "2026-12-15 09:00", pts(0))
	b = cycles.Compute(tl.input("2026-12-14", "2026-12-20", now, ""))
	assert.Equal(t, "points", b.Metric)
	assert.Equal(t, cycles.Current{Scope: 0, Remaining: 0}, b.Current)
	assert.Equal(t, "count", cycles.Compute(tl.input("2026-12-14", "2026-12-20", now, "count")).Metric, "explicit metric wins")
}

// Rows written by one transaction share their at; the UUIDv7 id orders them.
func TestBurndownSameAtOrderedByID(t *testing.T) {
	tl := newTimeline()
	tl.st("A", "2026-12-14 09:00", "unstarted")
	tl.in("A", "2026-12-14 09:00", pts(3))
	tl.out("A", "2026-12-14 09:00", pts(3)) // same at, larger id: the last state
	tl.st("B", "2026-12-14 09:00", "unstarted")
	tl.in("B", "2026-12-14 09:00", pts(2))
	tl.st("B", "2026-12-14 10:00", "done")
	tl.st("B", "2026-12-14 10:00", "started") // same at, larger id: not finished
	// Input order must not matter.
	tl.scope[0], tl.scope[1] = tl.scope[1], tl.scope[0]
	tl.status[2], tl.status[3] = tl.status[3], tl.status[2]
	b := cycles.Compute(tl.input("2026-12-14", "2026-12-14", wibT("2026-12-15 12:00"), "points"))
	assert.Equal(t, cycles.Current{Scope: 2, Remaining: 2}, b.Current)
}
