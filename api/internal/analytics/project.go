package analytics

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/auth"
	"pmapp/internal/cycles"
	"pmapp/internal/db/dbq"
	"pmapp/internal/filter"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/projects"
	"pmapp/internal/views"
	"pmapp/internal/wib"
)

// MaxFilterBytes is the longest filter= value (before JSON decoding) the
// project analytics accept (spec §5.5, G55).
const MaxFilterBytes = 8192

// errProjectNotFound is the 404 of a missing, hidden or malformed project
// id: the same body as projects.Require's (no oracle).
func errProjectNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "project_not_found", Message: "Proyek tidak ditemukan"}
}

func errViewNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "view_not_found", Message: "Tampilan tidak ditemukan."}
}

// specFrom reads the request's filter (R7): filter= (at most MaxFilterBytes,
// filter.Parse, not Validate: unknown ids match nothing) or sv= (a saved
// view, views.SpecForUse), never both; neither is the empty filter.
func specFrom(ctx context.Context, q *dbq.Queries, v url.Values, projectID uuid.UUID, user auth.User) (filter.Spec, error) {
	if v.Has("filter") && v.Has("sv") {
		return filter.Spec{}, filter.ErrInvalidFilter()
	}
	if raw := v.Get("filter"); raw != "" {
		if len(raw) > MaxFilterBytes {
			return filter.Spec{}, filter.ErrInvalidFilter()
		}
		s, err := filter.Parse([]byte(raw))
		if err != nil {
			return filter.Spec{}, filter.ErrInvalidFilter()
		}
		return s, nil
	}
	if sv := v.Get("sv"); sv != "" {
		id, err := uuid.Parse(sv)
		if err != nil {
			return filter.Spec{}, errViewNotFound()
		}
		return views.SpecForUse(ctx, q, id, projectID, user)
	}
	return filter.Spec{V: filter.Version}, nil
}

// LoadReport reads and computes the analytics of projectID over r with
// spec, for user (the filter's "me"), at now. Run it inside the caller's
// read transaction after projects.Require. Velocity comes from
// cycles.LoadVelocity (ignores the filter, R10; ended cycles from cache).
func LoadReport(ctx context.Context, q *dbq.Queries, user auth.User, projectID uuid.UUID, r Range, spec filter.Spec,
	now time.Time, cache *cycles.ProgressCache) (Report, error) {
	today := wib.Today(now)
	its, err := items.LoadProjectForAnalytics(ctx, q, projectID)
	if err != nil {
		return Report{}, err
	}
	sts, err := q.ListStatuses(ctx, projectID)
	if err != nil {
		return Report{}, fmt.Errorf("analytics: statuses: %w", err)
	}
	lbs, err := q.ListLabels(ctx, projectID)
	if err != nil {
		return Report{}, fmt.Errorf("analytics: labels: %w", err)
	}
	cys, err := q.ListProjectCycles(ctx, projectID)
	if err != nil {
		return Report{}, fmt.Errorf("analytics: cycles: %w", err)
	}
	hist, err := q.ListAnalyticsHistory(ctx, dbq.ListAnalyticsHistoryParams{ProjectID: projectID,
		FromT: pgtype.Timestamptz{Time: r.From, Valid: true}, ToT: pgtype.Timestamptz{Time: r.End(), Valid: true}})
	if err != nil {
		return Report{}, fmt.Errorf("analytics: history: %w", err)
	}
	pred, err := q.ListAnalyticsPredecessors(ctx, dbq.ListAnalyticsPredecessorsParams{ProjectID: projectID,
		FromT: pgtype.Timestamptz{Time: r.From, Valid: true}})
	if err != nil {
		return Report{}, fmt.Errorf("analytics: predecessors: %w", err)
	}

	in := Input{Items: its, Range: r, Today: today, Spec: spec, Users: map[uuid.UUID]string{},
		Ctx: filter.Ctx{MeID: user.ID, Today: today, Category: make(map[uuid.UUID]string, len(sts))}}
	for _, s := range sts {
		in.Statuses = append(in.Statuses, StatusInfo{ID: s.ID, Name: s.Name, Category: s.Category})
		in.Ctx.Category[s.ID] = s.Category
	}
	for _, l := range lbs {
		in.Labels = append(in.Labels, LabelInfo{ID: l.ID, Name: l.Name, Color: l.Color})
	}
	day := today.Format(time.DateOnly)
	for _, c := range cys {
		start, end := c.StartDate.Time.Format(time.DateOnly), c.EndDate.Time.Format(time.DateOnly)
		if start <= day && day <= end { // cycles.StateCurrent; cycles never overlap
			id := c.ID
			in.Ctx.CurrentCycleID = &id
		}
	}
	in.History = make([]HistoryRow, len(hist))
	for i, h := range hist {
		in.History[i] = HistoryRow{ID: h.ID, ItemID: h.ItemID, Category: h.ToCategory, At: h.At.Time}
	}
	in.Predecessors = make([]HistoryRow, len(pred))
	for i, h := range pred {
		in.Predecessors[i] = HistoryRow{ID: h.ID, ItemID: h.ItemID, Category: h.ToCategory, At: h.At.Time}
	}
	seen := map[uuid.UUID]bool{}
	var ids []uuid.UUID
	for _, it := range its {
		for _, u := range it.AssigneeIDs {
			if !seen[u] {
				seen[u] = true
				ids = append(ids, u)
			}
		}
	}
	if len(ids) > 0 {
		names, err := q.AnalyticsUserNames(ctx, ids)
		if err != nil {
			return Report{}, fmt.Errorf("analytics: user names: %w", err)
		}
		for _, n := range names {
			in.Users[n.ID] = n.Name
		}
	}

	out := Compute(in)
	out.GeneratedAt = now.UTC().Format(time.RFC3339)
	if out.Velocity, err = cycles.LoadVelocity(ctx, q, projectID, now, cache); err != nil {
		return Report{}, err
	}
	return out, nil
}

// project serves GET /api/projects/{id}/analytics?from&to&bucket&filter=|sv=.
// Checks, in order: the shared per-user limiter, projects.Require on the full
// user (hidden, missing and malformed ids answer the same 404), the range,
// the filter (R7), the saved view (G84). One REPEATABLE READ transaction
// under the statement timeout, holding one of the MaxConcurrent slots.
func (h *Handlers) project(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	if !h.allow(w, user) {
		return
	}
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, errProjectNotFound())
		return
	}
	now := h.now()
	query := r.URL.Query()
	var out Report
	err = h.readTx(r.Context(), func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := projects.Require(ctx, q, user, pid); e != nil {
			return e
		}
		rg, e := ParseRange(query, now)
		if e != nil {
			return e
		}
		spec, err := specFrom(ctx, q, query, pid, user)
		if err != nil {
			return err
		}
		out, err = LoadReport(ctx, q, user, pid, rg, spec, now, &h.velocity)
		return err
	})
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}
