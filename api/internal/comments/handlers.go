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
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/projects"
)

// Handlers serves the comment endpoints.
type Handlers struct {
	pool       *pgxpool.Pool
	sessions   *auth.Sessions
	svc        *Service
	dispatcher *events.Dispatcher // may be nil
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, svc *Service, d *events.Dispatcher) *Handlers {
	return &Handlers{pool: pool, sessions: sessions, svc: svc, dispatcher: d}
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

func itemNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "item_not_found", Message: "Task tidak ditemukan"}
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

func (h *Handlers) run(w http.ResponseWriter, r *http.Request, fn func(ctx context.Context, tx pgx.Tx) error) bool {
	err := db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		db.OnCommit(ctx, h.dispatcher.Notify) // nil-safe; items/workflow emit helpers do not wake it
		return fn(ctx, tx)
	})
	if err == nil {
		return true
	}
	var he *httpx.Error
	if errors.As(err, &he) {
		httpx.WriteError(w, he)
		return false
	}
	slog.Error("comments: request failed", "method", r.Method, "path", r.URL.Path, "err", err)
	httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
	return false
}

func mutationID(r *http.Request) (string, *httpx.Error) {
	id := r.Header.Get("X-Client-Mutation-Id")
	if len(id) > 64 {
		return "", unprocessable("invalid_mutation_id", "X-Client-Mutation-Id maksimal 64 karakter")
	}
	return id, nil
}

type createReq struct {
	Body        json.RawMessage `json:"body"`
	ToRequester bool            `json:"to_requester"`
}

func (h *Handlers) create(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, itemNotFound())
		return
	}
	pid, err := dbq.New(h.pool).GetItemProjectID(r.Context(), itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, itemNotFound())
		return
	}
	if err != nil {
		slog.Error("comments: item project", "err", err)
		httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
		return
	}
	cmid, e := mutationID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var req createReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out Comment
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if e := projects.RequireWrite(ctx, tx, user, pid); e != nil {
			return hide(e, itemNotFound)
		}
		if _, err := dbq.New(tx).LockItem(ctx, itemID); errors.Is(err, pgx.ErrNoRows) {
			return itemNotFound()
		} else if err != nil {
			return err
		}
		var err error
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
	cmid, e := mutationID(r)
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
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) error {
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
	cmid, e := mutationID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) error {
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
