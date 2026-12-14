package analytics

import (
	"bytes"
	"sort"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/cycles"
	"pmapp/internal/filter"
	"pmapp/internal/items"
	"pmapp/internal/projects"
	"pmapp/internal/wib"
)

// CategoryOrder is the order of the status categories in by_category (the
// board's order, web CATEGORY_ORDER).
var CategoryOrder = []string{"backlog", "unstarted", "started", "review", "awaiting_confirmation", "done", "cancelled"}

// UnassignedName is the name of the by_assignee row of items without an
// assignee.
const UnassignedName = "Tanpa penerima"

// StatusInfo is one status of the project.
type StatusInfo struct {
	ID       uuid.UUID
	Name     string
	Category string
}

// LabelInfo is one label of the project.
type LabelInfo struct {
	ID    uuid.UUID
	Name  string
	Color string
}

// HistoryRow is one non-reassign item_status_history row reduced to the
// category the item entered.
type HistoryRow struct {
	ID, ItemID uuid.UUID
	Category   string
	At         time.Time
}

// Input is everything Compute reads.
//   - Items: the analytics item set (not deleted, not intake; archived
//     included), as items.LoadProjectForAnalytics returns it.
//   - Statuses (in project order) and Labels of the project; Users maps
//     every assignee to their name (former members and deactivated users
//     included).
//   - History: the items' non-reassign rows with At before Range.End(), or
//     only those the G11 rule needs (ListAnalyticsHistory): each row into done
//     or cancelled in the range and the row just before it, wherever that
//     lies. A row before Range.From is only ever a predecessor. Rows of items
//     not in Items are ignored.
//   - Today: the WIB date (overdue). Spec and Ctx: the filter and what
//     filter.Match needs.
type Input struct {
	Items    []items.DTO
	Statuses []StatusInfo
	Labels   []LabelInfo
	Modules  []ModuleInfo // by name; only progress reads them
	Users    map[uuid.UUID]string
	History  []HistoryRow
	Range    Range
	Today    time.Time
	Spec     filter.Spec
	Ctx      filter.Ctx
}

// Totals is the "totals" object: open and overdue now, created, done and
// cancelled in the range.
type Totals struct {
	Open      int `json:"open"`
	Overdue   int `json:"overdue"`
	Created   int `json:"created"`
	Done      int `json:"done"`
	Cancelled int `json:"cancelled"`
}

// CategoryCount is one by_category row.
type CategoryCount struct {
	Category string `json:"category"`
	Count    int    `json:"count"`
}

// StatusCount is one by_status row.
type StatusCount struct {
	StatusID uuid.UUID `json:"status_id"`
	Name     string    `json:"name"`
	Category string    `json:"category"`
	Count    int       `json:"count"`
}

// AssigneeCount is one by_assignee row; UserID is null for the items
// without an assignee ("Tanpa penerima").
type AssigneeCount struct {
	UserID     *uuid.UUID `json:"user_id"`
	Name       string     `json:"name"`
	Open       int        `json:"open"`
	OpenPoints int        `json:"open_points"`
	Done       int        `json:"done"`
}

// LabelCount is one by_label row.
type LabelCount struct {
	LabelID uuid.UUID `json:"label_id"`
	Name    string    `json:"name"`
	Color   string    `json:"color"`
	Open    int       `json:"open"`
}

// SeriesPoint is one bucket of created_vs_done.
type SeriesPoint struct {
	Start     string `json:"start"`
	Created   int    `json:"created"`
	Done      int    `json:"done"`
	Cancelled int    `json:"cancelled"`
}

// Report is the body of GET /api/projects/{id}/analytics (spec §5.5).
type Report struct {
	Range         RangeOut        `json:"range"`
	GeneratedAt   string          `json:"generated_at"`
	Totals        Totals          `json:"totals"`
	ByCategory    []CategoryCount `json:"by_category"`
	ByStatus      []StatusCount   `json:"by_status"`
	ByAssignee    []AssigneeCount `json:"by_assignee"`
	ByLabel       []LabelCount    `json:"by_label"`
	CreatedVsDone []SeriesPoint   `json:"created_vs_done"`
	Velocity      cycles.Velocity `json:"velocity"`
	Progress      Progress        `json:"progress"`
}

// Compute aggregates the project analytics of in (spec §5.5), a pure
// function. GeneratedAt and Velocity are left for the caller (Velocity is
// the empty answer: count, no cycles, no average).
//
//   - Filter (R6): Match on a copy of each item with ArchivedAt = nil and
//     the spec's intake_states cleared; an item that fails is left out of
//     every number.
//   - Current (G15): open, overdue, by_category, by_status, by_assignee's
//     open/open_points and by_label read the items on the board (not
//     archived). Open = category not done/cancelled; overdue = open and due
//     date before Today (WIB).
//   - Historical: created = created_at in the range, by bucket; done (G11) =
//     rows into done whose predecessor (the previous non-reassign row of the
//     item, the one before the range included) is not done or does not
//     exist; cancelled likewise. Archived items count. by_assignee's done is
//     the same count over the items now assigned to the user (or to nobody).
//   - Rows: by_category in CategoryOrder, by_status in Statuses order,
//     by_assignee by open DESC, name, user id (the unassigned row last on a
//     tie), by_label by open DESC, name, id; rows with nothing to show are
//     left out. created_vs_done has every bucket of the range.
func Compute(in Input) Report {
	spec := in.Spec
	spec.Filters.IntakeStates = nil
	buckets := Buckets(in.Range)
	out := Report{
		Range:         in.Range.Out(),
		ByCategory:    []CategoryCount{},
		ByStatus:      []StatusCount{},
		ByAssignee:    []AssigneeCount{},
		ByLabel:       []LabelCount{},
		CreatedVsDone: make([]SeriesPoint, len(buckets)),
		Velocity:      cycles.Velocity{Metric: cycles.MetricCount, Cycles: []cycles.VelocityCycle{}},
	}
	for i, b := range buckets {
		out.CreatedVsDone[i].Start = b.StartDate
	}
	category := make(map[uuid.UUID]string, len(in.Statuses))
	for _, s := range in.Statuses {
		category[s.ID] = s.Category
	}
	out.Progress = progressOf(in.Items, category, in.Modules)
	today := wib.Format(in.Today)

	kept := make(map[uuid.UUID]*items.DTO, len(in.Items))
	byStatus := map[uuid.UUID]int{}
	byCategory := map[string]int{}
	assignees := map[uuid.UUID]*AssigneeCount{} // uuid.Nil: unassigned
	assignee := func(id uuid.UUID) *AssigneeCount {
		a := assignees[id]
		if a == nil {
			a = &AssigneeCount{Name: UnassignedName}
			if id != uuid.Nil {
				a.UserID, a.Name = &id, in.Users[id]
			}
			assignees[id] = a
		}
		return a
	}
	ownersOf := func(it *items.DTO) []uuid.UUID {
		if len(it.AssigneeIDs) == 0 {
			return []uuid.UUID{uuid.Nil}
		}
		return it.AssigneeIDs
	}
	labelOpen := map[uuid.UUID]int{}

	for i := range in.Items {
		it := &in.Items[i]
		probe := *it
		probe.ArchivedAt = nil
		if !filter.Match(probe, spec, in.Ctx) {
			continue
		}
		kept[it.ID] = it
		if j := BucketIndex(in.Range, it.CreatedAt); j >= 0 {
			out.CreatedVsDone[j].Created++
			out.Totals.Created++
		}
		if it.ArchivedAt != nil {
			continue
		}
		cat := category[it.StatusID]
		if cat != "" {
			byStatus[it.StatusID]++
			byCategory[cat]++
		}
		if projects.IsClosedCategory(cat) {
			continue
		}
		out.Totals.Open++
		if it.DueDate != nil && *it.DueDate < today {
			out.Totals.Overdue++
		}
		points := 0
		if it.EstimatePoints != nil {
			points = int(*it.EstimatePoints)
		}
		for _, u := range ownersOf(it) {
			a := assignee(u)
			a.Open++
			a.OpenPoints += points
		}
		for _, l := range it.LabelIDs {
			labelOpen[l]++
		}
	}

	// G11: LAG over each kept item's rows in (at, id) order.
	rows := make([]HistoryRow, 0, len(in.History))
	for _, r := range in.History {
		if kept[r.ItemID] != nil {
			rows = append(rows, r)
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		if a.ItemID != b.ItemID {
			return bytes.Compare(a.ItemID[:], b.ItemID[:]) < 0
		}
		if !a.At.Equal(b.At) {
			return a.At.Before(b.At)
		}
		return bytes.Compare(a.ID[:], b.ID[:]) < 0
	})
	prev := make(map[uuid.UUID]string, len(rows))
	for _, r := range rows {
		before := prev[r.ItemID]
		prev[r.ItemID] = r.Category
		if r.Category == before || (r.Category != "done" && r.Category != "cancelled") {
			continue
		}
		j := BucketIndex(in.Range, r.At)
		if j < 0 {
			continue // before the range: only a predecessor
		}
		if r.Category == "done" {
			out.CreatedVsDone[j].Done++
			out.Totals.Done++
			for _, u := range ownersOf(kept[r.ItemID]) {
				assignee(u).Done++
			}
		} else {
			out.CreatedVsDone[j].Cancelled++
			out.Totals.Cancelled++
		}
	}

	for _, c := range CategoryOrder {
		if n := byCategory[c]; n > 0 {
			out.ByCategory = append(out.ByCategory, CategoryCount{Category: c, Count: n})
		}
	}
	for _, s := range in.Statuses {
		if n := byStatus[s.ID]; n > 0 {
			out.ByStatus = append(out.ByStatus, StatusCount{StatusID: s.ID, Name: s.Name, Category: s.Category, Count: n})
		}
	}
	for _, a := range assignees {
		if a.Open > 0 || a.Done > 0 {
			out.ByAssignee = append(out.ByAssignee, *a)
		}
	}
	sort.Slice(out.ByAssignee, func(i, j int) bool {
		a, b := out.ByAssignee[i], out.ByAssignee[j]
		if a.Open != b.Open {
			return a.Open > b.Open
		}
		if a.Name != b.Name {
			return a.Name < b.Name
		}
		if (a.UserID == nil) != (b.UserID == nil) {
			return b.UserID == nil
		}
		return a.UserID != nil && bytes.Compare(a.UserID[:], b.UserID[:]) < 0
	})
	for _, l := range in.Labels {
		if n := labelOpen[l.ID]; n > 0 {
			out.ByLabel = append(out.ByLabel, LabelCount{LabelID: l.ID, Name: l.Name, Color: l.Color, Open: n})
		}
	}
	sort.SliceStable(out.ByLabel, func(i, j int) bool {
		a, b := out.ByLabel[i], out.ByLabel[j]
		if a.Open != b.Open {
			return a.Open > b.Open
		}
		if a.Name != b.Name {
			return a.Name < b.Name
		}
		return bytes.Compare(a.LabelID[:], b.LabelID[:]) < 0
	})
	return out
}
