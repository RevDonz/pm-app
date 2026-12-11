package cycles

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
	"pmapp/internal/wib"
)

// history is the scope and status rows of the candidates of some cycles.
type history struct {
	scope   []ScopeRow
	status  []StatusRow
	deleted map[uuid.UUID]time.Time
}

// lastReadAt is the latest T a burndown of c reads at: min(now, 00:00 WIB
// after its end date), i.e. the T of its last day and of its current.
func lastReadAt(c Cycle, now time.Time) (time.Time, error) {
	end, err := time.Parse(time.DateOnly, c.EndDate)
	if err != nil {
		return time.Time{}, err
	}
	t := wib.DayStart(end.AddDate(0, 0, 1))
	if now.Before(t) {
		return now, nil
	}
	return t, nil
}

// loadHistory reads the rows Compute needs for the given cycles at now in
// three queries, bounded to rows before the latest T any of them reads at
// (a later row is never read). The caller checked the cycles' project is
// visible to the user.
func loadHistory(ctx context.Context, q *dbq.Queries, cs []Cycle, now time.Time) (history, error) {
	h := history{deleted: map[uuid.UUID]time.Time{}}
	if len(cs) == 0 {
		return h, nil
	}
	ids := make([]uuid.UUID, len(cs))
	var maxT time.Time
	for i, c := range cs {
		ids[i] = c.ID
		t, err := lastReadAt(c, now)
		if err != nil {
			return h, err
		}
		if t.After(maxT) {
			maxT = t
		}
	}
	bound := pgtype.Timestamptz{Time: maxT, Valid: true}
	sr, err := q.ListBurndownScope(ctx, dbq.ListBurndownScopeParams{CycleIds: ids, MaxT: bound})
	if err != nil {
		return h, fmt.Errorf("cycles: burndown scope: %w", err)
	}
	h.scope = make([]ScopeRow, len(sr))
	for i, r := range sr {
		h.scope[i] = ScopeRow{ID: r.ID, ItemID: r.ItemID, CycleID: r.CycleID, Points: r.EstimatePoints, Removed: r.Removed, At: r.At.Time}
	}
	st, err := q.ListBurndownStatus(ctx, dbq.ListBurndownStatusParams{CycleIds: ids, MaxT: bound})
	if err != nil {
		return h, fmt.Errorf("cycles: burndown status: %w", err)
	}
	h.status = make([]StatusRow, len(st))
	for i, r := range st {
		h.status[i] = StatusRow{ID: r.ID, ItemID: r.ItemID, Category: r.ToCategory, At: r.At.Time}
	}
	del, err := q.ListBurndownDeleted(ctx, ids)
	if err != nil {
		return h, fmt.Errorf("cycles: burndown deleted: %w", err)
	}
	for _, r := range del {
		h.deleted[r.ID] = r.DeletedAt.Time
	}
	return h, nil
}

// split groups h per cycle in one pass: each cycle gets only the rows of its
// own candidates (items with a scope row in it), so a project summary does
// not hand every cycle the rows of every other cycle.
func (h history) split() map[uuid.UUID]history {
	scopeOf := map[uuid.UUID][]ScopeRow{}
	statusOf := map[uuid.UUID][]StatusRow{}
	cands := map[uuid.UUID]map[uuid.UUID]bool{}
	for _, r := range h.scope {
		scopeOf[r.ItemID] = append(scopeOf[r.ItemID], r)
		if r.CycleID != nil {
			if cands[*r.CycleID] == nil {
				cands[*r.CycleID] = map[uuid.UUID]bool{}
			}
			cands[*r.CycleID][r.ItemID] = true
		}
	}
	for _, r := range h.status {
		statusOf[r.ItemID] = append(statusOf[r.ItemID], r)
	}
	out := make(map[uuid.UUID]history, len(cands))
	for cycleID, set := range cands {
		part := history{deleted: map[uuid.UUID]time.Time{}}
		for item := range set {
			part.scope = append(part.scope, scopeOf[item]...)
			part.status = append(part.status, statusOf[item]...)
			if d, ok := h.deleted[item]; ok {
				part.deleted[item] = d
			}
		}
		out[cycleID] = part
	}
	return out
}

// burndownOf computes the burndown of c at now from h.
func burndownOf(c Cycle, now time.Time, metric string, h history) (Burndown, error) {
	start, err := time.Parse(time.DateOnly, c.StartDate)
	if err != nil {
		return Burndown{}, err
	}
	end, err := time.Parse(time.DateOnly, c.EndDate)
	if err != nil {
		return Burndown{}, err
	}
	return Compute(BurndownInput{CycleID: c.ID, Start: start, End: end, Now: now, Metric: metric,
		Scope: h.scope, Status: h.status, DeletedAt: h.deleted}), nil
}

// CycleProgress is one cycle of GET /api/projects/{id}/progress: the
// burndown's current (an ended cycle reports its last day) in its default
// metric. Archived items count, as in the burndown.
type CycleProgress struct {
	CycleID   uuid.UUID `json:"cycle_id"`
	Metric    string    `json:"metric"`
	Scope     int       `json:"scope"`
	Remaining int       `json:"remaining"`
	Done      int       `json:"done"`
}

// ModuleProgress is one module of GET /api/projects/{id}/progress: its tasks
// on the board (ruling F28) by category; the UI shows done of
// total − cancelled (the sub-task rule, spec §5.2). PointsTotal is the raw sum
// of every counted task's points, cancelled ones included; PointsCancelled
// lets a client leave them out of the denominator the same way.
type ModuleProgress struct {
	ModuleID    uuid.UUID `json:"module_id"`
	Total       int       `json:"total"`
	Done        int       `json:"done"`
	Cancelled   int       `json:"cancelled"`
	PointsTotal int       `json:"points_total"`
	PointsDone  int       `json:"points_done"`
	// PointsCancelled is the points of the cancelled tasks (part of PointsTotal).
	PointsCancelled int `json:"points_cancelled"`
}

// Progress is the GET /api/projects/{id}/progress answer.
type Progress struct {
	Cycles  []CycleProgress  `json:"cycles"`
	Modules []ModuleProgress `json:"modules"`
}

// LoadProgress summarises every cycle (start date order) and module (name
// order) of a project at now. The caller checked the project is visible.
func LoadProgress(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, now time.Time) (Progress, error) {
	out := Progress{Cycles: []CycleProgress{}, Modules: []ModuleProgress{}}
	cs, err := q.ListProjectCycles(ctx, projectID)
	if err != nil {
		return out, fmt.Errorf("cycles: list: %w", err)
	}
	all := make([]Cycle, len(cs))
	for i, r := range cs {
		all[i] = toDTO(r.ID, r.ProjectID, r.Name, r.Goal, r.StartDate, r.EndDate, r.Version, r.CreatedAt)
	}
	h, err := loadHistory(ctx, q, all, now)
	if err != nil {
		return out, err
	}
	parts := h.split()
	for _, c := range all {
		b, err := burndownOf(c, now, "", parts[c.ID])
		if err != nil {
			return out, err
		}
		out.Cycles = append(out.Cycles, CycleProgress{CycleID: c.ID, Metric: b.Metric,
			Scope: b.Current.Scope, Remaining: b.Current.Remaining, Done: b.Current.Done})
	}
	ms, err := q.ModuleProgress(ctx, projectID)
	if err != nil {
		return out, fmt.Errorf("cycles: module progress: %w", err)
	}
	for _, m := range ms {
		out.Modules = append(out.Modules, ModuleProgress{ModuleID: m.ModuleID, Total: int(m.Total), Done: int(m.Done),
			Cancelled: int(m.Cancelled), PointsTotal: int(m.PointsTotal), PointsDone: int(m.PointsDone), PointsCancelled: int(m.PointsCancelled)})
	}
	return out, nil
}
