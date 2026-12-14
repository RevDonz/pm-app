package analytics

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/access"
	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/wib"
)

// OverviewProject is one row of GET /api/analytics/overview.
type OverviewProject struct {
	ID      uuid.UUID `json:"id"`
	Key     string    `json:"key"`
	Name    string    `json:"name"`
	Emoji   string    `json:"emoji"`
	Open    int64     `json:"open"`
	Overdue int64     `json:"overdue"`
	Created int64     `json:"created"`
	Done    int64     `json:"done"`
	// Progress as of now (Progress's definition), not of the range.
	ProgressDone  int64 `json:"progress_done"`
	ProgressTotal int64 `json:"progress_total"`
}

// OverviewTotals sums the overview's project rows (R11).
type OverviewTotals struct {
	Open    int64 `json:"open"`
	Overdue int64 `json:"overdue"`
	Created int64 `json:"created"`
	Done    int64 `json:"done"`

	ProgressDone  int64 `json:"progress_done"`
	ProgressTotal int64 `json:"progress_total"`
}

// OverviewAnalytics is the body of GET /api/analytics/overview (spec §5.5).
type OverviewAnalytics struct {
	Range       RangeOut          `json:"range"`
	GeneratedAt string            `json:"generated_at"`
	Totals      OverviewTotals    `json:"totals"`
	Projects    []OverviewProject `json:"projects"`
}

// LoadOverview computes the overview of the projects principal user can see
// over r (through a per-project token: only the token's projects), with now's
// WIB date as "today" (overdue). One statement: run it inside the caller's
// read transaction.
func LoadOverview(ctx context.Context, q *dbq.Queries, user auth.User, r Range, now time.Time) (OverviewAnalytics, error) {
	today := wib.Today(now)
	rows, err := q.AnalyticsOverview(ctx, dbq.AnalyticsOverviewParams{
		UserID:  user.ID,
		TokenID: access.TokenID(user),
		FromT:   pgtype.Timestamptz{Time: r.From, Valid: true},
		ToT:     pgtype.Timestamptz{Time: r.End(), Valid: true},
		// A date parameter is written from its Y-M-D in UTC: pass the WIB
		// date as midnight UTC.
		Today: pgtype.Date{Time: time.Date(today.Year(), today.Month(), today.Day(), 0, 0, 0, 0, time.UTC), Valid: true},
	})
	if err != nil {
		return OverviewAnalytics{}, err
	}
	out := OverviewAnalytics{Range: r.Out(), GeneratedAt: now.UTC().Format(time.RFC3339), Projects: make([]OverviewProject, 0, len(rows))}
	for _, row := range rows {
		out.Projects = append(out.Projects, OverviewProject(row))
		out.Totals.Open += row.Open
		out.Totals.Overdue += row.Overdue
		out.Totals.Created += row.Created
		out.Totals.Done += row.Done
		out.Totals.ProgressDone += row.ProgressDone
		out.Totals.ProgressTotal += row.ProgressTotal
	}
	return out, nil
}
