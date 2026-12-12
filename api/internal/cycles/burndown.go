package cycles

import (
	"bytes"
	"sort"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/wib"
)

// Burndown metrics (spec §5.7).
const (
	MetricPoints = "points" // weight = COALESCE(estimate_points, 0)
	MetricCount  = "count"  // weight = 1
)

// ScopeRow is one item_scope_history row: the item's full scope state after
// a change.
type ScopeRow struct {
	ID, ItemID uuid.UUID
	CycleID    *uuid.UUID
	Points     *int16
	Removed    bool
	At         time.Time
}

// StatusRow is one item_status_history row reduced to the category the
// item entered.
type StatusRow struct {
	ID, ItemID uuid.UUID
	Category   string
	At         time.Time
}

// BurndownInput is everything Compute reads. CycleID is the cycle whose
// burndown is computed (the brief's struct plus this field: "in scope" means
// cycle_id = this cycle). Start and End are the cycle's WIB calendar dates
// (only their year, month and day are read). Scope and Status may hold rows
// of any items in any order; DeletedAt holds the deleted_at of soft-deleted
// candidate items.
type BurndownInput struct {
	CycleID    uuid.UUID
	Start, End time.Time
	Now        time.Time
	Metric     string // MetricPoints, MetricCount, or "" for the default
	Scope      []ScopeRow
	Status     []StatusRow
	DeletedAt  map[uuid.UUID]time.Time
}

// Day is one WIB day of the chart. Scope and Remaining are null for days
// after today; Ideal is always set.
type Day struct {
	Date      string  `json:"date"`
	Scope     *int    `json:"scope"`
	Remaining *int    `json:"remaining"`
	Ideal     float64 `json:"ideal"`
}

// Current is the state at min(now, end of the last day): for an ended cycle
// the state at the end of its last day, never today's.
type Current struct {
	Scope     int `json:"scope"`
	Remaining int `json:"remaining"`
	Done      int `json:"done"`
}

// Burndown is the GET /api/cycles/{id}/burndown answer.
type Burndown struct {
	Metric  string  `json:"metric"`
	Days    []Day   `json:"days"`
	Current Current `json:"current"`
}

// finished reports whether a category counts as finished in the burndown:
// done and cancelled. awaiting_confirmation is NOT finished (spec §5.7
// ruling: the work is finished when the requester agrees).
func finished(category string) bool { return category == "done" || category == "cancelled" }

func before(aAt time.Time, aID uuid.UUID, bAt time.Time, bID uuid.UUID) bool {
	if !aAt.Equal(bAt) {
		return aAt.Before(bAt)
	}
	return bytes.Compare(aID[:], bID[:]) < 0
}

// itemHistory is one candidate item's rows, each ordered by (at, id).
type itemHistory struct {
	scope   []ScopeRow
	status  []StatusRow
	deleted *time.Time
}

// scopeAt is the item's last scope row with at < t, or nil.
func (h *itemHistory) scopeAt(t time.Time) *ScopeRow {
	var last *ScopeRow
	for i := range h.scope {
		if !h.scope[i].At.Before(t) {
			break
		}
		last = &h.scope[i]
	}
	return last
}

// categoryAt is the category of the item's last status row with at < t, or
// "" when there is none.
func (h *itemHistory) categoryAt(t time.Time) string {
	c := ""
	for _, r := range h.status {
		if !r.At.Before(t) {
			break
		}
		c = r.Category
	}
	return c
}

// measure is the state of a cycle's scope at one T.
type measure struct {
	scope, remaining int
	done             int  // weight of the in-scope items in category done (velocity; cancelled is not done)
	anyPoints        bool // an in-scope item has an estimate (0 included)
}

// candidates is the history of every candidate of a cycle (items with a
// scope row in it), each item's rows ordered by (at, id).
type candidates struct {
	cycleID uuid.UUID
	hist    map[uuid.UUID]*itemHistory
}

func newCandidates(in BurndownInput) candidates {
	hist := map[uuid.UUID]*itemHistory{}
	for _, r := range in.Scope {
		if r.CycleID != nil && *r.CycleID == in.CycleID && hist[r.ItemID] == nil {
			hist[r.ItemID] = &itemHistory{}
		}
	}
	for _, r := range in.Scope {
		if h := hist[r.ItemID]; h != nil {
			h.scope = append(h.scope, r)
		}
	}
	for _, r := range in.Status {
		if h := hist[r.ItemID]; h != nil {
			h.status = append(h.status, r)
		}
	}
	for id, h := range hist {
		sort.Slice(h.scope, func(i, j int) bool {
			return before(h.scope[i].At, h.scope[i].ID, h.scope[j].At, h.scope[j].ID)
		})
		sort.Slice(h.status, func(i, j int) bool {
			return before(h.status[i].At, h.status[i].ID, h.status[j].At, h.status[j].ID)
		})
		if d, ok := in.DeletedAt[id]; ok {
			d := d
			h.deleted = &d
		}
	}
	return candidates{cycleID: in.CycleID, hist: hist}
}

// measureAt is the scope of the cycle at T in metric: the one measuring
// rule shared by Compute and VelocityOf.
func (c candidates) measureAt(t time.Time, metric string) measure {
	var m measure
	for _, h := range c.hist {
		s := h.scopeAt(t)
		if s == nil || s.CycleID == nil || *s.CycleID != c.cycleID || s.Removed {
			continue
		}
		if h.deleted != nil && h.deleted.Before(t) {
			continue
		}
		w := 1
		if metric == MetricPoints {
			w = 0
			if s.Points != nil {
				w = int(*s.Points)
			}
		}
		if s.Points != nil {
			m.anyPoints = true
		}
		m.scope += w
		cat := h.categoryAt(t)
		if !finished(cat) {
			m.remaining += w
		}
		if cat == "done" {
			m.done += w
		}
	}
	return m
}

// cycleDays is the day grid of a burndown: n WIB days from start.
type cycleDays struct {
	start time.Time
	n     int
	now   time.Time
}

func daysOf(in BurndownInput) cycleDays {
	start := calendarDate(in.Start)
	end := calendarDate(in.End)
	n := int(end.Sub(start).Hours()/24) + 1
	if n < 1 {
		n = 1
	}
	return cycleDays{start: start, n: n, now: in.Now}
}

// at is T(i): the end of day i (00:00 WIB of the next day), capped at now.
func (d cycleDays) at(i int) time.Time {
	t := wib.DayStart(d.start.AddDate(0, 0, i+1))
	if d.now.Before(t) {
		return d.now
	}
	return t
}

// Compute is the burndown of spec §5.7, a pure function of its input:
//   - days D = Start..End (WIB dates); T(d) = min(Now, 00:00 WIB of d+1);
//   - candidates = items with a scope row in CycleID;
//   - an item's scope state at T = its last scope row with at < T, ordered
//     (at, id); it is in scope when that row's cycle is CycleID, it is not
//     removed, and the item was not deleted before T (deleted_at NULL or
//     >= T: closes the window of a Fase 1.1 api deleting without a row);
//   - its category at T = the last status row with at < T, (at, id) order;
//     finished = done or cancelled. A category is a state read per day (ruling
//     F27), so a status reassign (done → done) never moves done-ness in time;
//   - scope(d) and remaining(d) sum the weight (1, or the estimate with null
//     as 0) of the in-scope and the in-scope unfinished items;
//   - ideal(i) = scope(day 0) × (n−1−i)/(n−1), n = 1 → [scope(day 0)];
//   - days after today (WIB) have scope and remaining null;
//   - current is read at min(Now, T(last day)); done = scope − remaining;
//   - the default metric is points when an in-scope item at current has an
//     estimate, else count.
func Compute(in BurndownInput) Burndown {
	c := newCandidates(in)
	grid := daysOf(in)
	start, n := grid.start, grid.n
	tCurrent := grid.at(n - 1)

	metric := in.Metric
	if metric != MetricPoints && metric != MetricCount {
		metric = MetricCount
		if c.measureAt(tCurrent, MetricCount).anyPoints {
			metric = MetricPoints
		}
	}

	today := wib.Today(in.Now).Format(time.DateOnly)
	scope0 := float64(c.measureAt(grid.at(0), metric).scope)
	days := make([]Day, n)
	for i := range days {
		d := start.AddDate(0, 0, i).Format(time.DateOnly)
		day := Day{Date: d, Ideal: scope0}
		if n > 1 {
			day.Ideal = scope0 * float64(n-1-i) / float64(n-1)
		}
		if d <= today {
			m := c.measureAt(grid.at(i), metric)
			s, r := m.scope, m.remaining
			day.Scope, day.Remaining = &s, &r
		}
		days[i] = day
	}
	cur := c.measureAt(tCurrent, metric)
	return Burndown{Metric: metric, Days: days,
		Current: Current{Scope: cur.scope, Remaining: cur.remaining, Done: cur.scope - cur.remaining}}
}

// calendarDate is t's year, month and day at UTC midnight (for date
// arithmetic; wib.DayStart turns a calendar date into its WIB instant).
func calendarDate(t time.Time) time.Time {
	y, m, d := t.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
}
