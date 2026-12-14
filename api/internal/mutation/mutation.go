// Package mutation is the shared prologue of every mutating handler: the
// X-Client-Mutation-Id check, the transaction, the dispatcher wake-up on
// commit, error-to-response mapping, and the project write lock.
package mutation

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/access"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

// MaxIDLen caps X-Client-Mutation-Id (echoed into events).
const MaxIDLen = 64

// ID reads the optional X-Client-Mutation-Id header (max MaxIDLen bytes of
// printable ASCII: other bytes would fail the text insert in Postgres).
func ID(r *http.Request) (string, *httpx.Error) {
	id := r.Header.Get("X-Client-Mutation-Id")
	if len(id) > MaxIDLen {
		return "", &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_mutation_id", Message: "X-Client-Mutation-Id maksimal 64 karakter"}
	}
	for i := 0; i < len(id); i++ {
		if id[i] < 0x21 || id[i] > 0x7e {
			return "", &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_mutation_id", Message: "X-Client-Mutation-Id tidak valid"}
		}
	}
	return id, nil
}

// ErrorMapper turns a package-specific error into a response. ok=false means
// the error is not its own and the default handling applies.
type ErrorMapper func(err error) (status int, body any, ok bool)

// Runner runs mutations for one package.
type Runner struct {
	pool      *pgxpool.Pool
	notify    func() // dispatcher wake-up, may be nil
	name      string
	mapper    ErrorMapper
	routeOnly bool
	noID      bool
}

// NewRunner returns a Runner. name prefixes the 500 log line; notify (the
// dispatcher's Notify) may be nil.
func NewRunner(pool *pgxpool.Pool, notify func(), name string) *Runner {
	return &Runner{pool: pool, notify: notify, name: name}
}

// WithErrorMapper sets the package-specific mapper, consulted before the
// generic handling. It returns m.
func (m *Runner) WithErrorMapper(f ErrorMapper) *Runner {
	m.mapper = f
	return m
}

// LogRouteOnly makes the 500 log line carry the chi route pattern instead of
// the URL path (requester paths hold raw tokens). It returns m.
func (m *Runner) LogRouteOnly() *Runner {
	m.routeOnly = true
	return m
}

// IgnoreMutationID makes Run skip the X-Client-Mutation-Id check, for public
// endpoints that never read the header. It returns m.
func (m *Runner) IgnoreMutationID() *Runner {
	m.noID = true
	return m
}

// lockTimeout bounds each lock wait of a mutation (a var for the tests). An
// import holds its project lock for many seconds; a member's write fails with
// ErrProjectBusy instead of queueing behind it, each queued one holding a
// pool connection. 15 s lets a write behind a normal import (about 10 s)
// still go through. The CSV import sets its own, longer limit
// (SetLockTimeout); the jobs and the migrations do not go through Run and
// wait as long as they need.
var lockTimeout = 15 * time.Second

// SetLockTimeout bounds every lock wait of the rest of the transaction; a
// wait beyond d fails with 55P03 (IsLockTimeout).
func SetLockTimeout(ctx context.Context, tx pgx.Tx, d time.Duration) error {
	if _, err := tx.Exec(ctx, fmt.Sprintf("SET LOCAL lock_timeout = %d", d.Milliseconds())); err != nil {
		return fmt.Errorf("set lock_timeout: %w", err)
	}
	return nil
}

// busyRetryAfter is the Retry-After of ErrProjectBusy, in seconds.
const busyRetryAfter = "5"

// WriteProjectBusy answers ErrProjectBusy with its Retry-After.
func WriteProjectBusy(w http.ResponseWriter) {
	w.Header().Set("Retry-After", busyRetryAfter)
	httpx.WriteError(w, ErrProjectBusy())
}

// ErrProjectBusy answers a write that waited too long for a lock. Nothing
// was written, so sending it again is safe.
func ErrProjectBusy() *httpx.Error {
	return &httpx.Error{Status: http.StatusServiceUnavailable, Code: "project_busy", Message: "Proyek sedang sibuk. Coba lagi sebentar."}
}

// IsLockTimeout reports a lock_timeout (55P03 lock_not_available) in err's
// chain, or the ErrProjectBusy lockVisible made of one.
func IsLockTimeout(err error) bool {
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		return pe.Code == "55P03"
	}
	var he *httpx.Error
	return errors.As(err, &he) && he.Code == ErrProjectBusy().Code
}

// Run validates the mutation id (422 and false when invalid, before any
// transaction; skipped after IgnoreMutationID), then runs fn in a transaction that wakes the dispatcher on
// commit. A lock wait over lockTimeout is 503 project_busy with Retry-After.
// On another error it writes, in order: the mapper's result, a *httpx.Error,
// or 500 internal. It reports whether fn succeeded.
func (m *Runner) Run(w http.ResponseWriter, r *http.Request, fn func(ctx context.Context, tx pgx.Tx) error) bool {
	if !m.noID {
		if _, e := ID(r); e != nil {
			httpx.WriteError(w, e)
			return false
		}
	}
	err := db.WithTx(r.Context(), m.pool, func(ctx context.Context, tx pgx.Tx) error {
		if m.notify != nil {
			db.OnCommit(ctx, m.notify)
		}
		if err := SetLockTimeout(ctx, tx, lockTimeout); err != nil {
			return err
		}
		return fn(ctx, tx)
	})
	if err == nil {
		return true
	}
	if IsLockTimeout(err) {
		slog.Warn(m.name+": lock wait timed out", "method", r.Method)
		WriteProjectBusy(w)
		return false
	}
	m.WriteError(w, r, err)
	return false
}

// WriteError writes err as Run does (mapper, *httpx.Error, else logged 500),
// for handlers that fail outside Run.
func (m *Runner) WriteError(w http.ResponseWriter, r *http.Request, err error) {
	if m.mapper != nil {
		if status, body, ok := m.mapper(err); ok {
			httpx.WriteJSON(w, status, body)
			return
		}
	}
	var he *httpx.Error
	if errors.As(err, &he) {
		httpx.WriteError(w, he)
		return
	}
	where := r.URL.Path
	if m.routeOnly {
		where = "unknown"
		if rc := chi.RouteContext(r.Context()); rc != nil && rc.RoutePattern() != "" {
			where = rc.RoutePattern()
		}
	}
	slog.Error(m.name+": request failed", "method", r.Method, "path", where, "err", err)
	httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
}

// notFoundErr is access.ErrProjectNotFound: one constructor for every
// project 404, so a missing and a hidden project answer byte for byte alike.
var notFoundErr = access.ErrProjectNotFound

// ErrProjectNotFound is 404 project_not_found, byte-identical to what
// RequireWrite answers for a missing or hidden project, for handlers that
// refuse before the transaction (an unparsable project id).
func ErrProjectNotFound() *httpx.Error { return notFoundErr() }

func internalErr() *httpx.Error {
	return &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"}
}

// ErrProjectArchived answers a member write in an archived project (spec
// §5.3). Admins restore the project first.
func ErrProjectArchived() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "project_archived", Message: "Proyek ini diarsipkan. Admin bisa memulihkannya."}
}

func forbiddenErr() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Anda tidak punya akses"}
}

// RequireWrite authorises a mutating transaction. It MUST be the first
// statement of the tx: it locks the project row (FOR NO KEY UPDATE) and only
// then checks visibility, so a concurrent privacy flip or member removal
// cannot land between the check and the write, and mutations of one project
// serialise. Lock order for all callers: the project row first, then any item
// rows. Emit's later UPDATE of the same row reuses the lock. 404
// project_not_found when the project is missing or hidden from the user;
// then 409 project_archived when the project is archived (spec §5.3: every
// member write, admins included; archived_at is read under the lock, so an
// archive and a write never interleave).
//
// Not through here, so they keep working in an archived project (spec §5.3:
// the requester is never trapped by an internal decision): the public
// requester flow (/api/r/{token} confirm, reject, reply: requester package,
// locking through workflow), the confirmation-expiry job (workflow.Move as
// the system), the reconcile and the attachment sweep. Exceptions with their
// own door: project archive, restore, settings and membership
// (RequireAdminProject) and the requester email resend
// (RequireWriteAllowArchived). Personal saved views (views.CreatePersonal,
// Update, Remove) never come here either: they are the owner's own browsing
// aid, not project content (spec §5.9: owner only, while they can view the
// project, no project lock), so they stay writable in an archived project,
// which the web relies on ("only a personal view can be saved" there);
// final review M5. The auto-archive and unsnooze jobs skip archived
// projects.
//
// The hidden system project of the general pages is no project: 403
// system_project. Only page writes go through RequirePagesWrite.
func RequireWrite(ctx context.Context, tx pgx.Tx, user auth.User, projectID uuid.UUID) *httpx.Error {
	p, e := lockVisible(ctx, tx, user, projectID)
	if e != nil {
		return e
	}
	if p.IsSystem {
		return ErrSystemProject()
	}
	if p.ArchivedAt.Valid {
		return ErrProjectArchived()
	}
	return nil
}

// RequirePagesWrite is RequireWrite for the pages of a project, the system
// project's included.
func RequirePagesWrite(ctx context.Context, tx pgx.Tx, user auth.User, projectID uuid.UUID) *httpx.Error {
	p, e := lockVisible(ctx, tx, user, projectID)
	if e != nil {
		return e
	}
	if p.ArchivedAt.Valid {
		return ErrProjectArchived()
	}
	return nil
}

// ErrSystemProject answers anything but pages in the system project.
func ErrSystemProject() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "system_project", Message: "Halaman umum bukan proyek: hanya halaman yang bisa dibuat di sana."}
}

// ErrItemNotFound is 404 item_not_found: the answer for a missing item and
// for an item of a project hidden from the user, alike.
func ErrItemNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "item_not_found", Message: "Task tidak ditemukan"}
}

// RequireItemWrite is the prologue of a mutation of one item: it resolves
// the item's project with a plain read (project_id is immutable, so the read
// cannot go stale), then authorises the user with require (RequireWrite, or
// RequireWriteAllowArchived for the requester resend), which takes the
// project lock first; the caller locks the item after it. A missing item and
// a hidden project are both 404 item_not_found, so an item of a private
// project reads like an unknown one. Other refusals of require (409
// project_archived) pass through; a DB error is returned as is. It returns
// the item's project id.
func RequireItemWrite(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID,
	require func(context.Context, pgx.Tx, auth.User, uuid.UUID) *httpx.Error) (uuid.UUID, error) {
	return RequireEntityWrite(ctx, tx, user, func(q *dbq.Queries) (uuid.UUID, error) {
		return q.GetItemProjectID(ctx, itemID)
	}, ErrItemNotFound, require)
}

// RequireEntityWrite is the write prologue of one project-owned entity
// (item, page, ...): resolve reads the entity's project with a plain read
// (pgx.ErrNoRows = the entity is missing; project_id must be immutable so
// the read cannot go stale), then require (RequireWrite or a variant) takes
// the project lock and authorises. A missing entity and a hidden project
// both answer notFound(), so an entity of a private project reads like an
// unknown one; other refusals (409 project_archived) pass through; a DB
// error is returned as is. The caller locks the entity row afterwards.
func RequireEntityWrite(ctx context.Context, tx pgx.Tx, user auth.User, resolve func(*dbq.Queries) (uuid.UUID, error),
	notFound func() *httpx.Error, require func(context.Context, pgx.Tx, auth.User, uuid.UUID) *httpx.Error) (uuid.UUID, error) {
	pid, err := resolve(dbq.New(tx))
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, notFound()
	}
	if err != nil {
		return uuid.Nil, err
	}
	if e := require(ctx, tx, user, pid); e != nil {
		if e.Status == http.StatusNotFound {
			return uuid.Nil, notFound()
		}
		return uuid.Nil, e
	}
	return pid, nil
}

// RequireWriteAllowArchived is RequireWrite without the archived-project
// refusal: lock and visibility only. It is for the member's requester email
// resend alone (ruling F32b, like F21b for archived items): it re-queues an
// existing failed email to the requester and changes no member-editable
// field, and a requester must not be left without the email because the
// project was archived.
func RequireWriteAllowArchived(ctx context.Context, tx pgx.Tx, user auth.User, projectID uuid.UUID) *httpx.Error {
	_, e := lockVisible(ctx, tx, user, projectID)
	return e
}

// RequireAdminProject authorises an admin's project-level transaction
// (archive, restore, settings, membership) like RequireWrite — first
// statement, project lock, 404 when missing or hidden (admins get no bypass
// for private projects) — then 403 forbidden for a non-admin. An archived
// project is allowed. A token principal is refused first with 403
// token_not_allowed (spec §5.8.2, check order step 1: uniform, before any
// read), as a second layer behind the token route table.
func RequireAdminProject(ctx context.Context, tx pgx.Tx, user auth.User, projectID uuid.UUID) *httpx.Error {
	if user.Token != nil {
		return auth.TokenNotAllowed("")
	}
	p, e := lockVisible(ctx, tx, user, projectID)
	if e != nil {
		return e
	}
	if p.IsSystem {
		return ErrSystemProject()
	}
	if user.Role != "admin" {
		return forbiddenErr()
	}
	return nil
}

// lockVisible locks the project row and checks the principal may read it
// (access.Check); it returns that row.
func lockVisible(ctx context.Context, tx pgx.Tx, user auth.User, projectID uuid.UUID) (dbq.LockProjectRow, *httpx.Error) {
	q := dbq.New(tx)
	p, err := q.LockProject(ctx, projectID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return dbq.LockProjectRow{}, notFoundErr()
		}
		if IsLockTimeout(err) {
			return dbq.LockProjectRow{}, ErrProjectBusy()
		}
		// Returned as *httpx.Error, so WriteError's log line never sees it.
		slog.Error("require write: lock project", "project_id", projectID, "err", err)
		return dbq.LockProjectRow{}, internalErr()
	}
	// Owner visibility (404, as for a missing project), then the token's
	// project boundary (403 token_project_forbidden): spec §5.8.4 steps 2–3.
	if e := access.Check(ctx, q, user, projectID); e != nil {
		return dbq.LockProjectRow{}, e
	}
	return p, nil
}
