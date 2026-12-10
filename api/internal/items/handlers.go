package items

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

// Handlers serves the item endpoints.
type Handlers struct {
	pool       *pgxpool.Pool
	sessions   *auth.Sessions
	dispatcher *events.Dispatcher // may be nil
	hooks      Hooks
	comments   func(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) ([]any, error) // nil: no comments
}

// WithCommentLoader sets how GET /items/{id} loads the item's comments (the
// comments package imports items, so it is injected). It returns h.
func (h *Handlers) WithCommentLoader(f func(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) ([]any, error)) *Handlers {
	h.comments = f
	return h
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher, hooks Hooks) *Handlers {
	return &Handlers{pool: pool, sessions: sessions, dispatcher: d, hooks: hooks}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/projects/{id}/items", h.create)
		r.Get("/items/{id}", h.get)
		r.Patch("/items/{id}", h.patch)
		r.Delete("/items/{id}", h.delete)
	})
}

// run executes fn in a transaction and writes the error it returns. It reports
// whether fn succeeded.
func (h *Handlers) run(w http.ResponseWriter, r *http.Request, fn func(ctx context.Context, tx pgx.Tx) error) bool {
	err := db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		if h.dispatcher != nil {
			db.OnCommit(ctx, h.dispatcher.Notify)
		}
		return fn(ctx, tx)
	})
	if err == nil {
		return true
	}
	h.writeErr(w, r, err)
	return false
}

func (h *Handlers) writeErr(w http.ResponseWriter, r *http.Request, err error) {
	var vc versionConflict
	if errors.As(err, &vc) {
		httpx.WriteJSON(w, http.StatusConflict, map[string]any{
			"error": map[string]string{"code": "version_conflict", "message": "Task sudah diubah orang lain. Muat ulang lalu coba lagi."},
			"item":  vc.item,
		})
		return
	}
	var he *httpx.Error
	if errors.As(err, &he) {
		httpx.WriteError(w, he)
		return
	}
	slog.Error("items: request failed", "method", r.Method, "path", r.URL.Path, "err", err)
	httpx.WriteError(w, internalErr())
}

// mutationID reads the optional X-Client-Mutation-Id header (max 64 chars).
func mutationID(r *http.Request) (string, *httpx.Error) {
	id := r.Header.Get("X-Client-Mutation-Id")
	if len(id) > maxMutationIDLen {
		return "", unprocessable("invalid_mutation_id", "X-Client-Mutation-Id maksimal 64 karakter")
	}
	return id, nil
}

// hidden maps the project-level 404 to the item-level one so a hidden item and
// an unknown item look the same.
func hidden(e *httpx.Error) error {
	if e.Status == http.StatusNotFound {
		return itemNotFound()
	}
	return e
}

// itemProject resolves the project of an item with a plain read. project_id is immutable.
func (h *Handlers) itemProject(w http.ResponseWriter, r *http.Request) (itemID, projectID uuid.UUID, ok bool) {
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, itemNotFound())
		return uuid.Nil, uuid.Nil, false
	}
	projectID, err = dbq.New(h.pool).GetItemProjectID(r.Context(), itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, itemNotFound())
		return uuid.Nil, uuid.Nil, false
	}
	if err != nil {
		h.writeErr(w, r, err)
		return uuid.Nil, uuid.Nil, false
	}
	return itemID, projectID, true
}

type createReq struct {
	Type           string      `json:"type"`
	Title          string      `json:"title"`
	StatusID       *uuid.UUID  `json:"status_id"`
	Priority       string      `json:"priority"`
	AssigneeIDs    []uuid.UUID `json:"assignee_ids"`
	LabelIDs       []uuid.UUID `json:"label_ids"`
	DueDate        *string     `json:"due_date"`
	RequesterName  string      `json:"requester_name"`
	RequesterEmail string      `json:"requester_email"`
	SortKey        string      `json:"sort_key"`
}

func (h *Handlers) create(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusNotFound, Code: "project_not_found", Message: "Proyek tidak ditemukan"})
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
	in := InsertInput{ProjectID: pid, CreatedBy: user.ID, StatusID: req.StatusID, SortKey: req.SortKey, ClientMutationID: cmid,
		Type: req.Type, Priority: req.Priority}
	if in.Title, e = normalizeTitle(req.Title); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if in.Type == "" {
		in.Type = "task"
	}
	if e := validType(in.Type); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if in.Priority == "" {
		in.Priority = "none"
	}
	if e := validPriority(in.Priority); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if req.DueDate != nil {
		if in.DueDate, e = parseDueDate(*req.DueDate); e != nil {
			httpx.WriteError(w, e)
			return
		}
	}
	if in.SortKey != "" {
		if e := validSortKey(in.SortKey); e != nil {
			httpx.WriteError(w, e)
			return
		}
	}
	if in.RequesterName, e = normalizeRequesterName(req.RequesterName); e != nil {
		httpx.WriteError(w, e)
		return
	}
	email, err := NormalizeRequesterEmail(req.RequesterEmail)
	if err != nil {
		h.writeErr(w, r, err)
		return
	}
	in.RequesterEmail = email
	if in.AssigneeIDs, e = dedupeIDs(req.AssigneeIDs, "invalid_assignee", "Penerima tugas tidak valid"); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if in.LabelIDs, e = dedupeIDs(req.LabelIDs, "invalid_label", "Label tidak valid"); e != nil {
		httpx.WriteError(w, e)
		return
	}

	var out DTO
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if e := projects.RequireWrite(ctx, tx, user, pid); e != nil {
			return e
		}
		q := dbq.New(tx)
		if in.StatusID != nil {
			st, err := q.GetStatusInfo(ctx, *in.StatusID)
			if errors.Is(err, pgx.ErrNoRows) || (err == nil && st.ProjectID != pid) {
				return unprocessable("invalid_status", "Status tidak valid")
			}
			if err != nil {
				return err
			}
			switch st.Category {
			case "awaiting_confirmation", "done", "cancelled":
				return unprocessable("invalid_initial_status", "Buat task di kolom lain dulu, lalu pindahkan")
			}
		}
		if len(in.AssigneeIDs) > 0 {
			ok, err := q.ValidAssignees(ctx, dbq.ValidAssigneesParams{ProjectID: pid, UserIds: in.AssigneeIDs})
			if err != nil {
				return err
			}
			if len(ok) != len(in.AssigneeIDs) {
				return unprocessable("invalid_assignee", "Penerima tugas tidak valid")
			}
		}
		if len(in.LabelIDs) > 0 {
			ok, err := q.LabelsInProject(ctx, dbq.LabelsInProjectParams{ProjectID: pid, LabelIds: in.LabelIDs})
			if err != nil {
				return err
			}
			if len(ok) != len(in.LabelIDs) {
				return unprocessable("invalid_label", "Label tidak valid")
			}
		}
		// The event is emitted after the hooks so it carries what they changed.
		in.SkipEvent = true
		item, err := Insert(ctx, tx, in)
		if err != nil {
			return err
		}
		if len(item.AssigneeIDs) > 0 && h.hooks.OnAssigned != nil {
			actor := Actor{UserID: &user.ID, Label: user.Name, Kind: "member"}
			if err := h.hooks.OnAssigned(ctx, tx, item, item.AssigneeIDs, actor); err != nil {
				return err
			}
			if item, err = Load(ctx, q, item.ID); err != nil {
				return err
			}
		}
		if err := EmitItem(ctx, tx, item, events.ItemCreated, &user.ID, cmid); err != nil {
			return err
		}
		out = item
		return nil
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, out)
}

func (h *Handlers) get(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, pid, ok := h.itemProject(w, r)
	if !ok {
		return
	}
	var resp struct {
		Item     DTO        `json:"item"`
		Comments []any      `json:"comments"`
		Activity []Activity `json:"activity"`
	}
	err := db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := projects.Require(ctx, q, user, pid); e != nil {
			return hidden(e)
		}
		item, err := Load(ctx, q, itemID)
		if errors.Is(err, ErrNotFound) {
			return itemNotFound()
		}
		if err != nil {
			return err
		}
		act, err := ListActivity(ctx, q, itemID)
		if err != nil {
			return err
		}
		resp.Item, resp.Activity, resp.Comments = item, act, []any{}
		if h.comments != nil {
			if resp.Comments, err = h.comments(ctx, q, itemID); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		h.writeErr(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

// lockedItem runs the mutation prologue: RequireWrite on the project first,
// then the item row FOR UPDATE.
func lockedItem(ctx context.Context, tx pgx.Tx, user auth.User, pid, itemID uuid.UUID) (dbq.WorkItem, error) {
	if e := projects.RequireWrite(ctx, tx, user, pid); e != nil {
		return dbq.WorkItem{}, hidden(e)
	}
	row, err := dbq.New(tx).LockItem(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return dbq.WorkItem{}, itemNotFound()
	}
	return row, err
}

func (h *Handlers) patch(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, pid, ok := h.itemProject(w, r)
	if !ok {
		return
	}
	cmid, e := mutationID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var req patchReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if req.StatusID != nil {
		httpx.WriteError(w, unprocessable("use_move", "Ubah status lewat pemindahan kartu (move)"))
		return
	}
	var out DTO
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		cur, err := lockedItem(ctx, tx, user, pid, itemID)
		if err != nil {
			return err
		}
		out, err = applyPatch(ctx, tx, h, user, cur, req, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, pid, ok := h.itemProject(w, r)
	if !ok {
		return
	}
	cmid, e := mutationID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := lockedItem(ctx, tx, user, pid, itemID); err != nil {
			return err
		}
		q := dbq.New(tx)
		ver, err := q.SoftDeleteItem(ctx, itemID)
		if err != nil {
			return err
		}
		// A deleted item must not be confirmable, auto-closed or emailed.
		if err := q.RevokeRequesterLinks(ctx, itemID); err != nil {
			return err
		}
		if err := q.CancelPendingConfirmations(ctx, itemID); err != nil {
			return err
		}
		if err := q.CancelUnsentRequesterEmails(ctx, &itemID); err != nil {
			return err
		}
		payload, _ := json.Marshal(map[string]uuid.UUID{"id": itemID})
		_, err = events.Emit(ctx, tx, events.Event{
			ProjectID: pid, Type: events.ItemDeleted, EntityID: itemID, Version: ver,
			ClientMutationID: cmid, ActorUserID: &user.ID, Payload: payload,
		})
		return err
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
