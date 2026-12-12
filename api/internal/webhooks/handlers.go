package webhooks

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/access"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/mail"
	"pmapp/internal/mutation"
	"pmapp/internal/token"
)

// Each new URL resolves a name the admin chose, so checks are bounded, the
// refused ones included: URL changes and pings per webhook, together (spec
// §5.9.4), URL changes per user over all webhooks (each also emails the
// owners), creations per user.
const (
	webhookCallsPerMinute   = 10
	userURLChangesPerMinute = 30
	createsPerMinute        = 10
)

// pendingTimeout bounds the count of waiting events after a change.
const pendingTimeout = 3 * time.Second

// Handlers serves webhook management (spec §5.9.8): project admins with a
// session only. None of the routes is in server.TokenRoutes. Nothing here
// emits a project event, an activity or a frame: other members never see a
// webhook, and a webhook never sees its own configuration. Log lines carry
// ids only, never the URL (it may hold a credential) or a secret.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	guard    *Guard
	notifier *Notifier // may be nil
	worker   *Worker   // may be nil: no pings
	mail     *mail.Renderer
	calls    *httpx.RateLimiter // URL changes and pings by webhook id
	userURLs *httpx.RateLimiter // URL changes by user id
	creates  *httpx.RateLimiter // by user id
	mut      *mutation.Runner
}

// NewHandlers returns the handlers. guard nil is a guard without an
// allowlist; notifier nil leaves delivery to the worker's poll; worker nil
// refuses pings.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, renderer *mail.Renderer, guard *Guard, notifier *Notifier, worker *Worker) *Handlers {
	if guard == nil {
		guard = NewGuard(nil, false)
	}
	return &Handlers{pool: pool, sessions: sessions, mail: renderer, guard: guard, notifier: notifier, worker: worker,
		calls: httpx.NewRateLimiter(webhookCallsPerMinute), userURLs: httpx.NewRateLimiter(userURLChangesPerMinute), creates: httpx.NewRateLimiter(createsPerMinute),
		mut: mutation.NewRunner(pool, nil, "webhooks")}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/projects/{id}/webhooks", h.list)
		r.Post("/projects/{id}/webhooks", h.create)
		r.Patch("/webhooks/{id}", h.patch)
		r.Delete("/webhooks/{id}", h.delete)
		r.Post("/webhooks/{id}/ping", h.ping)
		r.Post("/webhooks/{id}/resume", h.resume)
		r.Post("/webhooks/{id}/rotate-secret", h.rotate)
		r.Get("/webhooks/{id}/deliveries", h.deliveries)
	})
}

// run executes a configuration change; the notifier reloads its map once it
// is committed.
func (h *Handlers) run(w http.ResponseWriter, r *http.Request, fn func(ctx context.Context, tx pgx.Tx) error) bool {
	return h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		db.OnCommit(ctx, h.notifier.RefreshSoon)
		return fn(ctx, tx)
	})
}

// callerOf is the request's user with the session to re-check under the lock.
func callerOf(r *http.Request) caller {
	user, _ := auth.UserFrom(r.Context())
	c := caller{user: user}
	if ck, err := r.Cookie(auth.CookieName); err == nil {
		c.sessionHash = token.Hash(ck.Value)
	}
	return c
}

// webhookID parses {id} and makes the admin check of a webhook before any
// lock, so a caller without access never waits for, or holds, the project.
func (h *Handlers) webhookID(w http.ResponseWriter, r *http.Request, c caller) (uuid.UUID, dbq.GetWebhookProjectRow, bool) {
	id, ok := pathID(w, r, errWebhookNotFound)
	if !ok {
		return id, dbq.GetWebhookProjectRow{}, false
	}
	row, err := readable(r.Context(), dbq.New(h.pool), c.user, id)
	if err != nil {
		h.mut.WriteError(w, r, err)
		return id, row, false
	}
	return id, row, true
}

// allow spends one unit of key's budget, or writes 429 with Retry-After.
func allow(w http.ResponseWriter, l *httpx.RateLimiter, key string) bool {
	ok, wait := l.Reserve(key)
	if !ok {
		tooMany(w, wait)
	}
	return ok
}

func tooMany(w http.ResponseWriter, wait time.Duration) {
	w.Header().Set("Retry-After", strconv.Itoa(int((wait+time.Second-1)/time.Second)))
	httpx.WriteError(w, &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "Terlalu banyak permintaan. Coba lagi sebentar lagi."})
}

// pathID parses {id}; a malformed one answers like an unknown one.
func pathID(w http.ResponseWriter, r *http.Request, notFound func() *httpx.Error) (uuid.UUID, bool) {
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, notFound())
	}
	return id, err == nil
}

// validateURL is Guard.ValidateURL as a response. It resolves DNS, so it runs
// before any transaction, and only for a caller who already passed the admin
// check.
func (h *Handlers) validateURL(ctx context.Context, raw string) *httpx.Error {
	switch err := h.guard.ValidateURL(ctx, raw); {
	case err == nil:
		return nil
	case errors.Is(err, ErrInvalidURL):
		return InvalidURLError()
	default:
		return URLRejectedError()
	}
}

func (h *Handlers) list(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, ok := pathID(w, r, access.ErrProjectNotFound)
	if !ok {
		return
	}
	q := dbq.New(h.pool)
	if e := requireAdmin(r.Context(), q, user, pid); e != nil {
		httpx.WriteError(w, e)
		return
	}
	out, err := list(r.Context(), q, pid, nil)
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	pending, err := pendingOf(r.Context(), q, pid, nil)
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	for i := range out {
		out[i].Pending = pending[out[i].ID]
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"webhooks": out})
}

type createReq struct {
	URL         string              `json:"url"`
	Description *string             `json:"description"`
	EventTypes  httpx.Opt[[]string] `json:"event_types"`
}

// eventTypes reads an event_types field: absent or null is every type.
func eventTypes(o httpx.Opt[[]string]) ([]string, *httpx.Error) {
	if o.Val == nil {
		return nil, nil
	}
	out, ok := cleanEventTypes(*o.Val)
	if !ok {
		return nil, errEventTypes()
	}
	return out, nil
}

func (h *Handlers) create(w http.ResponseWriter, r *http.Request) {
	c := callerOf(r)
	pid, ok := pathID(w, r, access.ErrProjectNotFound)
	if !ok {
		return
	}
	var req createReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if e := requireAdmin(r.Context(), dbq.New(h.pool), c.user, pid); e != nil {
		httpx.WriteError(w, e)
		return
	}
	in := createInput{url: strings.TrimSpace(req.URL)}
	var e *httpx.Error
	if in.description, e = cleanDescription(req.Description); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if in.eventTypes, e = eventTypes(req.EventTypes); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if !allow(w, h.creates, c.user.ID.String()) {
		return
	}
	if e := h.validateURL(r.Context(), in.url); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var dto WebhookDTO
	var secret string
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) (err error) {
		dto, secret, err = create(ctx, tx, h.mail, c, pid, in)
		return err
	}) {
		return
	}
	slog.Info("webhook created", "webhook_id", dto.ID, "project_id", pid, "user_id", c.user.ID)
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusCreated, struct {
		Webhook WebhookDTO `json:"webhook"`
		Secret  string     `json:"secret"`
	}{dto, secret})
}

type patchReq struct {
	URL         httpx.Opt[string]   `json:"url"`
	Description httpx.Opt[string]   `json:"description"`
	EventTypes  httpx.Opt[[]string] `json:"event_types"`
	State       httpx.Opt[string]   `json:"state"`
}

func (h *Handlers) patch(w http.ResponseWriter, r *http.Request) {
	c := callerOf(r)
	id, cur, ok := h.webhookID(w, r, c)
	if !ok {
		return
	}
	var req patchReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	p := patch{setDescription: req.Description.Set, setEventTypes: req.EventTypes.Set}
	var e *httpx.Error
	if p.description, e = cleanDescription(req.Description.Val); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if p.eventTypes, e = eventTypes(req.EventTypes); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if req.State.Set {
		if req.State.Val == nil || (*req.State.Val != stateActive && *req.State.Val != statePaused) {
			httpx.WriteError(w, errState())
			return
		}
		p.state = *req.State.Val
	}
	if req.URL.Set {
		if req.URL.Val == nil {
			httpx.WriteError(w, InvalidURLError())
			return
		}
		// The same URL again (an edit form that sends every field) is no
		// change: it must not move the ownership.
		if u := strings.TrimSpace(*req.URL.Val); u != cur.Url {
			if !allow(w, h.calls, id.String()) || !allow(w, h.userURLs, c.user.ID.String()) {
				return
			}
			if e := h.validateURL(r.Context(), u); e != nil {
				httpx.WriteError(w, e)
				return
			}
			p.url = &u
		}
	}
	var dto WebhookDTO
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) (err error) {
		dto, err = update(ctx, tx, h.mail, c, id, p)
		return err
	}) {
		return
	}
	slog.Info("webhook updated", "webhook_id", id, "project_id", dto.ProjectID, "user_id", c.user.ID,
		"url_changed", p.url != nil, "state", dto.State)
	h.writeWebhook(w, r, dto)
}

// writeWebhook answers a committed change. Pending is counted here, after the
// commit and outside the project lock. When that fails the change still
// stands, so the answer falls back to the distance to the project's seq, also
// an upper bound.
func (h *Handlers) writeWebhook(w http.ResponseWriter, r *http.Request, dto WebhookDTO) {
	ctx, cancel := context.WithTimeout(r.Context(), pendingTimeout)
	defer cancel()
	pending, err := pendingOf(ctx, dbq.New(h.pool), dto.ProjectID, &dto.ID)
	if err != nil {
		slog.Warn("webhook pending count failed", "webhook_id", dto.ID, "err", err)
		dto.Pending = min(max(dto.ProjectSeq-dto.LastSeq, 0), maxPending)
	} else {
		dto.Pending = pending[dto.ID]
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]WebhookDTO{"webhook": dto})
}

func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) {
	c := callerOf(r)
	id, _, ok := h.webhookID(w, r, c)
	if !ok {
		return
	}
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) error { return remove(ctx, tx, c, id) }) {
		return
	}
	slog.Info("webhook deleted", "webhook_id", id, "user_id", c.user.ID)
	w.WriteHeader(http.StatusNoContent)
}

// ping queues a webhook.ping, whatever the webhook's state; its result shows
// in the deliveries. It is refused when the owner is deactivated or cannot see
// the project: the URL is their choice, and a ping names the project.
func (h *Handlers) ping(w http.ResponseWriter, r *http.Request) {
	c := callerOf(r)
	id, _, ok := h.webhookID(w, r, c)
	if !ok {
		return
	}
	switch may, err := dbq.New(h.pool).WebhookMayPing(r.Context(), id); {
	case errors.Is(err, pgx.ErrNoRows):
		httpx.WriteError(w, errWebhookNotFound())
		return
	case err != nil:
		h.mut.WriteError(w, r, err)
		return
	case !may:
		httpx.WriteError(w, errOwnerLost())
		return
	}
	if !allow(w, h.calls, id.String()) {
		return
	}
	if h.worker != nil {
		var delivery string
		if delivery, ok = h.worker.EnqueuePing(id); ok {
			slog.Info("webhook ping queued", "webhook_id", id, "user_id", c.user.ID)
			httpx.WriteJSON(w, http.StatusAccepted, map[string]string{"delivery_id": delivery})
			return
		}
	}
	tooMany(w, totalTimeout) // by then a waiting ping has ended
}

type resumeReq struct {
	From     string `json:"from"`
	TakeOver bool   `json:"take_over"`
}

func (h *Handlers) resume(w http.ResponseWriter, r *http.Request) {
	c := callerOf(r)
	id, _, ok := h.webhookID(w, r, c)
	if !ok {
		return
	}
	var req resumeReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if req.From != "cursor" && req.From != "now" {
		httpx.WriteError(w, errResumeFrom())
		return
	}
	var dto WebhookDTO
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) (err error) {
		dto, err = resumeFrom(ctx, tx, h.mail, c, id, req.From == "now", req.TakeOver)
		return err
	}) {
		return
	}
	slog.Info("webhook resumed", "webhook_id", id, "user_id", c.user.ID, "from", req.From, "take_over", req.TakeOver)
	h.writeWebhook(w, r, dto)
}

type rotateReq struct {
	Immediate bool `json:"immediate"`
}

func (h *Handlers) rotate(w http.ResponseWriter, r *http.Request) {
	c := callerOf(r)
	id, _, ok := h.webhookID(w, r, c)
	if !ok {
		return
	}
	var req rotateReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out struct {
		Secret             string     `json:"secret"`
		PreviousValidUntil *time.Time `json:"previous_valid_until"`
	}
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) (err error) {
		out.Secret, out.PreviousValidUntil, err = rotate(ctx, tx, c, id, req.Immediate)
		return err
	}) {
		return
	}
	slog.Info("webhook secret rotated", "webhook_id", id, "user_id", c.user.ID, "immediate", req.Immediate)
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) deliveries(w http.ResponseWriter, r *http.Request) {
	id, _, ok := h.webhookID(w, r, callerOf(r))
	if !ok {
		return
	}
	out, err := deliveries(r.Context(), dbq.New(h.pool), id)
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"deliveries": out})
}
