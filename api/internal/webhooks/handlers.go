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
	"pmapp/internal/mutation"
)

// urlChangesPerMinute bounds URL changes per webhook (spec §5.9.4): each one
// resolves a name the admin chose.
const urlChangesPerMinute = 10

// Handlers serves webhook management (spec §5.9.8): project admins with a
// session only. None of the routes is in server.TokenRoutes. Nothing here
// emits a project event, an activity or a frame: other members never see a
// webhook, and a webhook never sees its own configuration. Log lines carry
// ids only, never the URL (it may hold a credential) or a secret.
type Handlers struct {
	pool       *pgxpool.Pool
	sessions   *auth.Sessions
	guard      *Guard
	notifier   *Notifier // may be nil
	urlChanges *httpx.RateLimiter
	mut        *mutation.Runner
}

// NewHandlers returns the handlers. guard nil is a guard without an
// allowlist; notifier nil leaves delivery to the worker's poll.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, guard *Guard, notifier *Notifier) *Handlers {
	if guard == nil {
		guard = NewGuard(nil, false)
	}
	return &Handlers{pool: pool, sessions: sessions, guard: guard, notifier: notifier,
		urlChanges: httpx.NewRateLimiter(urlChangesPerMinute), mut: mutation.NewRunner(pool, nil, "webhooks")}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/projects/{id}/webhooks", h.list)
		r.Post("/projects/{id}/webhooks", h.create)
		r.Patch("/webhooks/{id}", h.patch)
		r.Delete("/webhooks/{id}", h.delete)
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
	user, _ := auth.UserFrom(r.Context())
	pid, ok := pathID(w, r, access.ErrProjectNotFound)
	if !ok {
		return
	}
	var req createReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if e := requireAdmin(r.Context(), dbq.New(h.pool), user, pid); e != nil {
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
	if e := h.validateURL(r.Context(), in.url); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var dto WebhookDTO
	var secret string
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) (err error) {
		dto, secret, err = create(ctx, tx, user, pid, in)
		return err
	}) {
		return
	}
	slog.Info("webhook created", "webhook_id", dto.ID, "project_id", pid, "user_id", user.ID)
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
	user, _ := auth.UserFrom(r.Context())
	id, ok := pathID(w, r, errWebhookNotFound)
	if !ok {
		return
	}
	var req patchReq
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	cur, err := readable(r.Context(), dbq.New(h.pool), user, id)
	if err != nil {
		h.mut.WriteError(w, r, err)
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
			if ok, wait := h.urlChanges.Reserve(id.String()); !ok {
				w.Header().Set("Retry-After", strconv.Itoa(int((wait+time.Second-1)/time.Second)))
				httpx.WriteError(w, &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "Terlalu banyak permintaan. Coba lagi sebentar lagi."})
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
		dto, err = update(ctx, tx, user, id, p)
		return err
	}) {
		return
	}
	slog.Info("webhook updated", "webhook_id", id, "project_id", dto.ProjectID, "user_id", user.ID,
		"url_changed", p.url != nil, "state", dto.State)
	writeWebhook(w, dto)
}

func writeWebhook(w http.ResponseWriter, dto WebhookDTO) {
	httpx.WriteJSON(w, http.StatusOK, map[string]WebhookDTO{"webhook": dto})
}

func (h *Handlers) delete(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, ok := pathID(w, r, errWebhookNotFound)
	if !ok {
		return
	}
	if !h.run(w, r, func(ctx context.Context, tx pgx.Tx) error { return remove(ctx, tx, user, id) }) {
		return
	}
	slog.Info("webhook deleted", "webhook_id", id, "user_id", user.ID)
	w.WriteHeader(http.StatusNoContent)
}

type resumeReq struct {
	From     string `json:"from"`
	TakeOver bool   `json:"take_over"`
}

func (h *Handlers) resume(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, ok := pathID(w, r, errWebhookNotFound)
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
		dto, err = resumeFrom(ctx, tx, user, id, req.From == "now", req.TakeOver)
		return err
	}) {
		return
	}
	slog.Info("webhook resumed", "webhook_id", id, "user_id", user.ID, "from", req.From, "take_over", req.TakeOver)
	writeWebhook(w, dto)
}

type rotateReq struct {
	Immediate bool `json:"immediate"`
}

func (h *Handlers) rotate(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, ok := pathID(w, r, errWebhookNotFound)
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
		out.Secret, out.PreviousValidUntil, err = rotate(ctx, tx, user, id, req.Immediate)
		return err
	}) {
		return
	}
	slog.Info("webhook secret rotated", "webhook_id", id, "user_id", user.ID, "immediate", req.Immediate)
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) deliveries(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, ok := pathID(w, r, errWebhookNotFound)
	if !ok {
		return
	}
	q := dbq.New(h.pool)
	if _, err := readable(r.Context(), q, user, id); err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	out, err := deliveries(r.Context(), q, id)
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"deliveries": out})
}
