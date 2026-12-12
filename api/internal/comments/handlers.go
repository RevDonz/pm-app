package comments

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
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
	"pmapp/internal/projects"
)

// Handlers serves the comment endpoints.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	svc      *Service
	mut      *mutation.Runner
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, svc *Service, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, svc: svc, mut: mutation.NewRunner(pool, notify, "comments")}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/items/{id}/comments", h.create)
		r.Patch("/comments/{id}", h.edit)
		r.Delete("/comments/{id}", h.delete)
	})
}

func commentNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "comment_not_found", Message: "Komentar tidak ditemukan"}
}

func forbidden() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Hanya penulis yang bisa mengubah komentar"}
}

// hide turns the project-level 404 into the entity-level one, so a hidden and
// an unknown entity look the same.
func hide(e *httpx.Error, notFound func() *httpx.Error) error {
	if e.Status == http.StatusNotFound {
		return notFound()
	}
	return e
}

type createReq struct {
	Body        json.RawMessage `json:"body"`
	ToRequester bool            `json:"to_requester"`
}

func (h *Handlers) create(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, mutation.ErrItemNotFound())
		return
	}
	cmid, e := mutation.ID(r) // the same answer for every item, so no oracle
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	// The body is answered only after the item is found and writable by the
	// principal: a hidden item answers like a missing one, whatever the body.
	var req createReq
	bodyErr := httpx.DecodeJSON(r, &req)
	var out Comment
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		pid, err := dbq.New(tx).GetItemProjectID(ctx, itemID)
		if errors.Is(err, pgx.ErrNoRows) {
			return mutation.ErrItemNotFound()
		}
		if err != nil {
			return err
		}
		if e := projects.RequireWrite(ctx, tx, user, pid); e != nil {
			return hide(e, mutation.ErrItemNotFound)
		}
		if _, err := dbq.New(tx).LockItemLean(ctx, itemID); errors.Is(err, pgx.ErrNoRows) {
			return mutation.ErrItemNotFound()
		} else if err != nil {
			return err
		}
		if bodyErr != nil {
			return bodyErr
		}
		// G61: a token never emails the requester (decided after visibility,
		// so it is no existence oracle).
		if user.Token != nil && req.ToRequester {
			return auth.TokenNotAllowed("")
		}
		out, err = h.svc.Create(ctx, tx, user, itemID, req.Body, req.ToRequester, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, out)
}

// lockOwn runs the prologue of edit and delete: project row, then the comment
// row. Only the author of a member comment passes.
func (h *Handlers) lockOwn(ctx context.Context, tx pgx.Tx, user auth.User, pid, id uuid.UUID) (dbq.LockCommentRow, error) {
	if e := projects.RequireWrite(ctx, tx, user, pid); e != nil {
		return dbq.LockCommentRow{}, hide(e, commentNotFound)
	}
	cur, err := dbq.New(tx).LockComment(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return dbq.LockCommentRow{}, commentNotFound()
	}
	if err != nil {
		return dbq.LockCommentRow{}, err
	}
	if cur.Kind != "member" || cur.AuthorUserID == nil || *cur.AuthorUserID != user.ID {
		return dbq.LockCommentRow{}, forbidden()
	}
	return cur, nil
}

// commentProject resolves the project of a comment with a plain read.
func (h *Handlers) commentProject(w http.ResponseWriter, r *http.Request) (id, pid uuid.UUID, ok bool) {
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, commentNotFound())
		return uuid.Nil, uuid.Nil, false
	}
	ref, err := dbq.New(h.pool).GetCommentRef(r.Context(), id)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, commentNotFound())
		return uuid.Nil, uuid.Nil, false
	}
	if err != nil {
		slog.Error("comments: comment ref", "err", err)
		httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
		return uuid.Nil, uuid.Nil, false
	}
	return id, ref.ProjectID, true
}

func (h *Handlers) edit(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, pid, ok := h.commentProject(w, r)
	if !ok {
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var req struct {
		Body json.RawMessage `json:"body"`
	}
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out Comment
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		cur, err := h.lockOwn(ctx, tx, user, pid, id)
		if err != nil {
			return err
		}
		out, err = h.svc.Edit(ctx, tx, user, pid, cur, req.Body, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, pid, ok := h.commentProject(w, r)
	if !ok {
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		cur, err := h.lockOwn(ctx, tx, user, pid, id)
		if err != nil {
			return err
		}
		return h.svc.Delete(ctx, tx, user, pid, cur, cmid)
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
