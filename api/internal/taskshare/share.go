// Package taskshare is "Bagikan task": a read-only public link to one task.
// It follows the sharing of pages (package pages): the creator or an admin
// switches it, anyone with the link reads it without a session under
// /api/share/{token}, and every way a link can be dead answers the same 404.
//
// The public answer is built from an allow-list: key, title, description,
// status category, due date, sub-task progress and the task's own
// attachments. Nothing else of the task, and nothing of any other.
package taskshare

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
	"pmapp/internal/token"
)

// Handlers serves the member routes: GET, POST (on) and DELETE (off)
// /api/items/{id}/share. Session only: they are in no token or MCP table.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	baseURL  string
	mut      *mutation.Runner
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher, baseURL string) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, baseURL: baseURL, mut: mutation.NewRunner(pool, notify, "taskshare")}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/items/{id}/share", h.get)
		r.Post("/items/{id}/share", h.enable)
		r.Delete("/items/{id}/share", h.disable)
	})
}

// share is a task's public link as members see it.
type share struct {
	IsPublic bool    `json:"is_public"`
	URL      *string `json:"url"`
}

func (h *Handlers) shareOf(raw *string) share {
	if raw == nil {
		return share{}
	}
	url := strings.TrimSuffix(h.baseURL, "/") + "/s/" + *raw
	return share{IsPublic: true, URL: &url}
}

func errForbidden() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Hanya pembuat task atau admin yang bisa mengubahnya."}
}

// get serves whoever may read the task.
func (h *Handlers) get(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, mutation.ErrItemNotFound())
		return
	}
	q := dbq.New(h.pool)
	row, err := q.GetTaskShare(r.Context(), id)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, mutation.ErrItemNotFound())
		return
	}
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	if e := projects.Require(r.Context(), q, user, row.ProjectID); e != nil {
		if e.Status == http.StatusNotFound {
			e = mutation.ErrItemNotFound()
		}
		httpx.WriteError(w, e)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, h.shareOf(row.ShareToken))
}

func (h *Handlers) enable(w http.ResponseWriter, r *http.Request)  { h.set(w, r, true) }
func (h *Handlers) disable(w http.ResponseWriter, r *http.Request) { h.set(w, r, false) }

// set switches the link. Switching on is refused in an archived project;
// switching off never is.
func (h *Handlers) set(w http.ResponseWriter, r *http.Request, on bool) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, mutation.ErrItemNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	require := mutation.RequireWrite
	if !on {
		require = mutation.RequireWriteAllowArchived
	}
	var raw *string
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := mutation.RequireItemWrite(ctx, tx, user, id, require); err != nil {
			return err
		}
		raw, err = setShare(ctx, tx, user, id, on, cmid)
		return err
	}) {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, h.shareOf(raw))
}

// setShare switches the link of a live task and returns its token (nil: off).
// On while on keeps the link; on after off makes a new one. Only the creator
// or an admin may (403). An intake request is not shared. A change emits the
// task's update event (none for an archived task, which clients read afresh);
// the token is in no event. The caller took the project lock and checked that
// the user can view the project.
func setShare(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID, on bool, cmid string) (*string, error) {
	q := dbq.New(tx)
	cur, err := q.LockTaskShare(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, mutation.ErrItemNotFound()
	}
	if err != nil {
		return nil, fmt.Errorf("taskshare: lock: %w", err)
	}
	if user.Role != "admin" && cur.CreatedBy != user.ID {
		return nil, errForbidden()
	}
	if on == (cur.ShareToken != nil) {
		return cur.ShareToken, nil
	}
	params := dbq.SetTaskShareParams{ID: id}
	if on {
		if cur.IntakeState != nil && *cur.IntakeState != items.IntakeAccepted {
			return nil, &httpx.Error{Status: http.StatusConflict, Code: "item_in_intake", Message: "Permintaan intake tidak bisa dibagikan."}
		}
		raw, hash := token.New()
		params.ShareToken, params.ShareTokenHash, params.SharedBy = &raw, hash, &user.ID
	}
	if err := q.SetTaskShare(ctx, params); err != nil {
		return nil, fmt.Errorf("taskshare: set: %w", err)
	}
	after, err := items.Load(ctx, q, id)
	if err != nil {
		return nil, err
	}
	if err := audit.Log(ctx, tx, audit.Event{Action: map[bool]string{true: "share.task_on", false: "share.task_off"}[on], ActorID: user.ID,
		TargetType: "task", TargetID: id, ProjectID: after.ProjectID, Data: map[string]any{"title": after.Title, "item_key": after.Key}}); err != nil {
		return nil, err
	}
	return params.ShareToken, items.EmitItemChange(ctx, tx, &after, after, &user.ID, cmid)
}

// EndAll switches every public task link off and returns how many there were
// (`api admin after-restore`). A dump from before task sharing, not yet
// migrated, has none.
func EndAll(ctx context.Context, pool *pgxpool.Pool) (int64, error) {
	n, err := dbq.New(pool).EndAllTaskShares(ctx)
	var pg *pgconn.PgError
	if errors.As(err, &pg) && (pg.Code == "42703" || pg.Code == "42P01") { // undefined column, table
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("taskshare: end shares: %w", err)
	}
	return n, nil
}
