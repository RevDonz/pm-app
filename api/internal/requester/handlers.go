package requester

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
)

// perMinute is the per-IP budget shared by all /api/r/* routes.
const perMinute = 30

// Handlers serves /api/r/{token}. It never looks at the session cookie.
type Handlers struct {
	pool       *pgxpool.Pool
	svc        *Service
	dispatcher *events.Dispatcher // may be nil
	limiter    *httpx.RateLimiter
	trusted    []netip.Prefix
}

func NewHandlers(pool *pgxpool.Pool, svc *Service, d *events.Dispatcher, trusted []netip.Prefix) *Handlers {
	return &Handlers{pool: pool, svc: svc, dispatcher: d, limiter: httpx.NewRateLimiter(perMinute), trusted: trusted}
}

// Mount registers the public routes on r (the /api router, whose Origin
// check still guards the POSTs).
func (h *Handlers) Mount(r chi.Router) {
	r.Route("/r/{token}", func(r chi.Router) {
		r.Use(noStore, h.rateLimit)
		r.Get("/", h.get)
		r.Post("/confirm", h.confirm)
		r.Post("/reject", h.reject)
		r.Post("/reply", h.reply)
	})
}

// noStore keeps the page out of caches and its token out of Referer headers,
// on every response including errors.
func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(w, r)
	})
}

func (h *Handlers) rateLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !h.limiter.Allow(httpx.ClientIP(r, h.trusted)) {
			httpx.WriteError(w, &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "Terlalu banyak permintaan. Coba lagi sebentar lagi."})
			return
		}
		next.ServeHTTP(w, r)
	})
}

// hash returns the link hash, or writes 404 link_invalid for a malformed token.
func hash(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	h, ok := tokenHash(chi.URLParam(r, "token"))
	if !ok {
		httpx.WriteError(w, errLinkInvalid)
	}
	return h, ok
}

// writeResult writes v, or the error. action names the route in logs: the
// path holds the raw token and is never logged.
func writeResult(w http.ResponseWriter, action string, v View, err error) {
	var he *httpx.Error
	switch {
	case err == nil:
		httpx.WriteJSON(w, http.StatusOK, v)
	case errors.As(err, &he):
		httpx.WriteError(w, he)
	default:
		slog.Error("requester: request failed", "action", action, "err", err)
		httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
	}
}

func (h *Handlers) get(w http.ResponseWriter, r *http.Request) {
	hash, ok := hash(w, r)
	if !ok {
		return
	}
	var v View
	err := db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		v, err = h.svc.View(ctx, tx, hash)
		return err
	})
	writeResult(w, "view", v, err)
}

// actionReq is the body of every action; each action reads only its fields.
type actionReq struct {
	ConfirmationID *string `json:"confirmation_id"`
	Comment        *string `json:"comment"`
}

func (req actionReq) confirmationID() (uuid.UUID, *httpx.Error) {
	if req.ConfirmationID != nil {
		if id, err := uuid.Parse(*req.ConfirmationID); err == nil {
			return id, nil
		}
	}
	return uuid.Nil, &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_confirmation_id", Message: "Id konfirmasi tidak valid"}
}

// parse reads the token and the body. It writes the error and reports false
// when either is invalid.
func parse(w http.ResponseWriter, r *http.Request) ([]byte, actionReq, bool) {
	var req actionReq
	hash, ok := hash(w, r)
	if !ok {
		return nil, req, false
	}
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return nil, req, false
	}
	return hash, req, true
}

// run executes fn in a transaction that wakes the dispatcher on commit and
// writes its result.
func (h *Handlers) run(w http.ResponseWriter, r *http.Request, action string, fn func(ctx context.Context, tx pgx.Tx) (View, error)) {
	var v View
	err := db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		db.OnCommit(ctx, h.dispatcher.Notify)
		var err error
		v, err = fn(ctx, tx)
		return err
	})
	writeResult(w, action, v, err)
}

func (h *Handlers) confirm(w http.ResponseWriter, r *http.Request) {
	hash, req, ok := parse(w, r)
	if !ok {
		return
	}
	id, e := req.confirmationID()
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	h.run(w, r, "confirm", func(ctx context.Context, tx pgx.Tx) (View, error) {
		return h.svc.Confirm(ctx, tx, hash, id)
	})
}

func (h *Handlers) reject(w http.ResponseWriter, r *http.Request) {
	hash, req, ok := parse(w, r)
	if !ok {
		return
	}
	id, e := req.confirmationID()
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	text, e := checkComment(req.Comment)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	h.run(w, r, "reject", func(ctx context.Context, tx pgx.Tx) (View, error) {
		return h.svc.Reject(ctx, tx, hash, id, text)
	})
}

func (h *Handlers) reply(w http.ResponseWriter, r *http.Request) {
	hash, req, ok := parse(w, r)
	if !ok {
		return
	}
	text, e := checkComment(req.Comment)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	h.run(w, r, "reply", func(ctx context.Context, tx pgx.Tx) (View, error) {
		return h.svc.Reply(ctx, tx, hash, text)
	})
}
