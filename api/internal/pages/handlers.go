package pages

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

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
// the project (projects.Require); writing goes through mutation.RequirePagesWrite
// (project lock, visibility, not archived). sessions must be the instance
// server.New builds, so session/token policy set on it reaches these routes.
type Handlers struct {
	pool       *pgxpool.Pool
	sessions   *auth.Sessions
	mut        *mutation.Runner
	collab     CollabConfig
	tokenLimit *httpx.RateLimiter
	now        func() time.Time
	baseURL    string // the origin public share links start with
}

// NewHandlers returns the page handlers; d may be nil.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, mut: mutation.NewRunner(pool, notify, "pages").WithErrorMapper(shareErrors),
		tokenLimit: httpx.NewRateLimiter(CollabTokensPerMinute), now: time.Now}
}

// WithCollab sets the collab configuration (disabled until called with
// Enabled: POST /api/pages/{id}/collab-token answers 503 collab_disabled,
// pages stay readable, G50). It returns h.
func (h *Handlers) WithCollab(c CollabConfig) *Handlers {
	h.collab = c
	return h
}

// WithBaseURL sets the public origin of share links. It returns h.
func (h *Handlers) WithBaseURL(u string) *Handlers {
	h.baseURL = u
	return h
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/projects/{id}/pages", h.list)
		r.Post("/projects/{id}/pages", h.create)
		r.Get("/pages/{id}", h.get)
		r.Patch("/pages/{id}", h.patch)
		r.Delete("/pages/{id}", h.delete)
		r.Post("/pages/{id}/restore", h.restore)
		r.Get("/projects/{id}/pages/trash", h.trash)
		r.Get("/pages/{id}/revisions", h.revisions)
		r.Get("/page-revisions/{id}", h.revision)
		r.Post("/pages/{id}/collab-token", h.collabToken)
		r.Get("/pages/{id}/share", h.getShare)
		r.Post("/pages/{id}/share", h.enableShare)
		r.Delete("/pages/{id}/share", h.disableShare)
	})
}

// collabToken issues a collab token and its grant (§5.6.3): session
// principals only (P8: no session, 401), collab enabled (503), at most
// CollabTokensPerMinute per user (429), then one transaction (see
// issueCollabToken).
func (h *Handlers) collabToken(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, ErrPageNotFound())
		return
	}
	if user.SessionID == uuid.Nil {
		httpx.WriteError(w, errNoSession())
		return
	}
	if !h.collab.Enabled || len(h.collab.TokenSecret) == 0 {
		httpx.WriteError(w, errCollabDisabled())
		return
	}
	if !h.tokenLimit.Allow(user.ID.String()) {
		httpx.WriteError(w, httpx.ErrRateLimited())
		return
	}
	var out CollabToken
	if err := db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		out, err = issueCollabToken(ctx, tx, h.collab.TokenSecret, user, id, h.now())
		return err
	}); err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, out)
}

// read runs fn in one REPEATABLE READ transaction and writes its error the
// way mutations do (mapped *httpx.Error, else a logged 500).
func (h *Handlers) read(w http.ResponseWriter, r *http.Request, fn func(ctx context.Context, q *dbq.Queries) error) bool {
	err := db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		return fn(ctx, dbq.New(tx))
	})
	if err != nil {
		h.mut.WriteError(w, r, err)
		return false
	}
	return true
}

func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) {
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
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := requirePageWrite(ctx, tx, user, id); err != nil {
			return err
		}
		return Delete(ctx, tx, user, id, cmid)
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handlers) restore(w http.ResponseWriter, r *http.Request) {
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
	var out Meta
	var moved bool
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		// The page may be in the trash: resolve its project whatever its state.
		pid, err := mutation.RequireEntityWrite(ctx, tx, user, func(q *dbq.Queries) (uuid.UUID, error) {
			return q.GetPageProjectIDAny(ctx, id)
		}, ErrPageNotFound, mutation.RequirePagesWrite)
		if err != nil {
			return err
		}
		out, moved, err = Restore(ctx, tx, pid, id, user, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"page": out, "moved_to_top": moved})
}

func (h *Handlers) trash(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, mutation.ErrProjectNotFound())
		return
	}
	var out []TrashedMeta
	if !h.read(w, r, func(ctx context.Context, q *dbq.Queries) error {
		if e := projects.Require(ctx, q, user, pid); e != nil {
			return e
		}
		out, err = listTrash(ctx, q, pid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"pages": out})
}

func (h *Handlers) revisions(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, ErrPageNotFound())
		return
	}
	var out []Revision
	if !h.read(w, r, func(ctx context.Context, q *dbq.Queries) error {
		out, err = listRevisions(ctx, q, user, id)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"revisions": out})
}

func (h *Handlers) revision(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, ErrPageNotFound())
		return
	}
	var ref RevisionRef
	var content json.RawMessage
	if !h.read(w, r, func(ctx context.Context, q *dbq.Queries) error {
		ref, content, err = getRevision(ctx, q, user, id)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"revision": ref, "content": content})
}

func (h *Handlers) list(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, mutation.ErrProjectNotFound())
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
		httpx.WriteError(w, mutation.ErrProjectNotFound())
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
		if e := mutation.RequirePagesWrite(ctx, tx, user, pid); e != nil {
			return e
		}
		out, err = Create(ctx, tx, pid, in, user, cmid)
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
		if errors.Is(err, pgx.ErrNoRows) {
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
		out = getResp{Page: toMeta(row), Content: content, Mode: ModeWrite}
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
		if _, err := requirePageWrite(ctx, tx, user, id); err != nil {
			return err
		}
		out, err = Update(ctx, tx, id, p, user, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"page": out})
}

// requirePageWrite is the write prologue of one live page (see
// mutation.RequireEntityWrite): a missing or deleted page and a hidden
// project are all 404 page_not_found; 409 project_archived passes through.
// It returns the page's project id; the caller locks the page row next.
func requirePageWrite(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID) (uuid.UUID, error) {
	return mutation.RequireEntityWrite(ctx, tx, user, func(q *dbq.Queries) (uuid.UUID, error) {
		return q.GetLivePageProjectID(ctx, id)
	}, ErrPageNotFound, mutation.RequirePagesWrite)
}
