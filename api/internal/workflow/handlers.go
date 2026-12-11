package workflow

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
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/mail"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
)

// Handlers serves the member move and resend endpoints.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	svc      *Service
	mut      *mutation.Runner
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, svc *Service) *Handlers {
	return &Handlers{pool: pool, sessions: sessions, svc: svc,
		mut: mutation.NewRunner(pool, svc.dispatcher.Notify, "workflow").WithErrorMapper(mapError)}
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

// mapError maps the workflow sentinels to their responses.
func mapError(err error) (int, any, bool) {
	var e *httpx.Error
	switch {
	case errors.As(err, &e):
		return 0, nil, false // the runner writes it as is
	case errors.Is(err, ErrNotFound):
		e = itemNotFound()
	case errors.Is(err, ErrStale):
		e = &httpx.Error{Status: http.StatusConflict, Code: "stale", Message: "Data sudah berubah. Muat ulang lalu coba lagi."}
	default:
		return 0, nil, false
	}
	return e.Status, map[string]any{"error": map[string]string{"code": e.Code, "message": e.Message}}, true
}

// begin parses the item id and mutation id, and inside the tx authorises the
// user on the item's project (RequireWrite, which locks the project row). A
// hidden or unknown item is 404 item_not_found.
func begin(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID) error {
	return beginWith(ctx, tx, user, itemID, projects.RequireWrite)
}

// beginWith is begin with the project authorisation require (RequireWrite,
// or for resend mutation.RequireWriteAllowArchived).
func beginWith(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID,
	require func(context.Context, pgx.Tx, auth.User, uuid.UUID) *httpx.Error) error {
	pid, err := dbq.New(tx).GetItemProjectID(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return itemNotFound()
	}
	if err != nil {
		return err
	}
	if e := require(ctx, tx, user, pid); e != nil {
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
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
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
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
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
// the current requester address; anything else is 409 nothing_to_resend. It
// is allowed on an archived item (F21b) and in an archived project (F32b):
// it only re-queues an existing email to the requester.
func (h *Handlers) resend(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, cmid, ok := params(w, r)
	if !ok {
		return
	}
	var out items.DTO
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if err := beginWith(ctx, tx, user, itemID, mutation.RequireWriteAllowArchived); err != nil {
			return err
		}
		q := dbq.New(tx)
		cur, err := q.LockItemLean(ctx, itemID)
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
		// A body redacted after the failed-email retention cannot be re-sent.
		if last.Html == mail.RedactedBody {
			return nothing
		}
		locked, err := q.LockFailedEmail(ctx, last.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nothing
		}
		if err != nil {
			return err
		}
		// Re-checked under the lock: the redaction job may have run since the read above.
		if locked.Html == mail.RedactedBody {
			return nothing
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
