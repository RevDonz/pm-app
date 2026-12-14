// Package views serves saved views (spec §5.9): a named filter, layout and
// List sort per project.
//
// A shared view belongs to the project: any member with write access manages
// it (RequireWrite: project lock, 409 project_archived in an archived
// project), it is in the snapshot and synced through view.created/updated
// (the DTO) and view.deleted {"id"}.
//
// A personal view belongs to its owner alone: only the owner reads or
// changes it, and only while the owner may view the project (else 404, the same
// answer as an unknown id). It takes no project lock and never writes a
// project_events row, so nobody else learns its name or filter; after commit
// the owner's other tabs get the frame {"type":"views_changed","project_id"}
// (lost when a socket is down: the web refetches on every reconnect).
// Personal views stay writable in an archived project: they are the user's
// own reading aid, not project content, and the spec's only condition for
// them is that the owner can still view the project (the archived project
// stays viewable).
//
// A member removed from a private project keeps their personal views stored
// (unreachable, 404); they come back, and count toward the limit, if the
// member is added again. owner_user_id is ON DELETE CASCADE for both scopes,
// so deleting a user would also delete the shared views they created; users
// are only ever deactivated today, which keeps them.
//
// scope never changes ("Bagikan" makes a shared copy). The stored filter is
// always json.Marshal of filter.Parse's result (canonical, ruling F33),
// never the request body.
package views

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"pmapp/internal/access"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/filter"
	"pmapp/internal/httpx"
	"pmapp/internal/mutation"
)

// Scopes.
const (
	ScopePersonal = "personal"
	ScopeShared   = "shared"
)

// sortKeys are the List columns a view may sort by: the web's ListSortKey
// (web/src/components/list/ListView.tsx: key, title, status, priority,
// assignees, due) plus the Fase 2 List fields. A new sortable column needs
// its key here first.
var sortKeys = []string{"key", "title", "status", "priority", "assignees", "due", "start", "estimate", "created_at", "updated_at"}

const (
	// MaxViews is the limit of personal views per user per project and of
	// shared views per project.
	MaxViews = 50
	maxName  = 60
	// maxFilterBytes caps the stored (canonical) filter: shared views are
	// in every snapshot (ruling F3), and Parse's per-field caps alone allow
	// about 20 KB.
	maxFilterBytes = 8 << 10
)

// lockPersonalViews is the class id (int4) of the two-key advisory lock
// pg_advisory_xact_lock(class, hashtext(project:owner)) that serialises one
// owner's personal views of a project for the limit. Registered in
// api/internal/jobs/prune.go (0x706d_00xx range).
const lockPersonalViews int32 = 0x706d_0011

// UserPublisher pushes a frame to every live connection of one user (the
// realtime hub).
type UserPublisher interface {
	PublishUser(userID uuid.UUID, msg any)
}

// DTO is a saved view as answered by the API, in the snapshot (shared only)
// and in view.created/view.updated. Sort is omitted when null (ruling F3):
// clients read a missing key as null.
type DTO struct {
	ID          uuid.UUID       `json:"id"`
	ProjectID   uuid.UUID       `json:"project_id"`
	Scope       string          `json:"scope"`
	OwnerUserID uuid.UUID       `json:"owner_user_id"`
	Name        string          `json:"name"`
	Filter      json.RawMessage `json:"filter"`
	Layout      string          `json:"layout"`
	Sort        json.RawMessage `json:"sort,omitempty"`
	Version     int64           `json:"version"`
	CreatedAt   time.Time       `json:"created_at"`
	UpdatedAt   time.Time       `json:"updated_at"`
	UpdatedBy   *uuid.UUID      `json:"updated_by"`
}

func toDTO(v dbq.SavedView) DTO {
	return DTO{ID: v.ID, ProjectID: v.ProjectID, Scope: v.Scope, OwnerUserID: v.OwnerUserID, Name: v.Name,
		Filter: v.Filter, Layout: v.Layout, Sort: v.Sort, Version: v.Version,
		CreatedAt: v.CreatedAt.Time, UpdatedAt: v.UpdatedAt.Time, UpdatedBy: v.UpdatedBy}
}

// Sort is the List order of a view.
type Sort struct {
	Key string `json:"key"`
	Dir string `json:"dir"`
}

func unprocessable(code, msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

func errName() *httpx.Error {
	return unprocessable("invalid_view_name", "Nama tampilan 1–60 karakter.")
}

func errScope() *httpx.Error {
	return unprocessable("invalid_view_scope", "Jenis tampilan tidak valid.")
}

func errLayout() *httpx.Error {
	return unprocessable("invalid_view_layout", "Tata letak tampilan tidak valid.")
}

func errSort() *httpx.Error {
	return unprocessable("invalid_view_sort", "Urutan tampilan tidak valid.")
}

func errTaken() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "view_name_taken", Message: "Nama tampilan sudah dipakai."}
}

func errTooMany() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "too_many_views", Message: "Maksimal 50 tampilan."}
}

// errNotFound is the answer for an unknown view, another user's personal
// view and a view of a project the user cannot see: one answer, no oracle.
func errNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "view_not_found", Message: "Tampilan tidak ditemukan."}
}

func errProjectNotFound() *httpx.Error {
	return access.ErrProjectNotFound()
}

func normalizeName(s string) (string, *httpx.Error) {
	n := strings.TrimSpace(s)
	if c := utf8.RuneCountInString(n); c < 1 || c > maxName {
		return "", errName()
	}
	return n, nil
}

// Layouts are the saved-view layouts (Papan, Daftar, Tabel, Kalender,
// Gantt), the values saved_views_layout_check allows (0025).
var Layouts = []string{"board", "list", "spreadsheet", "calendar", "gantt"}

func checkLayout(s string) *httpx.Error {
	if !slices.Contains(Layouts, s) {
		return errLayout()
	}
	return nil
}

// parseSort reads a sort value: nil for JSON null; {"key": one of sortKeys,
// "dir": asc|desc} else 422 invalid_view_sort. A key inside other
// than exactly "key" or "dir" is 400 invalid_json, like every unknown request
// field. It returns the canonical JSON to store.
func parseSort(raw json.RawMessage) ([]byte, *httpx.Error) {
	if string(raw) == "null" {
		return nil, nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		return nil, errSort()
	}
	for k := range m {
		if k != "key" && k != "dir" {
			return nil, httpx.ErrInvalidJSON()
		}
	}
	var s Sort
	if json.Unmarshal(m["key"], &s.Key) != nil || json.Unmarshal(m["dir"], &s.Dir) != nil {
		return nil, errSort()
	}
	if !slices.Contains(sortKeys, s.Key) || (s.Dir != "asc" && s.Dir != "desc") {
		return nil, errSort()
	}
	b, err := json.Marshal(s)
	if err != nil {
		return nil, errSort()
	}
	return b, nil
}

// parseFilter is filter.Parse answering 422 invalid_filter, returning the
// spec and its canonical JSON (what is stored), which may be at most
// maxFilterBytes.
func parseFilter(raw json.RawMessage) (filter.Spec, []byte, *httpx.Error) {
	s, err := filter.Parse(raw)
	if err != nil {
		return filter.Spec{}, nil, filter.ErrInvalidFilter()
	}
	b, err := json.Marshal(s)
	if err != nil || len(b) > maxFilterBytes {
		return filter.Spec{}, nil, filter.ErrInvalidFilter()
	}
	return s, b, nil
}

// validate is filter.Validate against the view's own project.
func validate(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, s filter.Spec) error {
	if err := filter.Validate(ctx, q, projectID, s); err != nil {
		if errors.Is(err, filter.ErrInvalid) {
			return filter.ErrInvalidFilter()
		}
		return err
	}
	return nil
}

// nameTaken maps a unique violation of either name index to 409.
func nameTaken(err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == pgerrcode.UniqueViolation &&
		(pgErr.ConstraintName == "saved_views_personal_name_idx" || pgErr.ConstraintName == "saved_views_shared_name_idx") {
		return errTaken()
	}
	return err
}

// Input is a new view, already parsed.
type Input struct {
	Name   string
	Scope  string
	Spec   filter.Spec
	Filter []byte // canonical JSON of Spec
	Layout string
	Sort   []byte // nil: no sort
}

// SpecForUse returns the filter of view viewID for a read of projectID by
// user (project analytics' sv=, spec §5.5, G84): a shared view of
// projectID, or a personal view of projectID owned by user while user can
// view its project. Anything else, an unknown id included, is 404
// view_not_found (one answer, no oracle). The stored filter is read with
// filter.Decode (lenient: a filter written by a newer version still
// evaluates); one that cannot be read at all is 422 invalid_filter. The
// caller checked user can view projectID.
func SpecForUse(ctx context.Context, q *dbq.Queries, viewID, projectID uuid.UUID, user auth.User) (filter.Spec, error) {
	v, err := q.GetView(ctx, viewID)
	if errors.Is(err, pgx.ErrNoRows) {
		return filter.Spec{}, errNotFound()
	}
	if err != nil {
		return filter.Spec{}, fmt.Errorf("views: get: %w", err)
	}
	if v.ProjectID != projectID {
		return filter.Spec{}, errNotFound()
	}
	if v.Scope != ScopeShared {
		if v.OwnerUserID != user.ID {
			return filter.Spec{}, errNotFound()
		}
		ok, err := canView(ctx, q, v.ProjectID, user)
		if err != nil {
			return filter.Spec{}, err
		}
		if !ok {
			return filter.Spec{}, errNotFound()
		}
	}
	spec, err := filter.Decode(v.Filter)
	if err != nil {
		return filter.Spec{}, filter.ErrInvalidFilter()
	}
	return spec, nil
}

// canView reports whether principal p may read the project (access.CanView).
// The request principal is passed through end to end (saved-view routes are
// session-only today; a token principal would get its project boundary).
func canView(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, p auth.User) (bool, error) {
	ok, err := access.CanView(ctx, q, p, projectID)
	if err != nil {
		return false, fmt.Errorf("views: can view: %w", err)
	}
	return ok, nil
}

// publishOnCommit sends views_changed to the owner after the tx commits.
func publishOnCommit(ctx context.Context, pub UserPublisher, owner, projectID uuid.UUID) {
	if pub == nil {
		return
	}
	db.OnCommit(ctx, func() {
		pub.PublishUser(owner, map[string]any{"type": "views_changed", "project_id": projectID})
	})
}

func emit(ctx context.Context, tx pgx.Tx, projectID, id uuid.UUID, typ string, version int64, payload any, actor uuid.UUID, cmid string) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: projectID, Type: typ, EntityID: id, Version: version,
		ClientMutationID: cmid, ActorUserID: &actor, Payload: b,
	})
	return err
}

// CreatePersonal stores a personal view of owner. No project lock: the
// owner's views are serialised by the advisory lock, which the limit check
// needs. 404 project_not_found when the owner cannot view the project. An
// archived project is no refusal: personal views are the owner's, not
// project content (the exception documented on mutation.RequireWrite).
func CreatePersonal(ctx context.Context, tx pgx.Tx, pub UserPublisher, projectID uuid.UUID, user auth.User, in Input) (DTO, error) {
	q := dbq.New(tx)
	owner := user.ID
	ok, err := canView(ctx, q, projectID, user)
	if err != nil {
		return DTO{}, err
	}
	if !ok {
		return DTO{}, errProjectNotFound()
	}
	system, err := q.IsSystemProject(ctx, projectID)
	if err != nil {
		return DTO{}, fmt.Errorf("views: system project: %w", err)
	}
	if system {
		return DTO{}, mutation.ErrSystemProject()
	}
	if err := q.LockPersonalViews(ctx, dbq.LockPersonalViewsParams{Class: lockPersonalViews, ProjectID: projectID, OwnerUserID: owner}); err != nil {
		return DTO{}, fmt.Errorf("views: lock personal: %w", err)
	}
	n, err := q.CountPersonalViews(ctx, dbq.CountPersonalViewsParams{ProjectID: projectID, OwnerUserID: owner})
	if err != nil {
		return DTO{}, fmt.Errorf("views: count personal: %w", err)
	}
	if n >= MaxViews {
		return DTO{}, errTooMany()
	}
	v, err := insert(ctx, q, projectID, owner, in)
	if err != nil {
		return DTO{}, err
	}
	publishOnCommit(ctx, pub, owner, projectID)
	return v, nil
}

// CreateShared stores a shared view and emits view.created. The caller's tx
// took the project lock with RequireWrite, which serialises the limit check.
func CreateShared(ctx context.Context, tx pgx.Tx, projectID, actor uuid.UUID, in Input, cmid string) (DTO, error) {
	q := dbq.New(tx)
	n, err := q.CountSharedViews(ctx, projectID)
	if err != nil {
		return DTO{}, fmt.Errorf("views: count shared: %w", err)
	}
	if n >= MaxViews {
		return DTO{}, errTooMany()
	}
	v, err := insert(ctx, q, projectID, actor, in)
	if err != nil {
		return DTO{}, err
	}
	return v, emit(ctx, tx, projectID, v.ID, events.ViewCreated, v.Version, v, actor, cmid)
}

func insert(ctx context.Context, q *dbq.Queries, projectID, owner uuid.UUID, in Input) (DTO, error) {
	if err := validate(ctx, q, projectID, in.Spec); err != nil {
		return DTO{}, err
	}
	id, err := uuid.NewV7()
	if err != nil {
		return DTO{}, err
	}
	r, err := q.InsertView(ctx, dbq.InsertViewParams{ID: id, ProjectID: projectID, Scope: in.Scope, OwnerUserID: owner,
		Name: in.Name, Filter: in.Filter, Layout: in.Layout, Sort: in.Sort})
	if err != nil {
		return DTO{}, nameTaken(err)
	}
	return toDTO(r), nil
}

// Patch is a partial update, already parsed; nil fields are left alone.
type Patch struct {
	Name    *string
	Spec    *filter.Spec
	Filter  []byte // canonical JSON of Spec, when Spec is set
	Layout  *string
	SetSort bool
	Sort    []byte // nil with SetSort: clear
}

func (p Patch) empty() bool { return p.Name == nil && p.Spec == nil && p.Layout == nil && !p.SetSort }

// load reads the view and checks the user may change it: a personal view
// only by its owner while they can view its project. Shared views are
// checked by the caller's RequireWrite. Anything else is errNotFound.
func load(ctx context.Context, q *dbq.Queries, id uuid.UUID, user auth.User) (dbq.SavedView, error) {
	userID := user.ID
	v, err := q.GetView(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return dbq.SavedView{}, errNotFound()
	}
	if err != nil {
		return dbq.SavedView{}, fmt.Errorf("views: get: %w", err)
	}
	if v.Scope == ScopePersonal {
		if v.OwnerUserID != userID {
			return dbq.SavedView{}, errNotFound()
		}
		ok, err := canView(ctx, q, v.ProjectID, user)
		if err != nil {
			return dbq.SavedView{}, err
		}
		if !ok {
			return dbq.SavedView{}, errNotFound()
		}
	}
	return v, nil
}

// Update applies p to the view cur (read by load, and for a shared view
// after RequireWrite), validating a new filter against the view's own
// project. Personal: publishes views_changed on commit; shared: emits
// view.updated. An empty patch changes nothing.
func Update(ctx context.Context, tx pgx.Tx, pub UserPublisher, cur dbq.SavedView, p Patch, actor uuid.UUID, cmid string) (DTO, error) {
	if p.empty() {
		return toDTO(cur), nil
	}
	q := dbq.New(tx)
	if p.Spec != nil {
		if err := validate(ctx, q, cur.ProjectID, *p.Spec); err != nil {
			return DTO{}, err
		}
	}
	r, err := q.UpdateView(ctx, dbq.UpdateViewParams{Name: p.Name, Filter: p.Filter, Layout: p.Layout,
		SetSort: p.SetSort, Sort: p.Sort, UpdatedBy: &actor, ID: cur.ID, Scope: cur.Scope})
	if errors.Is(err, pgx.ErrNoRows) {
		return DTO{}, errNotFound() // deleted meanwhile
	}
	if err != nil {
		return DTO{}, nameTaken(err)
	}
	v := toDTO(r)
	if v.Scope == ScopePersonal {
		publishOnCommit(ctx, pub, v.OwnerUserID, v.ProjectID)
		return v, nil
	}
	return v, emit(ctx, tx, v.ProjectID, v.ID, events.ViewUpdated, v.Version, v, actor, cmid)
}

// Remove deletes the view cur (read by load, and for a shared view after
// RequireWrite). Personal: views_changed on commit; shared: view.deleted
// {"id"}.
func Remove(ctx context.Context, tx pgx.Tx, pub UserPublisher, cur dbq.SavedView, actor uuid.UUID, cmid string) error {
	n, err := dbq.New(tx).DeleteView(ctx, dbq.DeleteViewParams{ID: cur.ID, Scope: cur.Scope})
	if err != nil {
		return fmt.Errorf("views: delete: %w", err)
	}
	if n == 0 {
		return errNotFound()
	}
	if cur.Scope == ScopePersonal {
		publishOnCommit(ctx, pub, cur.OwnerUserID, cur.ProjectID)
		return nil
	}
	return emit(ctx, tx, cur.ProjectID, cur.ID, events.ViewDeleted, 0, map[string]uuid.UUID{"id": cur.ID}, actor, cmid)
}

// ListPersonal returns user's personal views of the project, by name.
// 404 project_not_found when the user cannot view it.
func ListPersonal(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, user auth.User) ([]DTO, error) {
	userID := user.ID
	ok, err := canView(ctx, q, projectID, user)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errProjectNotFound()
	}
	rows, err := q.ListPersonalViews(ctx, dbq.ListPersonalViewsParams{ProjectID: projectID, OwnerUserID: userID})
	if err != nil {
		return nil, fmt.Errorf("views: list personal: %w", err)
	}
	out := make([]DTO, len(rows))
	for i, r := range rows {
		out[i] = toDTO(r)
	}
	return out, nil
}

// LoadProjectAny returns the project's shared views, by name, for the
// snapshot (projects.Loaders.Views). Personal views are never in it.
func LoadProjectAny(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]any, error) {
	rows, err := q.ListSharedViews(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("views: list shared: %w", err)
	}
	out := make([]any, len(rows))
	for i, r := range rows {
		out[i] = toDTO(r)
	}
	return out, nil
}
