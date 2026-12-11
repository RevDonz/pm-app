// Package intake serves the intake actions (spec §5.5). The requests
// themselves are work_items with intake_state set: they are created through
// POST /api/projects/{id}/items with "intake": true (package items), listed in
// snapshot.intake, and moved only by the intake functions of package
// workflow. Every action answers {id, version} (never a DTO: the client
// applies the event echo to its store).
package intake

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
	"pmapp/internal/workflow"
)

// Handlers serves the intake endpoints.
type Handlers struct {
	sessions *auth.Sessions
	wf       *workflow.Service
	mut      *mutation.Runner
}

// NewHandlers returns the intake handlers; d may be nil.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, wf *workflow.Service, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{sessions: sessions, wf: wf,
		mut: mutation.NewRunner(pool, notify, "intake").WithErrorMapper(mapError)}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/items/{id}/intake/accept", h.accept)
	})
}

func itemNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "item_not_found", Message: "Task tidak ditemukan"}
}

func errInvalidStatus() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_status", Message: "Status tidak valid"}
}

// mapError answers items.ErrNotFound (the item was deleted between the plain
// project read and the item lock) as 404 item_not_found.
func mapError(err error) (int, any, bool) {
	if !errors.Is(err, items.ErrNotFound) {
		return 0, nil, false
	}
	e := itemNotFound()
	return e.Status, map[string]any{"error": map[string]string{"code": e.Code, "message": e.Message}}, true
}

// versionResp is the answer of every intake action.
type versionResp struct {
	ID      uuid.UUID `json:"id"`
	Version int64     `json:"version"`
}

type acceptReq struct {
	StatusID   *uuid.UUID `json:"status_id"`
	AssignToMe bool       `json:"assign_to_me"`
}

// accept serves POST /api/items/{id}/intake/accept {"status_id",
// "assign_to_me"}: workflow.AcceptIntake for the session user. A hidden or
// unknown item is 404 item_not_found, the same answer either way.
func (h *Handlers) accept(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, itemNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var req acceptReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if req.StatusID == nil {
		httpx.WriteError(w, errInvalidStatus())
		return
	}
	var out versionResp
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if err := begin(ctx, tx, user, itemID); err != nil {
			return err
		}
		ver, err := h.wf.AcceptIntake(ctx, tx, workflow.AcceptInput{
			ItemID: itemID, StatusID: *req.StatusID, AssignToMe: req.AssignToMe,
			Actor:            items.Actor{UserID: &user.ID, Label: user.Name, Kind: "member"},
			ClientMutationID: cmid,
		})
		if err != nil {
			return err
		}
		out = versionResp{ID: itemID, Version: ver}
		return nil
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// begin resolves the item's project with a plain read (project_id is
// immutable) and authorises the user with RequireWrite, which locks the
// project row first; the workflow function locks the item after it. A hidden
// project answers 404 item_not_found, like an unknown item.
func begin(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID) error {
	pid, err := dbq.New(tx).GetItemProjectID(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return itemNotFound()
	}
	if err != nil {
		return err
	}
	if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
		if e.Status == http.StatusNotFound {
			return itemNotFound()
		}
		return e
	}
	return nil
}
