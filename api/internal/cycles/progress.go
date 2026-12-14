package cycles

import (
	"context"
	"fmt"
	"sync"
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
	if err := h.loadScope(ctx, q, ids, bound); err != nil {
		return h, err
	}
	st, err := q.ListBurndownStatus(ctx, dbq.ListBurndownStatusParams{CycleIds: ids, MaxT: bound})
	if err != nil {
		return h, fmt.Errorf("cycles: burndown status: %w", err)
	}
	h.status = make([]StatusRow, len(st))
	for i, r := range st {
		h.status[i] = StatusRow{ID: r.ID, ItemID: r.ItemID, Category: r.ToCategory, At: r.At.Time}
	}
	if err := h.loadDeleted(ctx, q, ids); err != nil {
		return h, err
	}
	return h, nil
}

// loadScope reads the scope rows of the candidates of cycles ids with at <
// bound into h.
func (h *history) loadScope(ctx context.Context, q *dbq.Queries, ids []uuid.UUID, bound pgtype.Timestamptz) error {
	sr, err := q.ListBurndownScope(ctx, dbq.ListBurndownScopeParams{CycleIds: ids, MaxT: bound})
	if err != nil {
		return fmt.Errorf("cycles: burndown scope: %w", err)
	}
	h.scope = make([]ScopeRow, len(sr))
	for i, r := range sr {
		h.scope[i] = ScopeRow{ID: r.ID, ItemID: r.ItemID, CycleID: r.CycleID, Points: r.EstimatePoints, Removed: r.Removed, At: r.At.Time}
	}
	return nil
}

// loadDeleted reads the deletion times of the candidates of cycles ids into h.
func (h *history) loadDeleted(ctx context.Context, q *dbq.Queries, ids []uuid.UUID) error {
	del, err := q.ListBurndownDeleted(ctx, ids)
	if err != nil {
		return fmt.Errorf("cycles: burndown deleted: %w", err)
	}
	for _, r := range del {
		h.deleted[r.ID] = r.DeletedAt.Time
	}
	return nil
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

// inputOf is the burndown input of c at now from h.
func inputOf(c Cycle, now time.Time, metric string, h history) (BurndownInput, error) {
	start, err := time.Parse(time.DateOnly, c.StartDate)
	if err != nil {
		return BurndownInput{}, err
	}
	end, err := time.Parse(time.DateOnly, c.EndDate)
	if err != nil {
		return BurndownInput{}, err
	}
	return BurndownInput{CycleID: c.ID, Start: start, End: end, Now: now, Metric: metric,
		Scope: h.scope, Status: h.status, DeletedAt: h.deleted}, nil
}

// burndownOf computes the burndown of c at now from h.
func burndownOf(c Cycle, now time.Time, metric string, h history) (Burndown, error) {
	in, err := inputOf(c, now, metric, h)
	if err != nil {
		return Burndown{}, err
	}
	return Compute(in), nil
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
// (not deleted, not intake; archived included) by category; the UI shows done
// of total − cancelled, the analytics' progress definition. PointsTotal is the raw sum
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

// endedGrace is how long after its last T an ended cycle waits before its
// progress is cached: a write committed a moment before T (DB clock) is
// read by then whatever the skew to the api's clock.
const endedGrace = time.Minute

// maxCachedProgress bounds each map of a ProgressCache; a full map starts
// over.
const maxCachedProgress = 4096

// ProgressCache keeps the progress of ended cycles (final review M3). An
// ended cycle's current is read at its last T (00:00 WIB after its end
// date), and history is only ever appended at the time of the write, so
// once now is past T (plus endedGrace) the answer never changes; a PATCH of
// its dates, and an import adding items with their original dates (Touch),
// bump the version, which is part of the key, and a deleted cycle
// is simply never asked for again. With it GET /progress reads the history
// of the cycles that are still running (and of each ended one once per
// process) instead of every cycle ever created. The velocity parts of ended
// cycles (analytics) are kept the same way, under the same key, in a map of
// their own. Safe for concurrent use; the zero value is ready.
type ProgressCache struct {
	mu  sync.Mutex
	m   map[progressKey]CycleProgress
	vel map[progressKey]VelocityParts
}

type progressKey struct {
	id      uuid.UUID
	version int64
}

func (c *ProgressCache) get(cy Cycle) (CycleProgress, bool) {
	if c == nil {
		return CycleProgress{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	p, ok := c.m[progressKey{cy.ID, cy.Version}]
	return p, ok
}

func (c *ProgressCache) put(cy Cycle, p CycleProgress) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil || len(c.m) >= maxCachedProgress {
		c.m = map[progressKey]CycleProgress{}
	}
	c.m[progressKey{cy.ID, cy.Version}] = p
}

func (c *ProgressCache) getVelocity(cy Cycle) (VelocityParts, bool) {
	if c == nil {
		return VelocityParts{}, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	p, ok := c.vel[progressKey{cy.ID, cy.Version}]
	return p, ok
}

func (c *ProgressCache) putVelocity(cy Cycle, p VelocityParts) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.vel == nil || len(c.vel) >= maxCachedProgress {
		c.vel = map[progressKey]VelocityParts{}
	}
	c.vel[progressKey{cy.ID, cy.Version}] = p
}

// endedAt reports whether c's progress can no longer change at now.
func endedAt(c Cycle, now time.Time) (bool, error) {
	t, err := lastReadAt(c, now)
	if err != nil {
		return false, err
	}
	return t.Before(now.Add(-endedGrace)), nil
}

// LoadProgress summarises every cycle (start date order) and module (name
// order) of a project at now. The caller checked the project is visible.
// Ended cycles come from cache when it holds them (nil: no cache); only the
// others' history is read.
func LoadProgress(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, now time.Time, cache *ProgressCache) (Progress, error) {
	out := Progress{Cycles: []CycleProgress{}, Modules: []ModuleProgress{}}
	cs, err := q.ListProjectCycles(ctx, projectID)
	if err != nil {
		return out, fmt.Errorf("cycles: list: %w", err)
	}
	all := make([]Cycle, len(cs))
	cached := make(map[uuid.UUID]CycleProgress, len(cs))
	var todo []Cycle
	for i, r := range cs {
		all[i] = toDTO(r.ID, r.ProjectID, r.Name, r.Goal, r.StartDate, r.EndDate, r.Version, r.CreatedAt)
		if p, ok := cache.get(all[i]); ok {
			cached[all[i].ID] = p
		} else {
			todo = append(todo, all[i])
		}
	}
	h, err := loadHistory(ctx, q, todo, now)
	if err != nil {
		return out, err
	}
	parts := h.split()
	for _, c := range all {
		if p, ok := cached[c.ID]; ok {
			out.Cycles = append(out.Cycles, p)
			continue
		}
		b, err := burndownOf(c, now, "", parts[c.ID])
		if err != nil {
			return out, err
		}
		p := CycleProgress{CycleID: c.ID, Metric: b.Metric,
			Scope: b.Current.Scope, Remaining: b.Current.Remaining, Done: b.Current.Done}
		out.Cycles = append(out.Cycles, p)
		if ended, err := endedAt(c, now); err != nil {
			return out, err
		} else if ended {
			cache.put(c, p)
		}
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
