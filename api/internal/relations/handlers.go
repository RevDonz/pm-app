package relations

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

// Handlers serves POST /api/items/{id}/relations and DELETE /api/relations/{id}.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	mut      *mutation.Runner
}

// NewHandlers returns the relation handlers; d may be nil.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, mut: mutation.NewRunner(pool, notify, "relations")}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/items/{id}/relations", h.create)
		r.Delete("/relations/{id}", h.delete)
	})
}

func relationNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "relation_not_found", Message: "Relasi tidak ditemukan"}
}

type createReq struct {
	Kind   string    `json:"kind"`
	ItemID uuid.UUID `json:"item_id"`
}

func (h *Handlers) create(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, mutation.ErrItemNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	// The body is answered only after the item is found and writable by the
	// principal: a hidden item answers like a missing one, whatever the body.
	var req createReq
	bodyErr := httpx.DecodeJSON(r, &req)
	var out DTO
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		pid, err := dbq.New(tx).GetItemProjectID(ctx, itemID)
		if errors.Is(err, pgx.ErrNoRows) {
			return mutation.ErrItemNotFound()
		}
		if err != nil {
			return err
		}
		if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
			if e.Status == http.StatusNotFound {
				return mutation.ErrItemNotFound()
			}
			return e
		}
		if bodyErr != nil {
			return bodyErr
		}
		out, err = Create(ctx, tx, CreateInput{
			ProjectID: pid, Source: itemID, Target: req.ItemID, Kind: req.Kind,
			Actor: actor(user), ClientMutationID: cmid,
		})
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]DTO{"relation": out})
}

func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, relationNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		pid, err := dbq.New(tx).GetRelationProjectID(ctx, id)
		if errors.Is(err, pgx.ErrNoRows) {
			return relationNotFound()
		}
		if err != nil {
			return err
		}
		if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
			if e.Status == http.StatusNotFound {
				return relationNotFound()
			}
			return e
		}
		// Gone while we waited for the project lock: 404 as well.
		err = Remove(ctx, tx, id, actor(user), cmid)
		if errors.Is(err, ErrNotFound) {
			return relationNotFound()
		}
		return err
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func actor(u auth.User) items.Actor {
	return items.Actor{UserID: &u.ID, Label: u.ActorLabel(), Kind: "member"}
}
