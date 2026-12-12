package cycles_test

import (
	"context"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/cycles"
	"pmapp/internal/db/dbq"
	"pmapp/internal/wib"
)

// --- pure: VelocityOf ---

// Committed is the scope at the end of day one, the burndown's ideal start:
// an item added on day 2 and an item removed on day 1 are not committed, an
// item that joined before the start is.
func TestVelocityCommittedIsScopeAtEndOfDayOne(t *testing.T) {
	tl := newTimeline()
	tl.in("early", "2026-12-13 15:00", pts(2)) // before the start
	tl.in("A", "2026-12-14 09:00", pts(3))
	tl.in("late", "2026-12-15 09:00", pts(5))      // day 2
	tl.in("gone", "2026-12-14 09:00", pts(8))      // removed on day 1
	tl.removed("gone", "2026-12-14 15:00", pts(8)) // …
	tl.in("left", "2026-12-14 09:00", pts(13))     // taken out on day 1
	tl.out("left", "2026-12-14 20:00", pts(13))
	for _, n := range []string{"early", "A", "late", "gone", "left"} {
		tl.st(n, "2026-12-13 15:00", "unstarted")
	}
	tl.st("A", "2026-12-15 10:00", "done")
	tl.st("late", "2026-12-16 10:00", "done")
	in := tl.input("2026-12-14", "2026-12-16", wibT("2026-12-20 12:00"), "")

	v := cycles.VelocityOf(in)
	assert.Equal(t, cycles.VelocityParts{CommittedCount: 2, CommittedPoints: 5, CompletedCount: 2, CompletedPoints: 8, AnyPoints: true}, v)
	// The same number as the burndown's ideal line start, in both metrics.
	in.Metric = cycles.MetricPoints
	assert.InDelta(t, float64(v.CommittedPoints), cycles.Compute(in).Days[0].Ideal, 0.0001)
	in.Metric = cycles.MetricCount
	assert.InDelta(t, float64(v.CommittedCount), cycles.Compute(in).Days[0].Ideal, 0.0001)
}

// Completed counts done only (G12): cancelled work is finished for the
// burndown but not completed for velocity.
func TestVelocityCancelledNotCompleted(t *testing.T) {
	tl := newTimeline()
	for i, cat := range []string{"done", "done", "done", "cancelled"} {
		n := fmt.Sprintf("T%d", i)
		tl.in(n, "2026-12-14 09:00", nil)
		tl.st(n, "2026-12-14 09:00", "unstarted")
		tl.st(n, "2026-12-15 11:00", cat)
	}
	in := tl.input("2026-12-14", "2026-12-15", wibT("2026-12-20 12:00"), "")
	v := cycles.VelocityOf(in)
	assert.Equal(t, cycles.VelocityParts{CommittedCount: 4, CompletedCount: 3}, v)
	assert.Equal(t, 4, cycles.Compute(in).Current.Done, "the burndown still counts cancelled as finished")

	// Done after the last day is not completed either.
	tl.in("after", "2026-12-14 09:00", nil)
	tl.st("after", "2026-12-14 09:00", "unstarted")
	tl.st("after", "2026-12-16 09:00", "done")
	v = cycles.VelocityOf(tl.input("2026-12-14", "2026-12-15", wibT("2026-12-20 12:00"), ""))
	assert.Equal(t, cycles.VelocityParts{CommittedCount: 5, CompletedCount: 3}, v)
}

// --- LoadVelocity over the database ---

// velNow is the clock of the LoadVelocity tests: 15 Des 2026 10:00 WIB.
var velNow = wibT("2026-12-15 10:00")

// weekCycle inserts the k-th weekly cycle of pid (k = 0 starts 1 Okt 2026),
// seven days long, so cycles never overlap.
func (e *env) weekCycle(pid uuid.UUID, k int) cycles.Cycle {
	e.t.Helper()
	start := date("2026-10-01").AddDate(0, 0, 7*k)
	return e.cycleDates(pid, fmt.Sprintf("Sprint %d", k+1), start.Format(time.DateOnly), start.AddDate(0, 0, 6).Format(time.DateOnly))
}

func (e *env) cycleDates(pid uuid.UUID, name, start, end string) cycles.Cycle {
	e.t.Helper()
	c := cycles.Cycle{ID: uuid.Must(uuid.NewV7()), ProjectID: pid, Name: name, StartDate: start, EndDate: end, Version: 1}
	e.exec(`INSERT INTO cycles (id, project_id, name, start_date, end_date, created_by)
		VALUES ($1, $2, $3, $4, $5, (SELECT id FROM users WHERE email = 'a@x.test'))`, c.ID, pid, name, start, end)
	return c
}

// velItem creates an item of e.pid whose whole history is: in cycle c with
// points p at 09:00 WIB of c's first day, unstarted then, and in category at
// 12:00 WIB of that day (unless category is unstarted).
func (e *env) velItem(c cycles.Cycle, p *int16, category string) uuid.UUID {
	e.t.Helper()
	id := e.item("V", nil).ID
	e.exec(`DELETE FROM item_scope_history WHERE item_id = $1`, id)
	e.exec(`DELETE FROM item_status_history WHERE item_id = $1`, id)
	day := date(c.StartDate)
	in := wib.DayStart(day).Add(9 * time.Hour)
	e.exec(`INSERT INTO item_scope_history (id, project_id, item_id, cycle_id, estimate_points, source, at)
		VALUES ($1, $2, $3, $4, $5, 'patch', $6)`, uuid.Must(uuid.NewV7()), e.pid, id, c.ID, p, in)
	e.statusRow(id, "unstarted", in)
	if category != "unstarted" {
		e.statusRow(id, category, wib.DayStart(day).Add(12*time.Hour))
	}
	return id
}

func (e *env) velocity(pid uuid.UUID, now time.Time, cache *cycles.ProgressCache) cycles.Velocity {
	e.t.Helper()
	v, err := cycles.LoadVelocity(context.Background(), dbq.New(e.pool), pid, now, cache)
	require.NoError(e.t, err)
	return v
}

func names(v cycles.Velocity) []string {
	out := []string{}
	for _, c := range v.Cycles {
		out = append(out, c.Name)
	}
	return out
}

// One estimated item in one of the six cycles puts all six in points;
// unestimated items then weigh 0.
func TestVelocityMetricChosenOnceForSix(t *testing.T) {
	e := newEnv(t)
	cs := make([]cycles.Cycle, 6)
	for k := range cs {
		cs[k] = e.weekCycle(e.pid, k)
		e.velItem(cs[k], nil, "done")
	}
	v := e.velocity(e.pid, velNow, nil)
	assert.Equal(t, cycles.MetricCount, v.Metric)
	for _, c := range v.Cycles {
		assert.Equal(t, 1, c.Committed, c.Name)
		assert.Equal(t, 1, c.Completed, c.Name)
	}

	e.velItem(cs[2], pts(5), "done")
	v = e.velocity(e.pid, velNow, nil)
	assert.Equal(t, cycles.MetricPoints, v.Metric)
	require.Len(t, v.Cycles, 6)
	for k, c := range v.Cycles {
		want := 0
		if k == 2 {
			want = 5
		}
		assert.Equal(t, want, c.Committed, c.Name)
		assert.Equal(t, want, c.Completed, c.Name)
	}
}

// Only the six latest ended cycles (end date before today, WIB), oldest
// first; a cycle ending today is still running.
func TestVelocityLastSixEndedOnly(t *testing.T) {
	e := newEnv(t)
	for k := 7; k >= 0; k-- { // inserted newest first: the order comes from the dates
		e.velItem(e.weekCycle(e.pid, k), nil, "done")
	}
	running := e.cycleDates(e.pid, "Berjalan", "2026-12-09", "2026-12-15")
	e.velItem(running, nil, "done")

	v := e.velocity(e.pid, velNow, nil)
	assert.Equal(t, []string{"Sprint 3", "Sprint 4", "Sprint 5", "Sprint 6", "Sprint 7", "Sprint 8"}, names(v))
	first := v.Cycles[0]
	assert.Equal(t, "2026-10-15", first.StartDate)
	assert.Equal(t, "2026-10-21", first.EndDate)
	assert.NotEqual(t, uuid.Nil, first.ID)

	// Tomorrow the running cycle has ended and the oldest drops out.
	v = e.velocity(e.pid, velNow.Add(24*time.Hour), nil)
	assert.Equal(t, []string{"Sprint 4", "Sprint 5", "Sprint 6", "Sprint 7", "Sprint 8", "Berjalan"}, names(v))
}

// average_last_3 is the mean completed of the last three ended cycles,
// rounded to one decimal; with fewer, of those; with none, null.
func TestVelocityAverageLast3(t *testing.T) {
	e := newEnv(t)
	for k, p := range []int16{99, 10, 20, 25} {
		e.velItem(e.weekCycle(e.pid, k), pts(p), "done")
	}
	v := e.velocity(e.pid, velNow, nil)
	require.NotNil(t, v.AverageLast3)
	assert.InDelta(t, 18.3, *v.AverageLast3, 1e-9)

	one := e.project(e.c, "ONE", false)
	oc := e.weekCycle(one, 0)
	single := e.velocity(one, velNow, nil)
	require.Len(t, single.Cycles, 1)
	require.NotNil(t, single.AverageLast3)
	assert.Equal(t, 0.0, *single.AverageLast3)
	pid := e.pid
	e.pid = one // velItem writes into e.pid
	e.velItem(oc, pts(7), "done")
	e.pid = pid
	single = e.velocity(one, velNow, nil)
	require.NotNil(t, single.AverageLast3)
	assert.Equal(t, 7.0, *single.AverageLast3)

	none := e.project(e.c, "NON", false)
	e.cycleDates(none, "Berjalan", "2026-12-09", "2026-12-20")
	empty := e.velocity(none, velNow, nil)
	assert.Nil(t, empty.AverageLast3)
	b, err := json.Marshal(empty)
	require.NoError(t, err)
	assert.JSONEq(t, `{"metric":"count","cycles":[],"average_last_3":null}`, string(b))
}

// A second LoadVelocity takes ended cycles from the cache: a history row
// written since does not change them; a new version (dates patched) does.
func TestVelocityUsesCacheForEndedCycles(t *testing.T) {
	e := newEnv(t)
	var cs []cycles.Cycle
	var open []uuid.UUID
	for k := range 7 {
		c := e.weekCycle(e.pid, k)
		cs = append(cs, c)
		open = append(open, e.velItem(c, nil, "unstarted"))
	}
	cache := &cycles.ProgressCache{}
	first := e.velocity(e.pid, velNow, cache)
	require.Len(t, first.Cycles, 6)
	assert.Equal(t, 6, cycles.VelocityCacheLen(cache), "the six ended cycles are cached")
	assert.Zero(t, cycles.ProgressCacheLen(cache), "progress entries are separate")

	// History written since, inside the ended cycles (as a backdated or late
	// write would look), is not read again.
	for k, id := range open {
		e.statusRow(id, "done", wib.DayStart(date(cs[k].StartDate)).Add(15*time.Hour))
	}
	second := e.velocity(e.pid, velNow, cache)
	assert.Equal(t, first, second)
	fresh := e.velocity(e.pid, velNow, nil)
	for _, c := range fresh.Cycles {
		assert.Equal(t, 1, c.Completed, "without the cache the rows are read: %s", c.Name)
	}

	// A version bump is a new key.
	e.exec(`UPDATE cycles SET version = version + 1 WHERE id = $1`, cs[6].ID)
	third := e.velocity(e.pid, velNow, cache)
	assert.Equal(t, 1, third.Cycles[5].Completed)
	assert.Equal(t, 0, third.Cycles[4].Completed, "still cached")
	assert.Equal(t, 7, cycles.VelocityCacheLen(cache))
}

// An item with an estimate of 0 counts as estimated (as in the burndown's
// default metric): one in scope only at the end T sets AnyPoints, and that
// flips the six cycles to points even though every weight is 0.
func TestVelocityZeroEstimateAtEndIsPoints(t *testing.T) {
	tl := newTimeline()
	tl.in("A", "2026-12-14 09:00", nil)
	tl.st("A", "2026-12-14 09:00", "unstarted")
	tl.in("Z", "2026-12-15 09:00", pts(0)) // day 2: not at T(day 0)
	tl.st("Z", "2026-12-15 09:00", "unstarted")
	tl.st("Z", "2026-12-15 12:00", "done")
	v := cycles.VelocityOf(tl.input("2026-12-14", "2026-12-15", wibT("2026-12-20 12:00"), ""))
	assert.Equal(t, cycles.VelocityParts{CommittedCount: 1, CompletedCount: 1, AnyPoints: true}, v)

	e := newEnv(t)
	cs := make([]cycles.Cycle, 3)
	for k := range cs {
		cs[k] = e.weekCycle(e.pid, k)
		e.velItem(cs[k], nil, "done")
	}
	e.velItem(cs[1], pts(0), "done")
	got := e.velocity(e.pid, velNow, nil)
	assert.Equal(t, cycles.MetricPoints, got.Metric)
	for _, c := range got.Cycles {
		assert.Zero(t, c.Committed, c.Name)
		assert.Zero(t, c.Completed, c.Name)
	}
}

// TestVelocityStatusRowsAreEnough: the parts from each candidate's last
// status row before its cycle's T equal the parts from its whole history, for
// random histories: items carried over into the next cycle, rows sharing a
// timestamp, rows exactly at a cycle's T, deletions.
func TestVelocityStatusRowsAreEnough(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	q := dbq.New(e.pool)
	cs := make([]cycles.Cycle, 5)
	for k := range cs {
		cs[k] = e.weekCycle(e.pid, k)
	}
	rnd := rand.New(rand.NewPCG(3, 9))
	cats := []string{"unstarted", "started", "review", "done", "cancelled"}
	for range 80 {
		id := e.item("R", nil).ID
		e.exec(`DELETE FROM item_scope_history WHERE item_id = $1`, id)
		e.exec(`DELETE FROM item_status_history WHERE item_id = $1`, id)
		k := rnd.IntN(len(cs))
		scope := func(c cycles.Cycle, at time.Time) {
			var p *int16
			if rnd.IntN(2) == 0 {
				p = pts(int16(rnd.IntN(6)))
			}
			e.exec(`INSERT INTO item_scope_history (id, project_id, item_id, cycle_id, estimate_points, removed, source, at)
				VALUES ($1, $2, $3, $4, $5, $6, 'patch', $7)`, uuid.Must(uuid.NewV7()), e.pid, id, c.ID, p, rnd.IntN(10) == 0, at)
		}
		start := wib.DayStart(date(cs[k].StartDate))
		scope(cs[k], start.Add(time.Duration(rnd.IntN(48))*time.Hour))
		if k+1 < len(cs) && rnd.IntN(3) == 0 {
			scope(cs[k+1], wib.DayStart(date(cs[k+1].StartDate)))
		}
		for range 1 + rnd.IntN(5) {
			at := start.Add(time.Duration(rnd.IntN(16*24)) * time.Hour)
			if rnd.IntN(4) == 0 {
				at = wib.DayStart(date(cs[k].EndDate).AddDate(0, 0, 1)) // exactly the cycle's T: not before it
			}
			e.statusRow(id, cats[rnd.IntN(len(cats))], at)
			if rnd.IntN(3) == 0 {
				e.statusRow(id, cats[rnd.IntN(len(cats))], at) // same timestamp: the id decides
			}
		}
		if rnd.IntN(8) == 0 {
			e.exec(`UPDATE work_items SET deleted_at = $2 WHERE id = $1`, id, start.Add(time.Duration(rnd.IntN(14*24))*time.Hour))
		}
	}
	want, full, err := cycles.VelocityPartsForTest(ctx, q, cs, velNow, true)
	require.NoError(t, err)
	got, thin, err := cycles.VelocityPartsForTest(ctx, q, cs, velNow, false)
	require.NoError(t, err)
	assert.Equal(t, want, got)
	assert.Less(t, thin, full, "most status rows are not read")
	any := cycles.VelocityParts{}
	for _, p := range want {
		any.CompletedCount += p.CompletedCount
		any.CommittedCount += p.CommittedCount
	}
	assert.Positive(t, any.CompletedCount)
	assert.Positive(t, any.CommittedCount)
}
