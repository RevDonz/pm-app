package modules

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

// Handlers serves POST /api/projects/{id}/modules, PATCH and DELETE
// /api/modules/{id}. Any member with write access may manage modules.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	mut      *mutation.Runner
}

// NewHandlers returns the module handlers; d may be nil.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, mut: mutation.NewRunner(pool, notify, "modules")}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/projects/{id}/modules", h.create)
		r.Patch("/modules/{id}", h.patch)
		r.Delete("/modules/{id}", h.delete)
	})
}

func projectNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "project_not_found", Message: "Proyek tidak ditemukan"}
}

func moduleNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "module_not_found", Message: "Modul tidak ditemukan"}
}

type createReq struct {
	Name        string     `json:"name"`
	Description string     `json:"description"`
	LeadUserID  *uuid.UUID `json:"lead_user_id"`
	StartDate   *string    `json:"start_date"`
	TargetDate  *string    `json:"target_date"`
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
	in := Input{LeadUserID: req.LeadUserID}
	if in.Name, e = normalizeName(req.Name); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if in.Description, e = normalizeDescription(req.Description); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if req.StartDate != nil {
		if in.StartDate, e = parseDate(*req.StartDate); e != nil {
			httpx.WriteError(w, e)
			return
		}
	}
	if req.TargetDate != nil {
		if in.TargetDate, e = parseDate(*req.TargetDate); e != nil {
			httpx.WriteError(w, e)
			return
		}
	}
	var out DTO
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
	Name        *string              `json:"name"`
	Description items.Opt[string]    `json:"description"`
	LeadUserID  items.Opt[uuid.UUID] `json:"lead_user_id"`
	StartDate   items.Opt[string]    `json:"start_date"`
	TargetDate  items.Opt[string]    `json:"target_date"`
}

func (h *Handlers) patch(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, moduleNotFound())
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
	var out DTO
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := h.lockedProject(ctx, tx, user, id); err != nil {
			return err
		}
		var err error
		out, err = Update(ctx, tx, id, Patch(req), user.ID, cmid)
		if errors.Is(err, ErrNotFound) {
			return moduleNotFound()
		}
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, moduleNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := h.lockedProject(ctx, tx, user, id); err != nil {
			return err
		}
		// Gone while we waited for the project lock: 404 as well.
		err := Remove(ctx, tx, id, user.ID, cmid)
		if errors.Is(err, ErrNotFound) {
			return moduleNotFound()
		}
		return err
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// lockedProject resolves the module's project, then takes the project lock
// and checks write access; a hidden project looks like an unknown module.
func (h *Handlers) lockedProject(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID) (uuid.UUID, error) {
	pid, err := dbq.New(tx).GetModuleProjectID(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, moduleNotFound()
	}
	if err != nil {
		return uuid.Nil, err
	}
	if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
		if e.Status == http.StatusNotFound {
			return uuid.Nil, moduleNotFound()
		}
		return uuid.Nil, e
	}
	return pid, nil
}
