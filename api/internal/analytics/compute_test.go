package analytics_test

import (
	"bytes"
	"encoding/json"
	"os"
	"sort"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/analytics"
	"pmapp/internal/filter"
	"pmapp/internal/items"
	"pmapp/internal/wib"
)

// --- a pure fixture: statuses, items and a full status history ---

type pureRow struct {
	row      analytics.HistoryRow
	reassign bool
}

type pure struct {
	t        *testing.T
	project  uuid.UUID
	st       map[string]uuid.UUID // status name -> id (category names, plus "done2")
	statuses []analytics.StatusInfo
	items    []items.DTO
	rows     []pureRow
}

func newPure(t *testing.T) *pure {
	p := &pure{t: t, project: newID(), st: map[string]uuid.UUID{}}
	for _, c := range []string{"backlog", "unstarted", "started", "review", "awaiting_confirmation", "done", "done2", "cancelled"} {
		id := newID()
		cat := c
		if c == "done2" {
			cat = "done"
		}
		p.st[c] = id
		p.statuses = append(p.statuses, analytics.StatusInfo{ID: id, Name: c, Category: cat})
	}
	return p
}

func (p *pure) category(name string) string {
	if name == "done2" {
		return "done"
	}
	return name
}

// item adds an item in status st created at created; edit may change it.
func (p *pure) item(st string, created time.Time, edit ...func(*items.DTO)) uuid.UUID {
	d := items.DTO{ID: newID(), ProjectID: p.project, Number: int32(len(p.items) + 1), Key: "DEF-1", Type: "task",
		Title: "tugas", StatusID: p.st[st], Priority: "none", CreatedAt: created, UpdatedAt: created,
		AssigneeIDs: []uuid.UUID{}, LabelIDs: []uuid.UUID{}}
	for _, f := range edit {
		f(&d)
	}
	p.items = append(p.items, d)
	return d.ID
}

func (p *pure) hist(item uuid.UUID, st, source string, at time.Time) {
	p.rows = append(p.rows, pureRow{analytics.HistoryRow{ID: newID(), ItemID: item, Category: p.category(st), At: at}, source == "reassign"})
}

// split is what the two SQL queries return for r: the non-reassign rows in
// [From, End) and each item's last non-reassign row before From.
func (p *pure) split(r analytics.Range) (hist, pred []analytics.HistoryRow) {
	last := map[uuid.UUID]analytics.HistoryRow{}
	rows := append([]pureRow(nil), p.rows...)
	sort.SliceStable(rows, func(i, j int) bool {
		a, b := rows[i].row, rows[j].row
		if !a.At.Equal(b.At) {
			return a.At.Before(b.At)
		}
		return bytes.Compare(a.ID[:], b.ID[:]) < 0
	})
	for _, x := range rows {
		if x.reassign {
			continue
		}
		switch {
		case x.row.At.Before(r.From):
			last[x.row.ItemID] = x.row
		case x.row.At.Before(r.End()):
			hist = append(hist, x.row)
		}
	}
	for _, v := range last {
		pred = append(pred, v)
	}
	return hist, pred
}

func (p *pure) input(r analytics.Range, today time.Time, spec filter.Spec) analytics.Input {
	hist, pred := p.split(r)
	cat := map[uuid.UUID]string{}
	for _, s := range p.statuses {
		cat[s.ID] = s.Category
	}
	return analytics.Input{Items: p.items, Statuses: p.statuses, Users: map[uuid.UUID]string{},
		History: hist, Predecessors: pred, Range: r, Today: today, Spec: spec,
		Ctx: filter.Ctx{Today: today, Category: cat}}
}

func wibDate(s string) time.Time {
	d, err := wib.Parse(s)
	if err != nil {
		panic(err)
	}
	return d
}

func dayRange(from, to string) analytics.Range {
	return analytics.Range{From: wibDate(from), To: wibDate(to), Bucket: analytics.BucketDay}
}

var emptySpec = filter.Spec{V: 1}

func series(r analytics.Report) (done, cancelled map[string]int) {
	done, cancelled = map[string]int{}, map[string]int{}
	for _, b := range r.CreatedVsDone {
		if b.Done > 0 {
			done[b.Start] = b.Done
		}
		if b.Cancelled > 0 {
			cancelled[b.Start] = b.Cancelled
		}
	}
	return done, cancelled
}

// TestComputeDoneDefinitions: the G11 cases of TestOverviewDefinitions, from
// history rows and predecessors; cancelled by the same rule.
func TestComputeDoneDefinitions(t *testing.T) {
	p := newPure(t)
	fromT := wibDate("2026-12-01")
	toT := wibDate("2026-12-11")
	d := func(days int) time.Time { return fromT.Add(time.Duration(days) * 24 * time.Hour) }

	a := p.item("done", d(1))
	p.hist(a, "unstarted", "create", d(1))
	p.hist(a, "done", "move", d(2))
	b := p.item("done", d(-30))
	p.hist(b, "backlog", "create", d(-30))
	p.hist(b, "done", "move", d(1))
	p.hist(b, "started", "move", d(2))
	p.hist(b, "done", "move", d(3))
	c := p.item("done2", d(-30))
	p.hist(c, "started", "create", d(-30))
	p.hist(c, "done", "reassign", d(1))
	p.hist(c, "done", "move", d(2))
	p.hist(c, "done2", "reassign", d(3))
	k := p.item("done", d(-30))
	p.hist(k, "started", "create", d(-30))
	p.hist(k, "done", "move", d(1))
	p.hist(k, "cancelled", "move", d(2)) // cancelled, predecessor done: counted as cancelled
	p.hist(k, "done", "move", d(3))
	r1 := p.item("done", d(-30))
	p.hist(r1, "started", "create", d(-30))
	p.hist(r1, "done", "reassign", d(1))
	r2 := p.item("done", d(-30))
	p.hist(r2, "started", "create", d(-30))
	p.hist(r2, "done", "move", d(-5))
	p.hist(r2, "started", "reassign", d(1))
	p.hist(r2, "done", "move", d(2))
	f := p.item("done", d(4))
	p.hist(f, "done", "create", d(4))
	g := p.item("done2", d(-10))
	p.hist(g, "started", "create", d(-10))
	p.hist(g, "done", "move", fromT.Add(-time.Second))
	p.hist(g, "done2", "move", d(1))
	h := p.item("done", d(-10))
	p.hist(h, "started", "create", d(-10))
	p.hist(h, "done", "move", fromT)
	i := p.item("done", d(-10))
	p.hist(i, "started", "create", d(-10))
	p.hist(i, "done", "move", toT)
	arc := p.item("unstarted", d(1), func(x *items.DTO) { at := d(6); x.ArchivedAt = &at })
	p.hist(arc, "unstarted", "create", d(1))
	p.hist(arc, "done", "move", d(2))
	p.hist(arc, "unstarted", "move", d(3))
	// cancelled -> cancelled counts once, like done -> done.
	x := p.item("cancelled", d(-30))
	p.hist(x, "started", "create", d(-30))
	p.hist(x, "cancelled", "move", d(1))
	p.hist(x, "cancelled", "move", d(2))

	today := wibDate("2026-12-12")
	r := analytics.Compute(p.input(dayRange("2026-12-01", "2026-12-10"), today, emptySpec))
	assert.Equal(t, 9, r.Totals.Done)
	assert.Equal(t, 2, r.Totals.Cancelled)
	done, cancelled := series(r)
	assert.Equal(t, map[string]int{"2026-12-01": 1, "2026-12-02": 2, "2026-12-03": 3, "2026-12-04": 2, "2026-12-05": 1}, done)
	assert.Equal(t, map[string]int{"2026-12-02": 1, "2026-12-03": 1}, cancelled)
	require.Len(t, r.CreatedVsDone, 10, "one bucket per day, empty ones included")

	// The narrow range of TestOverviewDefinitions: b's and k's first done.
	narrow := analytics.Compute(p.input(dayRange("2026-12-02", "2026-12-02"), today, emptySpec))
	assert.Equal(t, 2, narrow.Totals.Done)
	assert.Equal(t, 1, narrow.Totals.Cancelled, "x")
	// A range starting at 3 Dec reads k's cancelled row as the predecessor.
	late := analytics.Compute(p.input(dayRange("2026-12-04", "2026-12-04"), today, emptySpec))
	assert.Equal(t, 2, late.Totals.Done, "b (prev started) and k (prev cancelled)")
}

// TestComputeCurrentVsHistorical (G15): an archived item counts in the
// series and in totals.created/done, never in the current distributions.
func TestComputeCurrentVsHistorical(t *testing.T) {
	p := newPure(t)
	d := func(s string) time.Time { return wibDate(s).Add(9 * time.Hour) }
	arc := p.item("done", d("2026-12-02"), func(x *items.DTO) { at := d("2026-12-05"); x.ArchivedAt = &at })
	p.hist(arc, "unstarted", "create", d("2026-12-02"))
	p.hist(arc, "done", "move", d("2026-12-03"))
	arcOpen := p.item("started", d("2026-12-02"), func(x *items.DTO) { at := d("2026-12-05"); x.ArchivedAt = &at })
	p.hist(arcOpen, "started", "create", d("2026-12-02"))
	open := p.item("started", d("2026-12-04"))
	p.hist(open, "started", "create", d("2026-12-04"))

	r := analytics.Compute(p.input(dayRange("2026-12-01", "2026-12-10"), wibDate("2026-12-12"), emptySpec))
	assert.Equal(t, analytics.Totals{Open: 1, Created: 3, Done: 1}, r.Totals)
	assert.Equal(t, []analytics.CategoryCount{{Category: "started", Count: 1}}, r.ByCategory)
	assert.Equal(t, []analytics.StatusCount{{StatusID: p.st["started"], Name: "started", Category: "started", Count: 1}}, r.ByStatus)
	done, _ := series(r)
	assert.Equal(t, map[string]int{"2026-12-03": 1}, done)
	created := map[string]int{}
	for _, b := range r.CreatedVsDone {
		if b.Created > 0 {
			created[b.Start] = b.Created
		}
	}
	assert.Equal(t, map[string]int{"2026-12-02": 2, "2026-12-04": 1}, created)
}

// TestComputeFilterIgnoresArchiveRule (R6): a filter is matched on the item
// as if it were not archived, so an archived bug stays in the series.
func TestComputeFilterIgnoresArchiveRule(t *testing.T) {
	p := newPure(t)
	d := func(s string) time.Time { return wibDate(s).Add(9 * time.Hour) }
	bug := p.item("done", d("2026-12-02"), func(x *items.DTO) { x.Type = "bug"; at := d("2026-12-05"); x.ArchivedAt = &at })
	p.hist(bug, "unstarted", "create", d("2026-12-02"))
	p.hist(bug, "done", "move", d("2026-12-03"))
	task := p.item("done", d("2026-12-02"))
	p.hist(task, "unstarted", "create", d("2026-12-02"))
	p.hist(task, "done", "move", d("2026-12-03"))
	openBug := p.item("started", d("2026-12-04"), func(x *items.DTO) { x.Type = "bug" })

	spec, err := filter.Parse([]byte(`{"v":1,"filters":{"type":["bug"],"intake_states":["pending"]}}`))
	require.NoError(t, err)
	r := analytics.Compute(p.input(dayRange("2026-12-01", "2026-12-10"), wibDate("2026-12-12"), spec))
	assert.Equal(t, analytics.Totals{Open: 1, Created: 2, Done: 1}, r.Totals, "the archived bug and the open bug; intake_states ignored")
	assert.Equal(t, []analytics.CategoryCount{{Category: "started", Count: 1}}, r.ByCategory)
	_ = openBug

	all := analytics.Compute(p.input(dayRange("2026-12-01", "2026-12-10"), wibDate("2026-12-12"), emptySpec))
	assert.Equal(t, analytics.Totals{Open: 1, Created: 3, Done: 2}, all.Totals)
}

type parityVector struct {
	Name string          `json:"name"`
	Item json.RawMessage `json:"item"`
	Spec json.RawMessage `json:"spec"`
	Ctx  struct {
		MeID           string            `json:"me_id"`
		Today          string            `json:"today"`
		CurrentCycleID *string           `json:"current_cycle_id"`
		Category       map[string]string `json:"category"`
	} `json:"ctx"`
	Want *bool `json:"want"`
}

// TestComputeFilterParityWithBoard: for every shared filter vector whose
// item is on the board, the item is counted by Compute exactly when the
// board's Match keeps it (intake_states aside: analytics ignores them).
func TestComputeFilterParityWithBoard(t *testing.T) {
	raw, err := os.ReadFile("../filter/testdata/cases.json")
	require.NoError(t, err)
	var cases []parityVector
	require.NoError(t, json.Unmarshal(raw, &cases))
	checked := 0
	for _, c := range cases {
		var item items.DTO
		require.NoError(t, json.Unmarshal(c.Item, &item), c.Name)
		if item.ArchivedAt != nil || (item.IntakeState != nil && *item.IntakeState != "accepted") {
			continue // not on the board
		}
		spec, err := filter.Decode(c.Spec)
		require.NoError(t, err, c.Name)
		today := wibDate(c.Ctx.Today)
		ctx := filter.Ctx{Today: today, Category: map[uuid.UUID]string{}}
		if c.Ctx.MeID != "" {
			ctx.MeID = uuid.MustParse(c.Ctx.MeID)
		}
		if c.Ctx.CurrentCycleID != nil {
			id := uuid.MustParse(*c.Ctx.CurrentCycleID)
			ctx.CurrentCycleID = &id
		}
		var statuses []analytics.StatusInfo
		for k, v := range c.Ctx.Category {
			id := uuid.MustParse(k)
			ctx.Category[id] = v
			statuses = append(statuses, analytics.StatusInfo{ID: id, Name: v, Category: v})
		}
		if ctx.Category[item.StatusID] == "" {
			continue // a deleted status has no category to count under
		}
		board := spec
		board.Filters.IntakeStates = nil
		want := filter.Match(item, board, ctx)
		r := analytics.Compute(analytics.Input{Items: []items.DTO{item}, Statuses: statuses, Users: map[uuid.UUID]string{},
			Range: dayRange(c.Ctx.Today, c.Ctx.Today), Today: today, Spec: spec, Ctx: ctx})
		total := 0
		for _, bc := range r.ByCategory {
			total += bc.Count
		}
		assert.Equal(t, want, total > 0, c.Name)
		checked++
	}
	assert.GreaterOrEqual(t, checked, 50, "most vectors are board items")
}

// TestComputeOverdueUsesWIBToday: overdue is a due date before today in WIB.
func TestComputeOverdueUsesWIBToday(t *testing.T) {
	p := newPure(t)
	due := "2026-12-11"
	p.item("started", wibDate("2026-12-01"), func(x *items.DTO) { x.DueDate = &due })
	for _, tc := range []struct {
		now  time.Time
		want int
	}{
		{time.Date(2026, 12, 11, 17, 0, 0, 0, time.UTC), 1},  // 12 Dec 00:00 WIB
		{time.Date(2026, 12, 11, 16, 59, 0, 0, time.UTC), 0}, // still 11 Dec in WIB
	} {
		today := wib.Today(tc.now)
		r := analytics.Compute(p.input(dayRange("2026-12-01", "2026-12-10"), today, emptySpec))
		assert.Equal(t, tc.want, r.Totals.Overdue, "now %s", tc.now)
		assert.Equal(t, 1, r.Totals.Open)
	}
}

// TestComputeBreakdowns: by_assignee (two assignees count for both, the
// "Tanpa penerima" row, open_points with null as 0, done by the G11 rule),
// by_label (open only, with colour), by_category in category order and
// by_status in status order, each without empty rows.
func TestComputeBreakdowns(t *testing.T) {
	p := newPure(t)
	budi, ani := newID(), newID()
	l1, l2 := newID(), newID()
	d := func(s string) time.Time { return wibDate(s).Add(9 * time.Hour) }
	pts := func(v int16) *int16 { return &v }
	p.item("started", d("2026-12-02"), func(x *items.DTO) {
		x.AssigneeIDs = []uuid.UUID{budi, ani}
		x.EstimatePoints = pts(3)
		x.LabelIDs = []uuid.UUID{l1}
	})
	p.item("backlog", d("2026-12-02"), func(x *items.DTO) { x.AssigneeIDs = []uuid.UUID{budi}; x.LabelIDs = []uuid.UUID{l1, l2} })
	p.item("review", d("2026-12-02"), func(x *items.DTO) { x.EstimatePoints = pts(5) })
	dn := p.item("done", d("2026-12-02"), func(x *items.DTO) { x.AssigneeIDs = []uuid.UUID{ani}; x.LabelIDs = []uuid.UUID{l2} })
	p.hist(dn, "unstarted", "create", d("2026-12-02"))
	p.hist(dn, "done", "move", d("2026-12-03"))
	in := p.input(dayRange("2026-12-01", "2026-12-10"), wibDate("2026-12-12"), emptySpec)
	in.Users = map[uuid.UUID]string{budi: "Budi", ani: "Ani"}
	in.Labels = []analytics.LabelInfo{{ID: l1, Name: "backend", Color: "#1760b8"}, {ID: l2, Name: "api", Color: "#000000"}}
	r := analytics.Compute(in)

	assert.Equal(t, []analytics.AssigneeCount{
		{UserID: &budi, Name: "Budi", Open: 2, OpenPoints: 3},
		{UserID: &ani, Name: "Ani", Open: 1, OpenPoints: 3, Done: 1},
		{UserID: nil, Name: "Tanpa penerima", Open: 1, OpenPoints: 5},
	}, r.ByAssignee)
	assert.Equal(t, []analytics.LabelCount{{LabelID: l1, Name: "backend", Color: "#1760b8", Open: 2}, {LabelID: l2, Name: "api", Color: "#000000", Open: 1}}, r.ByLabel)
	assert.Equal(t, []analytics.CategoryCount{{Category: "backlog", Count: 1}, {Category: "started", Count: 1}, {Category: "review", Count: 1}, {Category: "done", Count: 1}}, r.ByCategory)
	var names []string
	for _, s := range r.ByStatus {
		names = append(names, s.Name)
	}
	assert.Equal(t, []string{"backlog", "started", "review", "done"}, names)

	// Nothing at all: every list is empty, never null.
	empty := analytics.Compute(newPure(t).input(dayRange("2026-12-01", "2026-12-01"), wibDate("2026-12-12"), emptySpec))
	b, err := json.Marshal(empty)
	require.NoError(t, err)
	assert.JSONEq(t, `{"range":{"from":"2026-12-01","to":"2026-12-01","bucket":"day"},"generated_at":"","totals":{"open":0,"overdue":0,"created":0,"done":0,"cancelled":0},
		"by_category":[],"by_status":[],"by_assignee":[],"by_label":[],"created_vs_done":[{"start":"2026-12-01","created":0,"done":0,"cancelled":0}],
		"velocity":{"metric":"count","cycles":[],"average_last_3":null}}`, string(b))
}
