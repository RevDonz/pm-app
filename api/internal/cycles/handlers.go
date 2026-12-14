package cycles

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/access"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
	"pmapp/internal/wib"
)

// Handlers serves the cycle endpoints: POST /api/projects/{id}/cycles,
// PATCH and DELETE /api/cycles/{id}, POST /api/cycles/{id}/carry-over (any
// member with write access, roadmap ruling), and the reads GET
// /api/cycles/{id}/burndown and GET /api/projects/{id}/progress (anyone who
// can view the project).
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	mut      *mutation.Runner
	now      func() time.Time // the WIB "today" and the burndown's now
	ended    ProgressCache    // ended cycles' GET /progress answers
}

// WithClock replaces the clock (tests). It returns h.
func (h *Handlers) WithClock(now func() time.Time) *Handlers {
	h.now = now
	return h
}

// NewHandlers returns the cycle handlers; d may be nil.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, now: time.Now, mut: mutation.NewRunner(pool, notify, "cycles")}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/projects/{id}/cycles", h.create)
		r.Patch("/cycles/{id}", h.patch)
		r.Delete("/cycles/{id}", h.delete)
		r.Post("/cycles/{id}/carry-over", h.carryOver)
		r.Get("/cycles/{id}/burndown", h.burndown)
		r.Get("/projects/{id}/progress", h.progress)
	})
}

func projectNotFound() *httpx.Error {
	return access.ErrProjectNotFound()
}

func cycleNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "cycle_not_found", Message: "Siklus tidak ditemukan"}
}

type createReq struct {
	Name      string  `json:"name"`
	Goal      string  `json:"goal"`
	StartDate *string `json:"start_date"`
	EndDate   *string `json:"end_date"`
}

func (h *Handlers) create(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, projectNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var req createReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var in Input
	if in.Name, e = normalizeName(req.Name); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if in.Goal, e = normalizeGoal(req.Goal); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if in.StartDate, e = parseDate(req.StartDate); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if in.EndDate, e = parseDate(req.EndDate); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out Cycle
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
			return e
		}
		out, err = Create(ctx, tx, pid, in, user.ID, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, out)
}

type patchReq struct {
	Name      *string           `json:"name"`
	Goal      items.Opt[string] `json:"goal"`
	StartDate items.Opt[string] `json:"start_date"`
	EndDate   items.Opt[string] `json:"end_date"`
}

func (h *Handlers) patch(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, cycleNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var req patchReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out Cycle
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if err := h.lockProject(ctx, tx, user, id); err != nil {
			return err
		}
		var err error
		// Gone while we waited for the project lock: 404 as well.
		out, err = Update(ctx, tx, id, Patch(req), user.ID, cmid)
		if errors.Is(err, ErrNotFound) {
			return cycleNotFound()
		}
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// lockProject resolves the cycle's project, then takes the project lock and
// checks write access; a hidden project looks like an unknown cycle.
func (h *Handlers) lockProject(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID) error {
	pid, err := dbq.New(tx).GetCycleProjectID(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return cycleNotFound()
	}
	if err != nil {
		return err
	}
	if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
		if e.Status == http.StatusNotFound {
			return cycleNotFound()
		}
		return e
	}
	return nil
}

func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, cycleNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if err := h.lockProject(ctx, tx, user, id); err != nil {
			return err
		}
		err := Remove(ctx, tx, id, user.ID, cmid)
		if errors.Is(err, ErrNotFound) {
			return cycleNotFound()
		}
		return err
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type carryOverReq struct {
	ToCycleID *uuid.UUID `json:"to_cycle_id"`
}

func (h *Handlers) carryOver(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, cycleNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var req carryOverReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var moved int
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if err := h.lockProject(ctx, tx, user, id); err != nil {
			return err
		}
		if req.ToCycleID == nil {
			return errTarget()
		}
		var err error
		moved, err = CarryOver(ctx, tx, id, *req.ToCycleID, wib.Today(h.now()), user.ID, cmid)
		if errors.Is(err, ErrNotFound) {
			return cycleNotFound()
		}
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]int{"moved": moved})
}

// burndown serves GET /api/cycles/{id}/burndown?metric=points|count (absent:
// the default metric). A hidden project looks like an unknown cycle.
func (h *Handlers) burndown(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, cycleNotFound())
		return
	}
	metric := r.URL.Query().Get("metric")
	if metric != "" && metric != MetricPoints && metric != MetricCount {
		httpx.WriteError(w, unprocessable("invalid_metric", "Pilihan grafik tidak dikenal. Pilih Poin atau Jumlah task."))
		return
	}
	now := h.now()
	var out Burndown
	err = db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		c, err := q.GetCycle(ctx, id)
		if errors.Is(err, pgx.ErrNoRows) {
			return cycleNotFound()
		}
		if err != nil {
			return err
		}
		if e := projects.Require(ctx, q, user, c.ProjectID); e != nil {
			if e.Status == http.StatusNotFound {
				return cycleNotFound()
			}
			return e
		}
		cyc := toDTO(c.ID, c.ProjectID, c.Name, c.Goal, c.StartDate, c.EndDate, c.Version, c.CreatedAt)
		hist, err := loadHistory(ctx, q, []Cycle{cyc}, now)
		if err != nil {
			return err
		}
		out, err = burndownOf(cyc, now, metric, hist)
		return err
	})
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// progress serves GET /api/projects/{id}/progress.
func (h *Handlers) progress(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, projectNotFound())
		return
	}
	if e := projects.RefuseSystemToken(user, pid); e != nil {
		httpx.WriteError(w, e)
		return
	}
	now := h.now()
	var out Progress
	err = db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := projects.Require(ctx, q, user, pid); e != nil {
			return e
		}
		var err error
		out, err = LoadProgress(ctx, q, pid, now, &h.ended)
		return err
	})
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}
