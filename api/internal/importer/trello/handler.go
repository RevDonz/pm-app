package trello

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
	"pmapp/internal/events"
	"pmapp/internal/httpx"
)

// Handlers serves the admin-only import endpoint.
type Handlers struct {
	pool       *pgxpool.Pool
	sessions   *auth.Sessions
	dispatcher *events.Dispatcher // may be nil
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher) *Handlers {
	return &Handlers{pool: pool, sessions: sessions, dispatcher: d}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions), auth.RequireAdmin)
		r.Post("/projects/{id}/import/trello", h.importTrello)
	})
}

func (h *Handlers) importTrello(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusNotFound, Code: "project_not_found", Message: "Proyek tidak ditemukan"})
		return
	}
	var req Request
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, MaxBodyBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			httpx.WriteError(w, &httpx.Error{Status: http.StatusRequestEntityTooLarge, Code: "payload_too_large", Message: "Permintaan terlalu besar"})
			return
		}
		httpx.WriteError(w, &httpx.Error{Status: http.StatusBadRequest, Code: "invalid_json", Message: "Format JSON tidak valid"})
		return
	}
	var res Result
	err = db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		res, err = Import(ctx, tx, h.dispatcher, user, pid, req)
		return err
	})
	var he *httpx.Error
	switch {
	case err == nil:
		httpx.WriteJSON(w, http.StatusOK, res)
	case errors.As(err, &he):
		httpx.WriteError(w, he)
	default:
		slog.Error("trello: import failed", "project", pid, "err", err)
		httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
	}
}
