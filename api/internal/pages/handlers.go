package pages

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
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
)

// Handlers serves the page metadata endpoints. Reading needs view access to
// the project (projects.Require); writing goes through mutation.RequireWrite
// (project lock, visibility, not archived). sessions must be the instance
// server.New builds, so session/token policy set on it reaches these routes.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	mut      *mutation.Runner
}

// NewHandlers returns the page handlers; d may be nil.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, mut: mutation.NewRunner(pool, notify, "pages")}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/projects/{id}/pages", h.list)
		r.Post("/projects/{id}/pages", h.create)
		r.Get("/pages/{id}", h.get)
		r.Patch("/pages/{id}", h.patch)
	})
}

func (h *Handlers) list(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, projectNotFound())
		return
	}
	out := []Meta{}
	err = db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := projects.Require(ctx, q, user, pid); e != nil {
			return e
		}
		rows, err := q.ListProjectPages(ctx, pid)
		if err != nil {
			return err
		}
		for _, row := range rows {
			out = append(out, toMeta(row))
		}
		return nil
	})
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"pages": out})
}

type createReq struct {
	Title    string     `json:"title"`
	ParentID *uuid.UUID `json:"parent_id"`
	AfterID  *uuid.UUID `json:"after_id"`
	BeforeID *uuid.UUID `json:"before_id"`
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
	in := CreateInput{ParentID: req.ParentID, AfterID: req.AfterID, BeforeID: req.BeforeID}
	if in.Title, e = NormalizeTitle(req.Title); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out Meta
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
			return e
		}
		out, err = Create(ctx, tx, pid, in, user.ID, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{"page": out})
}

// Page modes of GET /api/pages/{id}: write unless the project is archived.
const (
	ModeWrite = "write"
	ModeRead  = "read"
)

type getResp struct {
	Page    Meta            `json:"page"`
	Content json.RawMessage `json:"content"` // null: never edited
	Mode    string          `json:"mode"`
}

func (h *Handlers) get(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, ErrPageNotFound())
		return
	}
	var out getResp
	// One snapshot: the metadata, the content and the archived flag agree.
	err = db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		row, err := q.GetPageMeta(ctx, id)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && row.DeletedAt.Valid) {
			return ErrPageNotFound()
		}
		if err != nil {
			return err
		}
		if e := projects.Require(ctx, q, user, row.ProjectID); e != nil {
			if e.Status == http.StatusNotFound {
				return ErrPageNotFound()
			}
			return e
		}
		p, err := q.GetProject(ctx, row.ProjectID)
		if err != nil {
			return err
		}
		content, err := q.GetPageContent(ctx, id)
		if err != nil {
			return err
		}
		out = getResp{Page: toMeta(dbq.ListProjectPagesRow{
			ID: row.ID, ProjectID: row.ProjectID, ParentID: row.ParentID, Title: row.Title, SortKey: row.SortKey,
			Version: row.Version, ContentRev: row.ContentRev, HasContent: row.HasContent,
			CreatedBy: row.CreatedBy, CreatedAt: row.CreatedAt, UpdatedBy: row.UpdatedBy, UpdatedAt: row.UpdatedAt,
			ContentUpdatedBy: row.ContentUpdatedBy, ContentUpdatedAt: row.ContentUpdatedAt,
		}), Content: content, Mode: ModeWrite}
		if p.ArchivedAt.Valid {
			out.Mode = ModeRead
		}
		return nil
	})
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

type patchReq struct {
	Title    *string              `json:"title"`
	ParentID httpx.Opt[uuid.UUID] `json:"parent_id"`
	AfterID  *uuid.UUID           `json:"after_id"`
	BeforeID *uuid.UUID           `json:"before_id"`
}

func (h *Handlers) patch(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, ErrPageNotFound())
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
	p := Patch{ParentID: req.ParentID, AfterID: req.AfterID, BeforeID: req.BeforeID}
	if req.Title != nil {
		t, e := NormalizeTitle(*req.Title)
		if e != nil {
			httpx.WriteError(w, e)
			return
		}
		p.Title = &t
	}
	var out Meta
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if err := h.requirePageWrite(ctx, tx, user, id); err != nil {
			return err
		}
		out, err = Update(ctx, tx, id, p, user.ID, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"page": out})
}

// requirePageWrite resolves the page's project with a plain read (project_id
// never changes), then authorises with mutation.RequireWrite, which takes
// the project lock first; the caller locks the page row after it. A missing
// page and a hidden project are both 404 page_not_found; 409
// project_archived passes through.
func (h *Handlers) requirePageWrite(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID) error {
	pid, err := dbq.New(tx).GetPageProjectID(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrPageNotFound()
	}
	if err != nil {
		return err
	}
	if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
		if e.Status == http.StatusNotFound {
			return ErrPageNotFound()
		}
		return e
	}
	return nil
}
