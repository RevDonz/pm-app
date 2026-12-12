package cycles

import (
	"context"
	"fmt"
	"math"
	"sort"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
	"pmapp/internal/wib"
)

// velocityCycles is how many ended cycles velocity shows (spec §5.5, G12).
const velocityCycles = 6

// VelocityParts is one cycle's velocity in both metrics, so the metric can
// be chosen once over several cycles (R10).
type VelocityParts struct {
	CommittedCount, CommittedPoints int
	CompletedCount, CompletedPoints int
	// AnyPoints: an in-scope item at T(day 0) or at T(last day) has an
	// estimate (0 included).
	AnyPoints bool
}

// VelocityOf is the velocity of a cycle (spec §5.5, G12), a pure function
// of the burndown input (its Metric is ignored):
//   - committed = the in-scope weight at T(day 0), the end of the first day
//     (the burndown's ideal-line start);
//   - completed = the weight of the in-scope items whose category at
//     T(last day) is done; cancelled is not completed (unlike the burndown's
//     finished);
//   - the measuring rule (scope state, deletion, category at T) is Compute's.
func VelocityOf(in BurndownInput) VelocityParts {
	c := newCandidates(in)
	grid := daysOf(in)
	first, last := grid.at(0), grid.at(grid.n-1)
	c0, cl := c.measureAt(first, MetricCount), c.measureAt(last, MetricCount)
	p0, pl := c.measureAt(first, MetricPoints), c.measureAt(last, MetricPoints)
	return VelocityParts{
		CommittedCount: c0.scope, CommittedPoints: p0.scope,
		CompletedCount: cl.done, CompletedPoints: pl.done,
		AnyPoints: c0.anyPoints || cl.anyPoints,
	}
}

// loadVelocityHistory is loadHistory for VelocityOf: the same scope rows
// and deletions, but of the status rows only each candidate's last one
// before its own cycle's last T (ListVelocityStatus). VelocityOf reads the
// category only at that T, where this row is the answer: a candidate of two
// cycles gets one row per cycle, and the one of the later T never changes
// the category at the earlier T (it is either the same row or after it).
func loadVelocityHistory(ctx context.Context, q *dbq.Queries, cs []Cycle, now time.Time) (history, error) {
	h := history{deleted: map[uuid.UUID]time.Time{}}
	if len(cs) == 0 {
		return h, nil
	}
	ids := make([]uuid.UUID, len(cs))
	ts := make([]pgtype.Timestamptz, len(cs))
	var maxT time.Time
	for i, c := range cs {
		t, err := lastReadAt(c, now)
		if err != nil {
			return h, err
		}
		ids[i], ts[i] = c.ID, pgtype.Timestamptz{Time: t, Valid: true}
		if t.After(maxT) {
			maxT = t
		}
	}
	if err := h.loadScope(ctx, q, ids, pgtype.Timestamptz{Time: maxT, Valid: true}); err != nil {
		return h, err
	}
	st, err := q.ListVelocityStatus(ctx, dbq.ListVelocityStatusParams{CycleIds: ids, Ts: ts})
	if err != nil {
		return h, fmt.Errorf("cycles: velocity status: %w", err)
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

// VelocityCycle is one cycle of the velocity chart, in the chosen metric.
type VelocityCycle struct {
	ID        uuid.UUID `json:"id"`
	Name      string    `json:"name"`
	StartDate string    `json:"start_date"`
	EndDate   string    `json:"end_date"`
	Committed int       `json:"committed"`
	Completed int       `json:"completed"`
}

// Velocity is the velocity part of the project analytics answer.
type Velocity struct {
	Metric       string          `json:"metric"`
	Cycles       []VelocityCycle `json:"cycles"`
	AverageLast3 *float64        `json:"average_last_3"`
}

// LoadVelocity is the velocity of a project at now: its 6 latest ended
// cycles (end date before today, WIB; latest by end date), oldest first.
// The metric is chosen once for all of them (R10): points when any has
// AnyPoints, else count. AverageLast3 is the mean completed of the last ≤ 3
// of them rounded to one decimal, null with none. Ended cycles' parts come
// from cache when it holds them (nil: no cache) and are stored once past
// endedGrace, under the progress key (id, version). The caller checked the
// project is visible to the user.
func LoadVelocity(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, now time.Time, cache *ProgressCache) (Velocity, error) {
	out := Velocity{Metric: MetricCount, Cycles: []VelocityCycle{}}
	rows, err := q.ListProjectCycles(ctx, projectID)
	if err != nil {
		return out, fmt.Errorf("cycles: list: %w", err)
	}
	today := wib.Today(now).Format(time.DateOnly)
	var ended []Cycle
	for _, r := range rows {
		c := toDTO(r.ID, r.ProjectID, r.Name, r.Goal, r.StartDate, r.EndDate, r.Version, r.CreatedAt)
		if c.EndDate < today {
			ended = append(ended, c)
		}
	}
	sort.Slice(ended, func(i, j int) bool {
		a, b := ended[i], ended[j]
		if a.EndDate != b.EndDate {
			return a.EndDate < b.EndDate
		}
		if a.StartDate != b.StartDate {
			return a.StartDate < b.StartDate
		}
		return a.ID.String() < b.ID.String()
	})
	if len(ended) > velocityCycles {
		ended = ended[len(ended)-velocityCycles:]
	}

	parts := make([]VelocityParts, len(ended))
	have := make([]bool, len(ended))
	var todo []Cycle
	for i, c := range ended {
		if p, ok := cache.getVelocity(c); ok {
			parts[i], have[i] = p, true
		} else {
			todo = append(todo, c)
		}
	}
	h, err := loadVelocityHistory(ctx, q, todo, now)
	if err != nil {
		return out, err
	}
	split := h.split()
	for i, c := range ended {
		if have[i] {
			continue
		}
		in, err := inputOf(c, now, "", split[c.ID])
		if err != nil {
			return out, err
		}
		parts[i] = VelocityOf(in)
		if done, err := endedAt(c, now); err != nil {
			return out, err
		} else if done {
			cache.putVelocity(c, parts[i])
		}
	}

	for _, p := range parts {
		if p.AnyPoints {
			out.Metric = MetricPoints
			break
		}
	}
	for i, c := range ended {
		vc := VelocityCycle{ID: c.ID, Name: c.Name, StartDate: c.StartDate, EndDate: c.EndDate,
			Committed: parts[i].CommittedCount, Completed: parts[i].CompletedCount}
		if out.Metric == MetricPoints {
			vc.Committed, vc.Completed = parts[i].CommittedPoints, parts[i].CompletedPoints
		}
		out.Cycles = append(out.Cycles, vc)
	}
	if n := len(out.Cycles); n > 0 {
		last := out.Cycles[max(0, n-3):]
		sum := 0
		for _, c := range last {
			sum += c.Completed
		}
		avg := math.Round(float64(sum)/float64(len(last))*10) / 10
		out.AverageLast3 = &avg
	}
	return out, nil
}
