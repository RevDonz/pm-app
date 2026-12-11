package cycles

import (
	"context"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/mutation"
)

// Handlers serves POST /api/projects/{id}/cycles and PATCH /api/cycles/{id}.
// Any member with write access may manage cycles (roadmap ruling).
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	mut      *mutation.Runner
}

// NewHandlers returns the cycle handlers; d may be nil.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, mut: mutation.NewRunner(pool, notify, "cycles")}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/projects/{id}/cycles", h.create)
		r.Patch("/cycles/{id}", h.patch)
	})
}

func projectNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "project_not_found", Message: "Proyek tidak ditemukan"}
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
