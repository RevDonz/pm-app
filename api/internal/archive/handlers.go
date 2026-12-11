package archive

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
)

// PageSize is the number of items per page of the archive page.
const PageSize = 50

// maxQueryRunes caps the archive search text; longer input is cut.
const maxQueryRunes = 200

// Handlers serves the archive endpoints.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	mut      *mutation.Runner
}

// NewHandlers returns the archive handlers; d may be nil.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions,
		mut: mutation.NewRunner(pool, notify, "archive").WithErrorMapper(mapError)}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/items/{id}/archive", h.archive)
		r.Post("/items/{id}/unarchive", h.unarchive)
		r.Get("/projects/{id}/archived", h.list)
		r.Post("/projects/{id}/archive-closed", h.archiveClosed)
	})
}

func itemNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "item_not_found", Message: "Task tidak ditemukan"}
}

func projectNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "project_not_found", Message: "Proyek tidak ditemukan"}
}

func errInvalidQuery() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_query", Message: "Kata kunci tidak valid."}
}

func errInvalidCursor() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_cursor", Message: "cursor tidak valid"}
}

// mapError answers items.ErrNotFound (the item was deleted between the plain
// project read and the item lock) as 404 item_not_found.
func mapError(err error) (int, any, bool) {
	if !errors.Is(err, items.ErrNotFound) {
		return 0, nil, false
	}
	e := itemNotFound()
	return e.Status, map[string]any{"error": map[string]string{"code": e.Code, "message": e.Message}}, true
}

// versionResp is the answer of archive and unarchive: never a DTO (the
// client applies the item.deleted / item.created echo to its store).
type versionResp struct {
	ID      uuid.UUID `json:"id"`
	Version int64     `json:"version"`
}

func (h *Handlers) archive(w http.ResponseWriter, r *http.Request) {
	h.itemAction(w, r, ArchiveItem)
}

func (h *Handlers) unarchive(w http.ResponseWriter, r *http.Request) {
	h.itemAction(w, r, UnarchiveItem)
}

// itemAction runs archive or unarchive for the session user. A hidden or
// unknown item is 404 item_not_found, the same answer either way.
func (h *Handlers) itemAction(w http.ResponseWriter, r *http.Request,
	fn func(ctx context.Context, tx pgx.Tx, actor items.Actor, itemID uuid.UUID, cmid string) (int64, error)) {
	user, _ := auth.UserFrom(r.Context())
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, itemNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out versionResp
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		// The project lock first; fn locks (and re-checks) the item after it.
		if _, err := mutation.RequireItemWrite(ctx, tx, user, itemID, mutation.RequireWrite); err != nil {
			return err
		}
		actor := items.Actor{UserID: &user.ID, Label: user.Name, Kind: "member"}
		ver, err := fn(ctx, tx, actor, itemID, cmid)
		if err != nil {
			return err
		}
		out = versionResp{ID: itemID, Version: ver}
		return nil
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) archiveClosed(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, projectNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var req struct {
		StatusID *uuid.UUID `json:"status_id"`
	}
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if req.StatusID == nil {
		httpx.WriteError(w, errInvalidStatus())
		return
	}
	var out ColumnResult
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
			return e
		}
		actor := items.Actor{UserID: &user.ID, Label: user.Name, Kind: "member"}
		var err error
		out, err = ArchiveColumn(ctx, tx, actor, pid, *req.StatusID, cmid)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// page is the body of GET /api/projects/{id}/archived. Its DTOs carry
// archived_at; clients keep them in their own cache, never in the board store.
type page struct {
	Items      []items.DTO `json:"items"`
	NextCursor *string     `json:"next_cursor"`
}

// list serves one page of the project's archive: newest archive first, 50 a
// page, q matching the key or the title. The project must be visible to the
// user (404 project_not_found otherwise, so a private project does not leak).
func (h *Handlers) list(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, projectNotFound())
		return
	}
	params := dbq.ListArchivedItemsParams{ProjectID: pid, Lim: PageSize + 1}
	if c := r.URL.Query().Get("cursor"); c != "" {
		at, id, ok := parseCursor(c)
		if !ok {
			httpx.WriteError(w, errInvalidCursor())
			return
		}
		params.CursorAt = pgtype.Timestamptz{Time: at, Valid: true}
		params.CursorID = &id
	}
	if q := strings.TrimSpace(r.URL.Query().Get("q")); q != "" {
		// The same check as search (AppSec L1): Postgres refuses invalid
		// UTF-8 and NUL with an error that would be a logged 500.
		if !utf8.ValidString(q) || strings.ContainsRune(q, 0) {
			httpx.WriteError(w, errInvalidQuery())
			return
		}
		if utf8.RuneCountInString(q) > maxQueryRunes {
			q = string([]rune(q)[:maxQueryRunes])
		}
		p := "%" + escapeLike(q) + "%"
		params.Pattern = &p
	}

	var out page
	err = db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		if e := projects.Require(ctx, q, user, pid); e != nil {
			return e
		}
		found, err := q.ListArchivedItems(ctx, params)
		if err != nil {
			return err
		}
		more := len(found) > PageSize
		if more {
			found = found[:PageSize]
		}
		rows := make([]items.Row, len(found))
		for i, f := range found {
			rows[i] = items.Row(f)
		}
		if out.Items, err = items.LoadRows(ctx, q, pid, rows); err != nil {
			return err
		}
		if more {
			last := rows[len(rows)-1]
			c := formatCursor(last.ArchivedAt.Time, last.ID)
			out.NextCursor = &c
		}
		return nil
	})
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

// formatCursor encodes a keyset position as "<RFC3339Nano archived_at>,<id>".
func formatCursor(at time.Time, id uuid.UUID) string {
	return at.UTC().Format(time.RFC3339Nano) + "," + id.String()
}

func parseCursor(s string) (time.Time, uuid.UUID, bool) {
	ts, ids, ok := strings.Cut(s, ",")
	if !ok {
		return time.Time{}, uuid.Nil, false
	}
	at, err := time.Parse(time.RFC3339Nano, ts)
	if err != nil {
		return time.Time{}, uuid.Nil, false
	}
	id, err := uuid.Parse(ids)
	if err != nil {
		return time.Time{}, uuid.Nil, false
	}
	return at, id, true
}

// escapeLike makes s a literal inside an ILIKE pattern (backslash is the
// default escape character).
func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}
