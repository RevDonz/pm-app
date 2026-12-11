package statuses

import (
	"context"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
	"pmapp/internal/workflow"
)

// Handlers serves the status endpoints.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	wf       *workflow.Service
	mut      *mutation.Runner
}

// NewHandlers returns the status handlers; d may be nil. wf reassigns the
// items of a deleted status.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, wf *workflow.Service, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, wf: wf, mut: mutation.NewRunner(pool, notify, "statuses")}
}

// Mount registers the routes on r (the /api router). Changing statuses is
// admin only (403 forbidden) and needs write access to the project (404
// project_not_found / status_not_found when it is hidden, admins included).
// The usage counts are readable by anyone who can view the project: the
// read-only settings list of members shows them too.
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/projects/{id}/statuses/usage", h.usage)
		r.Group(func(r chi.Router) {
			r.Use(auth.RequireAdmin)
			r.Post("/projects/{id}/statuses", h.create)
			r.Put("/projects/{id}/statuses/order", h.reorder)
			r.Patch("/statuses/{id}", h.patch)
			r.Delete("/statuses/{id}", h.delete)
		})
	})
}

func projectNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "project_not_found", Message: "Proyek tidak ditemukan"}
}

func projectID(w http.ResponseWriter, r *http.Request) (uuid.UUID, bool) {
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, projectNotFound())
		return uuid.Nil, false
	}
	return id, true
}

type statusResp struct {
	Status projects.Status `json:"status"`
}

type listResp struct {
	Statuses []projects.Status `json:"statuses"`
}

func actorOf(r *http.Request, user auth.User) Actor {
	return Actor{UserID: user.ID, Label: user.Name, ClientMutationID: r.Header.Get("X-Client-Mutation-Id")}
}

// create serves POST /api/projects/{id}/statuses {name, category, color}.
func (h *Handlers) create(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, ok := projectID(w, r)
	if !ok {
		return
	}
	var req struct {
		Name     string `json:"name"`
		Category string `json:"category"`
		Color    string `json:"color"`
	}
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out projects.Status
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		// 404 before validation errors, so hidden projects stay hidden.
		if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
			return e
		}
		var err error
		out, err = Create(ctx, tx, pid, CreateInput{Name: req.Name, Category: req.Category, Color: req.Color}, actorOf(r, user))
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, statusResp{Status: out})
}

// patch serves PATCH /api/statuses/{id} {name?, color?, category?}.
func (h *Handlers) patch(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	sid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, ErrNotFound())
		return
	}
	var p Patch
	if e := httpx.DecodeJSON(r, &p); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out projects.Status
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		st, e := LockForWrite(ctx, tx, user, sid)
		if e != nil {
			return e
		}
		if e := p.Validate(); e != nil {
			return e
		}
		var err error
		out, err = Update(ctx, tx, st, p, actorOf(r, user))
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, statusResp{Status: out})
}

// delete serves DELETE /api/statuses/{id}?move_to=<statusId> and answers
// 204. The target is a query parameter, not a body (spec §5.1); an empty
// status needs none. In one tx: the project lock, the status row lock, the
// checks, workflow.ReassignStatus, the DELETE and status.updated (Delete).
func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	sid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, ErrNotFound())
		return
	}
	raw := r.URL.Query().Get("move_to")
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		// 404 before validation errors, so hidden statuses stay hidden.
		st, e := LockForWrite(ctx, tx, user, sid)
		if e != nil {
			return e
		}
		moveTo := uuid.Nil
		if raw != "" {
			id, err := uuid.Parse(raw)
			if err != nil || id == uuid.Nil {
				return errInvalidMoveTarget()
			}
			moveTo = id
		}
		return Delete(ctx, tx, h.wf, st, moveTo, actorOf(r, user))
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// LockForWrite resolves the status's project with a plain read (project_id
// is immutable), takes the project lock (mutation.RequireWrite), then
// re-reads and locks the status row. A missing status, or one of a project
// hidden from user, is 404 status_not_found.
func LockForWrite(ctx context.Context, tx pgx.Tx, user auth.User, statusID uuid.UUID) (dbq.Status, error) {
	q := dbq.New(tx)
	pid, err := q.GetStatusProjectID(ctx, statusID)
	if errors.Is(err, pgx.ErrNoRows) {
		return dbq.Status{}, ErrNotFound()
	}
	if err != nil {
		return dbq.Status{}, err
	}
	if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
		if e.Status == http.StatusNotFound {
			return dbq.Status{}, ErrNotFound()
		}
		return dbq.Status{}, e
	}
	st, err := q.LockStatus(ctx, statusID)
	if errors.Is(err, pgx.ErrNoRows) {
		return dbq.Status{}, ErrNotFound() // deleted before the project lock
	}
	if err != nil {
		return dbq.Status{}, err
	}
	return st, nil
}

// reorder serves PUT /api/projects/{id}/statuses/order {"status_ids":[…]}
// and answers the new list.
func (h *Handlers) reorder(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, ok := projectID(w, r)
	if !ok {
		return
	}
	var req struct {
		StatusIDs []uuid.UUID `json:"status_ids"`
	}
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out []projects.Status
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
			return e
		}
		var err error
		out, err = Reorder(ctx, tx, pid, req.StatusIDs, actorOf(r, user))
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, listResp{Statuses: out})
}

type usageRow struct {
	StatusID uuid.UUID `json:"status_id"`
	Items    int32     `json:"items"`
	Archived int32     `json:"archived"`
}

// usage serves GET /api/projects/{id}/statuses/usage: per status in position
// order, its non-deleted items (board, archived, intake) and how many of
// those are archived.
func (h *Handlers) usage(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, ok := projectID(w, r)
	if !ok {
		return
	}
	out := struct {
		Usage []usageRow `json:"usage"`
	}{Usage: []usageRow{}}
	err := db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := projects.Require(ctx, q, user, pid); e != nil {
			return e
		}
		rows, err := q.StatusUsage(ctx, pid)
		if err != nil {
			return err
		}
		for _, u := range rows {
			out.Usage = append(out.Usage, usageRow(u))
		}
		return nil
	})
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}
