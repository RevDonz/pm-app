package views

import (
	"context"
	"encoding/json"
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
	"pmapp/internal/mutation"
)

// Handlers serves GET/POST /api/projects/{id}/views, PATCH and DELETE
// /api/views/{id}.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	shared   *mutation.Runner // wakes the dispatcher: shared views emit events
	personal *mutation.Runner // no events, no dispatcher
	pub      UserPublisher    // may be nil
}

// NewHandlers returns the view handlers; d and pub may be nil.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher, pub UserPublisher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, pub: pub,
		shared:   mutation.NewRunner(pool, notify, "views"),
		personal: mutation.NewRunner(pool, nil, "views")}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/projects/{id}/views", h.list)
		r.Post("/projects/{id}/views", h.create)
		r.Patch("/views/{id}", h.patch)
		r.Delete("/views/{id}", h.delete)
	})
}

type viewResp struct {
	View DTO `json:"view"`
}

// list serves GET /api/projects/{id}/views?scope=personal: the user's own
// personal views (shared views are in the snapshot).
func (h *Handlers) list(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, errProjectNotFound())
		return
	}
	if s := r.URL.Query().Get("scope"); s != "" && s != ScopePersonal {
		httpx.WriteError(w, errScope())
		return
	}
	out, err := ListPersonal(r.Context(), dbq.New(h.pool), pid, user.ID)
	if err != nil {
		h.personal.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string][]DTO{"views": out})
}

type createReq struct {
	Name   string          `json:"name"`
	Scope  string          `json:"scope"`
	Filter json.RawMessage `json:"filter"`
	Layout string          `json:"layout"`
	Sort   json.RawMessage `json:"sort"`
}

func (h *Handlers) create(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, errProjectNotFound())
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
	in := Input{Scope: req.Scope, Layout: req.Layout}
	if in.Name, e = normalizeName(req.Name); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if in.Scope != ScopePersonal && in.Scope != ScopeShared {
		httpx.WriteError(w, errScope())
		return
	}
	if e := checkLayout(in.Layout); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if req.Sort != nil {
		if in.Sort, e = parseSort(req.Sort); e != nil {
			httpx.WriteError(w, e)
			return
		}
	}
	if in.Spec, in.Filter, e = parseFilter(req.Filter); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out DTO
	if in.Scope == ScopePersonal {
		if !h.personal.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
			out, err = CreatePersonal(ctx, tx, h.pub, pid, user.ID, in)
			return err
		}) {
			return
		}
	} else if !h.shared.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
			return e
		}
		out, err = CreateShared(ctx, tx, pid, user.ID, in, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, viewResp{out})
}

// patchReq has no scope or owner: they never change, and an unknown field is
// 400 invalid_json.
type patchReq struct {
	Name   *string `json:"name"`
	Filter optRaw  `json:"filter"` // null is an invalid filter
	Layout *string `json:"layout"`
	Sort   optRaw  `json:"sort"` // absent: keep; null: clear
}

// optRaw is a JSON value that remembers whether its key was present,
// null included (a json.RawMessage field reads null as absent).
type optRaw struct {
	set bool
	raw json.RawMessage
}

func (o *optRaw) UnmarshalJSON(b []byte) error {
	o.set, o.raw = true, append(json.RawMessage(nil), b...)
	return nil
}

func (h *Handlers) patch(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, errNotFound())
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
	var p Patch
	if req.Name != nil {
		n, e := normalizeName(*req.Name)
		if e != nil {
			httpx.WriteError(w, e)
			return
		}
		p.Name = &n
	}
	if req.Layout != nil {
		if e := checkLayout(*req.Layout); e != nil {
			httpx.WriteError(w, e)
			return
		}
		p.Layout = req.Layout
	}
	if req.Sort.set {
		p.SetSort = true
		if p.Sort, e = parseSort(req.Sort.raw); e != nil {
			httpx.WriteError(w, e)
			return
		}
	}
	if req.Filter.set {
		s, b, e := parseFilter(req.Filter.raw)
		if e != nil {
			httpx.WriteError(w, e)
			return
		}
		p.Spec, p.Filter = &s, b
	}
	var out DTO
	if !h.run(w, r, user, id, func(ctx context.Context, tx pgx.Tx, cur dbq.SavedView) error {
		out, err = Update(ctx, tx, h.pub, cur, p, user.ID, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, viewResp{out})
}

func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, errNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !h.run(w, r, user, id, func(ctx context.Context, tx pgx.Tx, cur dbq.SavedView) error {
		return Remove(ctx, tx, h.pub, cur, user.ID, cmid)
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// run authorises a change of view id and runs fn with the view as read in
// the transaction. The scope (which never changes) picks the door: a shared
// view takes RequireWrite on its project as the tx's first statement (a
// hidden project answers view_not_found, an archived one 409
// project_archived); a personal view only its owner's visibility check, no
// project lock. Unknown, foreign personal and hidden views all answer 404
// view_not_found.
func (h *Handlers) run(w http.ResponseWriter, r *http.Request, user auth.User, id uuid.UUID,
	fn func(ctx context.Context, tx pgx.Tx, cur dbq.SavedView) error) bool {
	pre, err := dbq.New(h.pool).GetView(r.Context(), id)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, errNotFound())
		return false
	}
	if err != nil {
		h.personal.WriteError(w, r, err)
		return false
	}
	if pre.Scope == ScopePersonal {
		return h.personal.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
			cur, err := load(ctx, dbq.New(tx), id, user.ID)
			if err != nil {
				return err
			}
			return fn(ctx, tx, cur)
		})
	}
	return h.shared.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if e := mutation.RequireWrite(ctx, tx, user, pre.ProjectID); e != nil {
			if e.Status == http.StatusNotFound {
				return errNotFound()
			}
			return e
		}
		cur, err := load(ctx, dbq.New(tx), id, user.ID)
		if err != nil {
			return err
		}
		return fn(ctx, tx, cur)
	})
}
