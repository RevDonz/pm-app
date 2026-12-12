package requester

import (
	"context"
	"net/http"
	"net/netip"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/mutation"
)

const (
	// perMinute is the per-IP budget shared by all /api/r/* routes.
	perMinute = 30
	// perLinkPerMinute is each link's budget for rejects and replies that
	// passed validation: they add comments and notify the team.
	perLinkPerMinute = 5
	// pathPrefix is where Headers applies.
	pathPrefix = "/api/r/"
)

func errRateLimited() *httpx.Error {
	return &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "Terlalu banyak permintaan. Coba lagi sebentar lagi."}
}

// Handlers serves /api/r/{token}. It never looks at the session cookie.
type Handlers struct {
	pool       *pgxpool.Pool
	svc        *Service
	dispatcher *events.Dispatcher // may be nil
	limiter    *httpx.RateLimiter // per client IP
	perLink    *httpx.RateLimiter // per token hash
	trusted    []netip.Prefix
	mut        *mutation.Runner
}

func NewHandlers(pool *pgxpool.Pool, svc *Service, d *events.Dispatcher, trusted []netip.Prefix) *Handlers {
	return &Handlers{pool: pool, svc: svc, dispatcher: d, limiter: httpx.NewRateLimiter(perMinute),
		perLink: httpx.NewRateLimiter(perLinkPerMinute), trusted: trusted,
		mut: mutation.NewRunner(pool, d.Notify, "requester").LogRouteOnly().IgnoreMutationID()}
}

// Mount registers the public routes on r (the /api router, whose Origin
// check still guards the POSTs). The server installs Headers on /api ahead of
// that check.
func (h *Handlers) Mount(r chi.Router) {
	r.Route("/r/{token}", func(r chi.Router) {
		r.Use(auth.NoToken, h.rateLimit, asRequester) // public: closed to API tokens
		r.Get("/", h.get)
		r.Post("/confirm", h.confirm)
		r.Post("/reject", h.reject)
		r.Post("/reply", h.reply)
	})
}

// Headers keeps the requester page out of caches and its token out of
// Referer headers. It sets them on every /api/r/ response, errors included,
// so it must run before any middleware that can answer early (the Origin
// check, the rate limit).
func Headers(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, pathPrefix) {
			w.Header().Set("Referrer-Policy", "no-referrer")
			w.Header().Set("Cache-Control", "no-store")
		}
		next.ServeHTTP(w, r)
	})
}

func (h *Handlers) rateLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !h.limiter.Allow(httpx.ClientIP(r, h.trusted)) {
			httpx.WriteError(w, errRateLimited())
			return
		}
		next.ServeHTTP(w, r)
	})
}

// asRequester marks every event a request writes as the requester's: it has
// no user id, so it would read as the system's otherwise (G62).
func asRequester(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r.WithContext(events.WithActorKind(r.Context(), events.ActorRequester)))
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

// writeResult writes v, or the error. Logs carry the route pattern, never the
// path (it holds the raw token).
func (h *Handlers) writeResult(w http.ResponseWriter, r *http.Request, v View, err error) {
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, v)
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
	h.writeResult(w, r, v, err)
}

// Request bodies; unknown fields are rejected.
type (
	confirmReq struct {
		ConfirmationID *string `json:"confirmation_id"`
	}
	rejectReq struct {
		ConfirmationID *string `json:"confirmation_id"`
		Comment        *string `json:"comment"`
	}
	replyReq struct {
		Comment *string `json:"comment"`
	}
)

func confirmationID(raw *string) (uuid.UUID, *httpx.Error) {
	if raw != nil {
		if id, err := uuid.Parse(*raw); err == nil {
			return id, nil
		}
	}
	return uuid.Nil, &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_confirmation_id", Message: "Id konfirmasi tidak valid"}
}

// parse reads the token and the body into dst. It writes the error and
// reports false when either is invalid.
func parse(w http.ResponseWriter, r *http.Request, dst any) ([]byte, bool) {
	hash, ok := hash(w, r)
	if !ok {
		return nil, false
	}
	if e := httpx.DecodeJSON(r, dst); e != nil {
		httpx.WriteError(w, e)
		return nil, false
	}
	return hash, true
}

// allowLink spends one unit of the link's comment budget, or writes 429.
func (h *Handlers) allowLink(w http.ResponseWriter, hash []byte) bool {
	if h.perLink.Allow(string(hash)) {
		return true
	}
	httpx.WriteError(w, errRateLimited())
	return false
}

// respondView executes fn in a transaction that wakes the dispatcher on commit and
// writes its result.
func (h *Handlers) respondView(w http.ResponseWriter, r *http.Request, fn func(ctx context.Context, tx pgx.Tx) (View, error)) {
	var v View
	if h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		v, err = fn(ctx, tx)
		return err
	}) {
		httpx.WriteJSON(w, http.StatusOK, v)
	}
}

func (h *Handlers) confirm(w http.ResponseWriter, r *http.Request) {
	var req confirmReq
	hash, ok := parse(w, r, &req)
	if !ok {
		return
	}
	id, e := confirmationID(req.ConfirmationID)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	h.respondView(w, r, func(ctx context.Context, tx pgx.Tx) (View, error) {
		return h.svc.Confirm(ctx, tx, hash, id)
	})
}

func (h *Handlers) reject(w http.ResponseWriter, r *http.Request) {
	var req rejectReq
	hash, ok := parse(w, r, &req)
	if !ok {
		return
	}
	id, e := confirmationID(req.ConfirmationID)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	text, e := checkComment(req.Comment, msgRejectRequired)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !h.allowLink(w, hash) {
		return
	}
	h.respondView(w, r, func(ctx context.Context, tx pgx.Tx) (View, error) {
		return h.svc.Reject(ctx, tx, hash, id, text)
	})
}

func (h *Handlers) reply(w http.ResponseWriter, r *http.Request) {
	var req replyReq
	hash, ok := parse(w, r, &req)
	if !ok {
		return
	}
	text, e := checkComment(req.Comment, msgReplyRequired)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !h.allowLink(w, hash) {
		return
	}
	h.respondView(w, r, func(ctx context.Context, tx pgx.Tx) (View, error) {
		return h.svc.Reply(ctx, tx, hash, text)
	})
}
