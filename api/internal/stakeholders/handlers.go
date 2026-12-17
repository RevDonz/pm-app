// Package stakeholders serves the list of people who can be picked as a
// task's requester. Every signed-in user reads it (for the picker); only
// admins change it. None of its routes is in server.TokenRoutes, so no API
// token reaches it, and nothing public reads it. A task stores its own copy of
// the requester, so nothing here ever touches a task.
package stakeholders

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
)

const maxNameRunes = 100 // the requester name limit of a task

const maxImportRows = 1000

// Entry is one stakeholder.
type Entry struct {
	ID    uuid.UUID `json:"id"`
	Name  string    `json:"name"`
	Email string    `json:"email"`
}

type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
}

func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions) *Handlers {
	return &Handlers{pool: pool, sessions: sessions}
}

// Mount registers the routes on r (the /api router).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Get("/stakeholders", h.list)
		r.Group(func(r chi.Router) {
			r.Use(auth.RequireAdmin)
			r.Post("/stakeholders", h.create)
			r.Post("/stakeholders/import", h.importRows)
			r.Patch("/stakeholders/{id}", h.update)
			r.Delete("/stakeholders/{id}", h.remove)
		})
	})
}

func apiErr(status int, code, msg string) *httpx.Error {
	return &httpx.Error{Status: status, Code: code, Message: msg}
}

func errNotFound() *httpx.Error {
	return apiErr(http.StatusNotFound, "stakeholder_not_found", "Stakeholder tidak ditemukan")
}

// fail writes err as the answer; the log line never carries a name or email
// (pgx errors name the constraint, not the values).
func fail(w http.ResponseWriter, op string, err error) {
	var pg *pgconn.PgError
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		httpx.WriteError(w, errNotFound())
	case errors.As(err, &pg) && pg.ConstraintName == "stakeholders_email_key":
		httpx.WriteError(w, apiErr(http.StatusConflict, "stakeholder_email_exists", "Email sudah ada di daftar stakeholder"))
	default:
		slog.Error("stakeholders: "+op, "err", err)
		httpx.WriteError(w, apiErr(http.StatusInternalServerError, "internal", "Terjadi kesalahan pada server"))
	}
}

// decode reads {name, email}: the name trimmed, the email as a task stores a
// requester email (trimmed, lowercase, a bare address).
func decode(r *http.Request) (name, email string, e *httpx.Error) {
	var req struct {
		Name  string `json:"name"`
		Email string `json:"email"`
	}
	if e := httpx.DecodeJSON(r, &req); e != nil {
		return "", "", e
	}
	return check(req.Name, req.Email)
}

// check is the rule for one entry, typed or imported.
func check(rawName, rawEmail string) (name, email string, e *httpx.Error) {
	name = strings.TrimSpace(rawName)
	if n := utf8.RuneCountInString(name); n < 1 || n > maxNameRunes || strings.ContainsFunc(name, unicode.IsControl) {
		return "", "", apiErr(http.StatusUnprocessableEntity, "invalid_name", "Nama harus 1 sampai 100 karakter")
	}
	email, err := items.NormalizeRequesterEmail(rawEmail)
	if err != nil || len(email) < 3 {
		return "", "", apiErr(http.StatusUnprocessableEntity, "invalid_email", "Format email tidak valid")
	}
	return name, email, nil
}

func (h *Handlers) list(w http.ResponseWriter, r *http.Request) {
	rows, err := dbq.New(h.pool).ListStakeholders(r.Context())
	if err != nil {
		fail(w, "list", err)
		return
	}
	out := make([]Entry, len(rows))
	for i, row := range rows {
		out[i] = Entry(row)
	}
	w.Header().Set("Cache-Control", "no-store") // personal data
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) create(w http.ResponseWriter, r *http.Request) {
	name, email, e := decode(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var row dbq.CreateStakeholderRow
	err := h.change(r, "stakeholder.added", func(ctx context.Context, tx pgx.Tx) (uuid.UUID, string, error) {
		var err error
		row, err = dbq.New(tx).CreateStakeholder(ctx, dbq.CreateStakeholderParams{ID: uuid.Must(uuid.NewV7()), Name: name, Email: email})
		return row.ID, row.Name, err
	})
	if err != nil {
		fail(w, "create", err)
		return
	}
	logChange(r, "added", row.ID)
	httpx.WriteJSON(w, http.StatusCreated, Entry(row))
}

func (h *Handlers) update(w http.ResponseWriter, r *http.Request) {
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, errNotFound())
		return
	}
	name, email, e := decode(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var row dbq.UpdateStakeholderRow
	err = h.change(r, "stakeholder.changed", func(ctx context.Context, tx pgx.Tx) (uuid.UUID, string, error) {
		var err error
		row, err = dbq.New(tx).UpdateStakeholder(ctx, dbq.UpdateStakeholderParams{ID: id, Name: name, Email: email})
		return id, row.Name, err
	})
	if err != nil {
		fail(w, "update", err)
		return
	}
	logChange(r, "changed", id)
	httpx.WriteJSON(w, http.StatusOK, Entry(row))
}

func (h *Handlers) remove(w http.ResponseWriter, r *http.Request) {
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, errNotFound())
		return
	}
	err = h.change(r, "stakeholder.deleted", func(ctx context.Context, tx pgx.Tx) (uuid.UUID, string, error) {
		var name string
		if err := tx.QueryRow(ctx, `SELECT name FROM stakeholders WHERE id = $1`, id).Scan(&name); err != nil {
			return id, "", err // pgx.ErrNoRows: not found
		}
		n, err := dbq.New(tx).DeleteStakeholder(ctx, id)
		if err == nil && n == 0 {
			err = pgx.ErrNoRows
		}
		return id, name, err
	})
	if err != nil {
		fail(w, "delete", err)
		return
	}
	logChange(r, "deleted", id)
	w.WriteHeader(http.StatusNoContent)
}

// importRows adds many entries at once. A row without a name takes the email's
// local part; an email already listed (or repeated in the file) is left as it
// is; a row that is not valid is skipped and reported by its number.
func (h *Handlers) importRows(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Rows []struct {
			Name  string `json:"name"`
			Email string `json:"email"`
		} `json:"rows"`
	}
	if e := httpx.DecodeJSON(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	if len(req.Rows) == 0 || len(req.Rows) > maxImportRows {
		httpx.WriteError(w, apiErr(http.StatusUnprocessableEntity, "invalid_rows", "Impor berisi 1 sampai 1000 baris"))
		return
	}
	out := struct {
		Added    int   `json:"added"`
		Existing int   `json:"existing"`
		Invalid  []int `json:"invalid"`
	}{Invalid: []int{}}
	tx, err := h.pool.Begin(r.Context())
	if err != nil {
		fail(w, "import", err)
		return
	}
	defer func() { _ = tx.Rollback(r.Context()) }()
	q := dbq.New(tx)
	u, _ := auth.UserFrom(r.Context())
	for i, row := range req.Rows {
		raw := row.Name
		if strings.TrimSpace(raw) == "" {
			local, _, _ := strings.Cut(strings.TrimSpace(row.Email), "@")
			raw = strings.ToLower(local)
		}
		name, email, e := check(raw, row.Email)
		if e != nil {
			out.Invalid = append(out.Invalid, i+1)
			continue
		}
		n, err := q.AddStakeholderIfNew(r.Context(), dbq.AddStakeholderIfNewParams{ID: uuid.Must(uuid.NewV7()), Name: name, Email: email})
		if err != nil {
			fail(w, "import", err)
			return
		}
		if n == 0 {
			out.Existing++
		} else {
			out.Added++
		}
	}
	if err := audit.Log(r.Context(), tx, audit.Event{Action: "stakeholder.imported", ActorID: u.ID, TargetType: "stakeholder",
		Data: map[string]any{"count": out.Added, "skipped": out.Existing + len(out.Invalid), "rows": len(req.Rows)}}); err != nil {
		fail(w, "import", err)
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		fail(w, "import", err)
		return
	}
	slog.Info("stakeholders imported", "added", out.Added, "user_id", u.ID)
	httpx.WriteJSON(w, http.StatusOK, out)
}

// change runs fn and writes the audit row (action, the entry's id and name) in
// the same transaction.
func (h *Handlers) change(r *http.Request, action string, fn func(ctx context.Context, tx pgx.Tx) (uuid.UUID, string, error)) error {
	u, _ := auth.UserFrom(r.Context())
	return db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		id, name, err := fn(ctx, tx)
		if err != nil {
			return err
		}
		return audit.Log(ctx, tx, audit.Event{Action: action, ActorID: u.ID, TargetType: "stakeholder", TargetID: id, Data: map[string]any{"name": name}})
	})
}

// logChange records who changed which entry (ids only).
func logChange(r *http.Request, what string, id uuid.UUID) {
	u, _ := auth.UserFrom(r.Context())
	slog.Info("stakeholder "+what, "stakeholder_id", id, "user_id", u.ID)
}
