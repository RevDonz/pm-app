package workflow

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"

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

// mapError maps the workflow sentinels to their responses.
func mapError(err error) (int, any, bool) {
	var e *httpx.Error
	switch {
	case errors.As(err, &e):
		return 0, nil, false // the runner writes it as is
	case errors.Is(err, ErrNotFound):
		e = mutation.ErrItemNotFound()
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
	_, err := mutation.RequireItemWrite(ctx, tx, user, itemID, require)
	return err
}

func params(w http.ResponseWriter, r *http.Request) (itemID uuid.UUID, cmid string, ok bool) {
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, mutation.ErrItemNotFound())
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
	// The body is answered only after the item is found and writable by the
	// principal: a hidden item answers like a missing one, whatever the body.
	var req moveReq
	bodyErr := httpx.DecodeJSON(r, &req)
	if bodyErr == nil && req.StatusID == nil {
		bodyErr = items.ErrInvalidStatus()
	}
	var out items.DTO
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if err := begin(ctx, tx, user, itemID); err != nil {
			return err
		}
		if bodyErr != nil {
			return bodyErr
		}
		var err error
		out, err = h.svc.Move(ctx, tx, MoveInput{
			ItemID: itemID, ToStatusID: *req.StatusID, SortKey: req.SortKey,
			Actor:          items.Actor{UserID: &user.ID, Label: user.ActorLabel(), Kind: kindMember},
			CompletionNote: req.CompletionNote, CloseWithoutConfirmationReason: req.CloseWithoutConfirmationReason,
			NotifyRequesterOnCancel: req.NotifyRequester, ClientMutationID: cmid,
			ViaToken: user.Token != nil,
		})
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// requireResend is mutation.RequireWriteAllowArchived, refusing the hidden
// system project: a task made there by the previous image sends nothing.
func requireResend(ctx context.Context, tx pgx.Tx, user auth.User, projectID uuid.UUID) *httpx.Error {
	if e := mutation.RequireWriteAllowArchived(ctx, tx, user, projectID); e != nil {
		return e
	}
	system, err := dbq.New(tx).IsSystemProject(ctx, projectID)
	if err != nil {
		slog.Error("resend: system project check", "project_id", projectID, "err", err)
		return &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"}
	}
	if system {
		return mutation.ErrSystemProject()
	}
	return nil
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
		if err := beginWith(ctx, tx, user, itemID, requireResend); err != nil {
			return err
		}
		q := dbq.New(tx)
		cur, err := q.LockItemLean(ctx, itemID)
		if errors.Is(err, pgx.ErrNoRows) {
			return mutation.ErrItemNotFound()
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
		// Per address, only the current last email counts: an older failed
		// email was superseded (a later round, reply or cancellation) and must
		// not be re-sent; so does one to an address that is no longer a requester.
		failed, err := q.ListFailedLastEmails(ctx, &itemID)
		if err != nil {
			return err
		}
		reqs, err := q.ListItemRequesters(ctx, []uuid.UUID{itemID})
		if err != nil {
			return err
		}
		resent := 0
		for _, f := range failed {
			if !slices.ContainsFunc(reqs, func(r dbq.ListItemRequestersRow) bool { return r.Email == f.ToEmail }) && f.ToEmail != *cur.RequesterEmail {
				continue
			}
			// A body redacted after the failed-email retention cannot be re-sent.
			if f.Html == mail.RedactedBody {
				continue
			}
			locked, err := q.LockFailedEmail(ctx, f.ID)
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			// Re-checked under the lock: the redaction job may have run since the read above.
			if locked.Html == mail.RedactedBody {
				continue
			}
			if err := mail.Resend(ctx, tx, f.ID); err != nil {
				return err
			}
			resent++
		}
		// A requester the late-join throttle skipped has no email at all: in a
		// pending round, whoever has not confirmed and holds no link made for
		// the round (items.RequesterEntry.NeedsLink) gets the round's email now (through the same throttle).
		limited := false
		if conf, err := q.GetPendingConfirmation(ctx, itemID); err == nil {
			item, err := items.Load(ctx, q, itemID)
			if err != nil {
				return err
			}
			for _, r := range inboxOrder(item.Requesters) {
				if !r.NeedsLink {
					continue
				}
				sent, err := h.svc.SendAwaitingTo(ctx, tx, item, conf.ID, r, &LateJoin{Actor: &user.ID})
				if err != nil {
					return err
				}
				if sent {
					resent++
				} else {
					limited = true
				}
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if resent == 0 && limited {
			return &httpx.Error{Status: http.StatusTooManyRequests, Code: "mail_limit", Message: "Batas email harian ke pemohon ini tercapai. Coba lagi besok."}
		}
		if resent == 0 {
			return nothing
		}
		out, err = bumpLoadEmit(ctx, tx, itemID, &user.ID, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}
