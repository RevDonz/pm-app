package workflow

import (
	"context"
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
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/mail"
	"pmapp/internal/projects"
)

const maxMutationIDLen = 64

// Handlers serves the member move and resend endpoints.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	svc      *Service
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, svc *Service) *Handlers {
	return &Handlers{pool: pool, sessions: sessions, svc: svc}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/items/{id}/move", h.move)
		r.Post("/items/{id}/requester/resend", h.resend)
	})
}

func itemNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "item_not_found", Message: "Task tidak ditemukan"}
}

// run executes fn in a transaction that wakes the dispatcher on commit, and
// writes the error it returns. It reports whether fn succeeded.
func (h *Handlers) run(w http.ResponseWriter, r *http.Request, fn func(ctx context.Context, tx pgx.Tx) error) bool {
	err := db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		db.OnCommit(ctx, h.svc.dispatcher.Notify)
		return fn(ctx, tx)
	})
	if err == nil {
		return true
	}
	var he *httpx.Error
	switch {
	case errors.As(err, &he):
		httpx.WriteError(w, he)
	case errors.Is(err, ErrNotFound):
		httpx.WriteError(w, itemNotFound())
	case errors.Is(err, ErrStale):
		httpx.WriteError(w, &httpx.Error{Status: http.StatusConflict, Code: "stale", Message: "Data sudah berubah. Muat ulang lalu coba lagi."})
	default:
		slog.Error("workflow: request failed", "method", r.Method, "path", r.URL.Path, "err", err)
		httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
	}
	return false
}

// begin parses the item id and mutation id, and inside the tx authorises the
// user on the item's project (RequireWrite, which locks the project row). A
// hidden or unknown item is 404 item_not_found.
func begin(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID) error {
	pid, err := dbq.New(tx).GetItemProjectID(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return itemNotFound()
	}
	if err != nil {
		return err
	}
	if e := projects.RequireWrite(ctx, tx, user, pid); e != nil {
		if e.Status == http.StatusNotFound {
			return itemNotFound()
		}
		return e
	}
	return nil
}

func params(w http.ResponseWriter, r *http.Request) (itemID uuid.UUID, cmid string, ok bool) {
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, itemNotFound())
		return uuid.Nil, "", false
	}
	cmid = r.Header.Get("X-Client-Mutation-Id")
	if len(cmid) > maxMutationIDLen {
		httpx.WriteError(w, unprocessable("invalid_mutation_id", "X-Client-Mutation-Id maksimal 64 karakter"))
		return uuid.Nil, "", false
	}
	return itemID, cmid, true
}

type moveReq struct {
	StatusID                       *uuid.UUID `json:"status_id"`
	SortKey                        string     `json:"sort_key"`
	CompletionNote                 *string    `json:"completion_note"`
	CloseWithoutConfirmationReason *string    `json:"close_without_confirmation_reason"`
	NotifyRequester                *bool      `json:"notify_requester"`
}

func (h *Handlers) move(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, cmid, ok := params(w, r)
	if !ok {
		return
	}
	var req moveReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if req.StatusID == nil {
		httpx.WriteError(w, errInvalidStatus())
		return
	}
	var out items.DTO
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if err := begin(ctx, tx, user, itemID); err != nil {
			return err
		}
		var err error
		out, err = h.svc.Move(ctx, tx, MoveInput{
			ItemID: itemID, ToStatusID: *req.StatusID, SortKey: req.SortKey,
			Actor:          items.Actor{UserID: &user.ID, Label: user.Name, Kind: kindMember},
			CompletionNote: req.CompletionNote, CloseWithoutConfirmationReason: req.CloseWithoutConfirmationReason,
			NotifyRequesterOnCancel: req.NotifyRequester, ClientMutationID: cmid,
		})
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// resend requeues the item's requester.last_email when it failed and went to
// the current requester address; anything else is 409 nothing_to_resend.
func (h *Handlers) resend(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, cmid, ok := params(w, r)
	if !ok {
		return
	}
	var out items.DTO
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if err := begin(ctx, tx, user, itemID); err != nil {
			return err
		}
		q := dbq.New(tx)
		cur, err := q.LockItem(ctx, itemID)
		if errors.Is(err, pgx.ErrNoRows) {
			return itemNotFound()
		}
		if err != nil {
			return err
		}
		nothing := &httpx.Error{Status: http.StatusConflict, Code: "nothing_to_resend", Message: "Tidak ada email gagal untuk dikirim ulang"}
		if cur.RequesterEmail == nil || *cur.RequesterEmail == "" {
			return nothing
		}
		// Plain read first: the worker locks a queued/sending row before the
		// project and item rows, so only a failed row may be locked here.
		last, err := q.GetLastRequesterEmail(ctx, &itemID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nothing
		}
		if err != nil {
			return err
		}
		// Only the current last_email: an older failed email was superseded
		// (a later round, reply or cancellation) and must not be re-sent.
		if last.Status != "failed" || last.ToEmail != *cur.RequesterEmail {
			return nothing
		}
		if _, err := q.LockFailedEmail(ctx, last.ID); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nothing
			}
			return err
		}
		if err := mail.Resend(ctx, tx, last.ID); err != nil {
			return err
		}
		out, err = bumpLoadEmit(ctx, tx, itemID, &user.ID, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}
