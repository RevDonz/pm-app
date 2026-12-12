// Package statuses lets admins add, rename, recolor, recategorise, reorder
// and delete a project's statuses (spec §5.1). It may import workflow and
// projects; projects never imports it.
//
// Every function here runs in a tx whose first statement took the project
// lock (mutation.RequireWrite). Lock order: project → status (LockStatus) →
// items (by id) → confirmation. The status row is always re-read under the
// project lock, never trusted from before it. Logic keys off the category,
// never the name.
package statuses

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/projects"
	"pmapp/internal/workflow"
)

// MaxStatuses is the most statuses a project may have.
const MaxStatuses = 20

// maxNameLen is the longest status name, in runes, after trimming.
const maxNameLen = 40

// nameIndex is the unique index on (project_id, lower(name)) (0014).
const nameIndex = "statuses_project_name_idx"

// CategoryLabel is the UI label of each status category: the one list the
// whole app uses (Fase 3 §5.0.7; the web's CATEGORY_LABEL matches it).
var CategoryLabel = map[string]string{
	"backlog":               "Backlog",
	"unstarted":             "Belum dimulai",
	"started":               "Sedang dikerjakan",
	"review":                "Review",
	"awaiting_confirmation": "Menunggu Konfirmasi",
	"done":                  "Selesai",
	"cancelled":             "Dibatalkan",
}

// categoryOrder is the board order of the categories; a new status of a
// category the project has none of is placed at that category's slot.
var categoryOrder = []string{"backlog", "unstarted", "started", "review", "awaiting_confirmation", "done", "cancelled"}

// Required reports whether a project must keep at least one status of
// category (all but backlog and review).
func Required(category string) bool {
	switch category {
	case "unstarted", "started", "awaiting_confirmation", "done", "cancelled":
		return true
	}
	return false
}

func validCategory(c string) bool { return slices.Contains(categoryOrder, c) }

func rank(c string) int { return slices.Index(categoryOrder, c) }

func apiErr(status int, code, msg string) *httpx.Error {
	return &httpx.Error{Status: status, Code: code, Message: msg}
}

// ErrNotFound answers an unknown status, or one of a project hidden from the user.
func ErrNotFound() *httpx.Error {
	return apiErr(http.StatusNotFound, "status_not_found", "Status tidak ditemukan.")
}

func errInvalidName() *httpx.Error {
	return apiErr(http.StatusUnprocessableEntity, "invalid_status_name", "Nama status 1–40 karakter.")
}

func errInvalidCategory() *httpx.Error {
	return apiErr(http.StatusUnprocessableEntity, "invalid_status_category", "Kategori status tidak valid.")
}

func errNameTaken() *httpx.Error {
	return apiErr(http.StatusConflict, "status_name_taken", "Nama status sudah dipakai di proyek ini.")
}

func errTooMany() *httpx.Error {
	return apiErr(http.StatusConflict, "too_many_statuses", "Maksimal 20 status per proyek.")
}

func errNotEmpty() *httpx.Error {
	return apiErr(http.StatusConflict, "status_not_empty", "Kosongkan status ini dulu untuk mengganti kategorinya.")
}

func errInvalidMoveTarget() *httpx.Error {
	return apiErr(http.StatusUnprocessableEntity, "invalid_move_target", "Pilih status tujuan dengan kategori yang sama.")
}

func errHasPendingConfirmation() *httpx.Error {
	return apiErr(http.StatusConflict, "status_has_pending_confirmation", "Masih ada task yang menunggu konfirmasi pemohon di status ini.")
}

func errInvalidOrder() *httpx.Error {
	return apiErr(http.StatusUnprocessableEntity, "invalid_order", "Urutan status tidak valid.")
}

// ErrRequired answers a change that would leave the project without a status
// of a required category.
func ErrRequired(category string) *httpx.Error {
	return apiErr(http.StatusConflict, "status_required",
		"Proyek harus punya minimal satu status "+CategoryLabel[category]+".")
}

// normalizeName trims s and checks it is 1–40 runes.
func normalizeName(s string) (string, *httpx.Error) {
	n := strings.TrimSpace(s)
	if c := utf8.RuneCountInString(n); c < 1 || c > maxNameLen {
		return "", errInvalidName()
	}
	return n, nil
}

// isNameTaken reports a violation of the case-insensitive name index (the
// backstop of the StatusNameTaken pre-check).
func isNameTaken(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == pgerrcode.UniqueViolation && pgErr.ConstraintName == nameIndex
}

func toDTO(s dbq.Status) projects.Status {
	return projects.Status{ID: s.ID, Name: s.Name, Category: s.Category, Position: s.Position, Color: s.Color}
}

// List returns the project's statuses in position order.
func List(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]projects.Status, error) {
	rows, err := q.ListStatuses(ctx, projectID)
	if err != nil {
		return nil, err
	}
	out := make([]projects.Status, len(rows))
	for i, r := range rows {
		out[i] = projects.Status{ID: r.ID, Name: r.Name, Category: r.Category, Position: r.Position, Color: r.Color}
	}
	return out, nil
}

// CheckKeepsRequired returns status_required when moving st out of its
// category (a category change, or a delete) would leave the project without
// a status of a required category. all is the project's current list.
func CheckKeepsRequired(all []projects.Status, st projects.Status) error {
	if !Required(st.Category) {
		return nil
	}
	for _, s := range all {
		if s.ID != st.ID && s.Category == st.Category {
			return nil
		}
	}
	return ErrRequired(st.Category)
}

// Actor identifies who changed the statuses, for the events and the
// activity of reassigned items.
type Actor struct {
	UserID           uuid.UUID
	Label            string // the user's name, the activity label of a reassign
	ClientMutationID string
}

// EmitUpdated re-reads the project's statuses and emits status.updated
// {"statuses":[…]} (the full list in position order) in the caller's tx. It
// returns the list. entity is the status the change was about (uuid.Nil for
// a reorder).
func EmitUpdated(ctx context.Context, tx pgx.Tx, projectID, entity uuid.UUID, actor Actor) ([]projects.Status, error) {
	list, err := List(ctx, dbq.New(tx), projectID)
	if err != nil {
		return nil, err
	}
	b, err := json.Marshal(map[string]any{"statuses": list})
	if err != nil {
		return nil, err
	}
	uid := actor.UserID
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: projectID, Type: events.StatusUpdated, EntityID: entity,
		ActorUserID: &uid, ClientMutationID: actor.ClientMutationID, Payload: b,
	})
	return list, err
}

// CreateInput is a new status; Name is trimmed and validated by Create.
type CreateInput struct {
	Name, Category, Color string
}

// Create adds a status to the project and returns it. It is placed after the
// last status of its category or, when the project has none, after the last
// status of an earlier category in categoryOrder (first when there is none);
// positions are then rewritten 0..n-1. Emits status.updated.
func Create(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, in CreateInput, actor Actor) (projects.Status, error) {
	name, e := normalizeName(in.Name)
	if e != nil {
		return projects.Status{}, e
	}
	if e := projects.ValidColor(in.Color); e != nil {
		return projects.Status{}, e
	}
	if !validCategory(in.Category) {
		return projects.Status{}, errInvalidCategory()
	}
	q := dbq.New(tx)
	all, err := List(ctx, q, projectID)
	if err != nil {
		return projects.Status{}, err
	}
	if len(all) >= MaxStatuses {
		return projects.Status{}, errTooMany()
	}
	taken, err := q.StatusNameTaken(ctx, dbq.StatusNameTakenParams{ProjectID: projectID, Name: name, ExceptID: uuid.Nil})
	if err != nil {
		return projects.Status{}, err
	}
	if taken {
		return projects.Status{}, errNameTaken()
	}

	at := placement(all, in.Category)
	id, err := uuid.NewV7()
	if err != nil {
		return projects.Status{}, err
	}
	err = q.InsertStatus(ctx, dbq.InsertStatusParams{ID: id, ProjectID: projectID, Name: name,
		Category: in.Category, Position: int32(at), Color: in.Color})
	if isNameTaken(err) {
		return projects.Status{}, errNameTaken()
	}
	if err != nil {
		return projects.Status{}, err
	}
	ids := make([]uuid.UUID, 0, len(all)+1)
	for _, s := range all[:at] {
		ids = append(ids, s.ID)
	}
	ids = append(ids, id)
	for _, s := range all[at:] {
		ids = append(ids, s.ID)
	}
	if err := setPositions(ctx, q, projectID, ids); err != nil {
		return projects.Status{}, err
	}
	list, err := EmitUpdated(ctx, tx, projectID, id, actor)
	if err != nil {
		return projects.Status{}, err
	}
	return list[at], nil
}

// placement is the index in all (position order) a new status of category
// takes: after the last status of the same category, else after the last
// status of an earlier category, else 0.
func placement(all []projects.Status, category string) int {
	same, earlier := -1, -1
	for i, s := range all {
		if s.Category == category {
			same = i
		} else if rank(s.Category) < rank(category) {
			earlier = i
		}
	}
	if same >= 0 {
		return same + 1
	}
	return earlier + 1
}

func setPositions(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, ids []uuid.UUID) error {
	n, err := q.SetStatusPositions(ctx, dbq.SetStatusPositionsParams{ProjectID: projectID, StatusIds: ids})
	if err != nil {
		return err
	}
	if int(n) != len(ids) {
		return errors.New("statuses: set positions: not every status was updated")
	}
	return nil
}

// Patch is a partial update; nil fields keep their value.
type Patch struct {
	Name     *string `json:"name"`
	Color    *string `json:"color"`
	Category *string `json:"category"`
}

// Validate trims the name and checks name, color and category formats.
func (p *Patch) Validate() *httpx.Error {
	if p.Name != nil {
		n, e := normalizeName(*p.Name)
		if e != nil {
			return e
		}
		p.Name = &n
	}
	if p.Color != nil {
		if e := projects.ValidColor(*p.Color); e != nil {
			return e
		}
	}
	if p.Category != nil && !validCategory(*p.Category) {
		return errInvalidCategory()
	}
	return nil
}

// Update applies a validated patch to st, a status row LockStatus re-read
// under the project lock. A rename may change only the case of the status's
// own name. A category change needs the status to hold no work_items row at
// all (soft-deleted included) and the project to keep a status of a required
// old category. status.updated is emitted only when something changed.
//
// The "no row at all" rule also covers archived items: a closed status that
// holds archived work cannot become open. Were it ever relaxed, a closed→open
// change would un-archive those items through archive.Reconcile (the archive
// only holds closed work): intended, per the T18 AppSec ruling.
func Update(ctx context.Context, tx pgx.Tx, st dbq.Status, p Patch, actor Actor) (projects.Status, error) {
	q := dbq.New(tx)
	if p.Name != nil && *p.Name != st.Name {
		taken, err := q.StatusNameTaken(ctx, dbq.StatusNameTakenParams{ProjectID: st.ProjectID, Name: *p.Name, ExceptID: st.ID})
		if err != nil {
			return projects.Status{}, err
		}
		if taken {
			return projects.Status{}, errNameTaken()
		}
	}
	if p.Category != nil && *p.Category != st.Category {
		all, err := List(ctx, q, st.ProjectID)
		if err != nil {
			return projects.Status{}, err
		}
		if err := CheckKeepsRequired(all, toDTO(st)); err != nil {
			return projects.Status{}, err
		}
		used, err := q.StatusHasItems(ctx, st.ID)
		if err != nil {
			return projects.Status{}, err
		}
		if used {
			return projects.Status{}, errNotEmpty()
		}
	}
	row, err := q.UpdateStatus(ctx, dbq.UpdateStatusParams{ID: st.ID, Name: p.Name, Color: p.Color, Category: p.Category})
	if isNameTaken(err) {
		return projects.Status{}, errNameTaken()
	}
	if err != nil {
		return projects.Status{}, err
	}
	if row == st {
		return toDTO(row), nil
	}
	if _, err := EmitUpdated(ctx, tx, st.ProjectID, st.ID, actor); err != nil {
		return projects.Status{}, err
	}
	return toDTO(row), nil
}

// Reorder sets the project's order to ids, which must be exactly the
// project's statuses, each once (else 422 invalid_order), and rewrites the
// positions 0..n-1. Emits status.updated and returns the new list.
func Reorder(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, ids []uuid.UUID, actor Actor) ([]projects.Status, error) {
	q := dbq.New(tx)
	all, err := List(ctx, q, projectID)
	if err != nil {
		return nil, err
	}
	if len(ids) != len(all) {
		return nil, errInvalidOrder()
	}
	want := make(map[uuid.UUID]bool, len(all))
	for _, s := range all {
		want[s.ID] = true
	}
	for _, id := range ids {
		if !want[id] {
			return nil, errInvalidOrder() // foreign, unknown or repeated
		}
		delete(want, id)
	}
	if err := setPositions(ctx, q, projectID, ids); err != nil {
		return nil, err
	}
	return EmitUpdated(ctx, tx, projectID, uuid.Nil, actor)
}

// Delete removes st, a status row LockForWrite re-read and locked under the
// project lock, after moving its items to moveTo through
// workflow.ReassignStatus (the only door to work_items.status_id). moveTo
// is uuid.Nil when the client sent none; it is required when st holds any
// work_items row (soft-deleted ones included: the FK), and checked whenever
// it is given. Checks, in order:
//   - the project keeps a status of each required category (409
//     status_required);
//   - an awaiting_confirmation status with a pending requester round on a
//     live item cannot go (409 status_has_pending_confirmation);
//   - moveTo is another status of the project with the same category, or
//     both are open (workflow.ValidReassignTarget), else 422
//     invalid_move_target.
//
// Then the items are reassigned, the row deleted, the remaining positions
// rewritten 0..n-1 and status.updated emitted, all in the caller's tx.
func Delete(ctx context.Context, tx pgx.Tx, wf *workflow.Service, st dbq.Status, moveTo uuid.UUID, actor Actor) error {
	q := dbq.New(tx)
	all, err := List(ctx, q, st.ProjectID)
	if err != nil {
		return err
	}
	if err := CheckKeepsRequired(all, toDTO(st)); err != nil {
		return err
	}
	if st.Category == "awaiting_confirmation" {
		pending, err := q.StatusHasPendingConfirmation(ctx, st.ID)
		if err != nil {
			return err
		}
		if pending {
			return errHasPendingConfirmation()
		}
	}
	used, err := q.StatusHasItems(ctx, st.ID)
	if err != nil {
		return err
	}
	if moveTo != uuid.Nil || used {
		i := slices.IndexFunc(all, func(s projects.Status) bool { return s.ID == moveTo })
		if moveTo == st.ID || i < 0 || !workflow.ValidReassignTarget(st.Category, all[i].Category) {
			return errInvalidMoveTarget()
		}
	}
	if used {
		uid := actor.UserID
		if _, err := wf.ReassignStatus(ctx, tx, st.ID, moveTo,
			items.Actor{UserID: &uid, Label: actor.Label, Kind: "member"}); err != nil {
			return err
		}
	}
	n, err := q.DeleteStatus(ctx, st.ID)
	if err != nil {
		return err
	}
	if n != 1 { // cannot happen: the row is locked
		return errors.New("statuses: delete: the status vanished under its lock")
	}
	rest := make([]uuid.UUID, 0, len(all)-1)
	for _, s := range all {
		if s.ID != st.ID {
			rest = append(rest, s.ID)
		}
	}
	if err := setPositions(ctx, q, st.ProjectID, rest); err != nil {
		return err
	}
	_, err = EmitUpdated(ctx, tx, st.ProjectID, st.ID, actor)
	return err
}
