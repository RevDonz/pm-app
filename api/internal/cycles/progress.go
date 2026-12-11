package cycles

import (
	"context"
	"fmt"
	"time"

	"github.com/google/uuid"

	"pmapp/internal/db/dbq"
)

// history is the scope and status rows of the candidates of some cycles.
type history struct {
	scope   []ScopeRow
	status  []StatusRow
	deleted map[uuid.UUID]time.Time
}

// loadHistory reads the rows Compute needs for the given cycles in three
// queries. The caller checked the cycles' project is visible to the user.
func loadHistory(ctx context.Context, q *dbq.Queries, cycleIDs []uuid.UUID) (history, error) {
	h := history{deleted: map[uuid.UUID]time.Time{}}
	if len(cycleIDs) == 0 {
		return h, nil
	}
	sr, err := q.ListBurndownScope(ctx, cycleIDs)
	if err != nil {
		return h, fmt.Errorf("cycles: burndown scope: %w", err)
	}
	h.scope = make([]ScopeRow, len(sr))
	for i, r := range sr {
		h.scope[i] = ScopeRow{ID: r.ID, ItemID: r.ItemID, CycleID: r.CycleID, Points: r.EstimatePoints, Removed: r.Removed, At: r.At.Time}
	}
	st, err := q.ListBurndownStatus(ctx, cycleIDs)
	if err != nil {
		return h, fmt.Errorf("cycles: burndown status: %w", err)
	}
	h.status = make([]StatusRow, len(st))
	for i, r := range st {
		h.status[i] = StatusRow{ID: r.ID, ItemID: r.ItemID, Category: r.ToCategory, At: r.At.Time}
	}
	del, err := q.ListBurndownDeleted(ctx, cycleIDs)
	if err != nil {
		return h, fmt.Errorf("cycles: burndown deleted: %w", err)
	}
	for _, r := range del {
		h.deleted[r.ID] = r.DeletedAt.Time
	}
	return h, nil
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
// total − cancelled (the sub-task rule, spec §5.2).
type ModuleProgress struct {
	ModuleID    uuid.UUID `json:"module_id"`
	Total       int       `json:"total"`
	Done        int       `json:"done"`
	Cancelled   int       `json:"cancelled"`
	PointsTotal int       `json:"points_total"`
	PointsDone  int       `json:"points_done"`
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
	ids := make([]uuid.UUID, len(cs))
	for i, c := range cs {
		ids[i] = c.ID
	}
	h, err := loadHistory(ctx, q, ids)
	if err != nil {
		return out, err
	}
	for _, r := range cs {
		c := toDTO(r.ID, r.ProjectID, r.Name, r.Goal, r.StartDate, r.EndDate, r.Version, r.CreatedAt)
		b, err := burndownOf(c, now, "", h)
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
			Cancelled: int(m.Cancelled), PointsTotal: int(m.PointsTotal), PointsDone: int(m.PointsDone)})
	}
	return out, nil
}
