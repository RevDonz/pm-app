// Package cycles serves the cycles (sprints) of a project (spec §5.7): a
// named date range of 1-60 WIB days that never overlaps another cycle of the
// project. A task joins at most one cycle through work_items.cycle_id (set by
// package items, which records every change in item_scope_history for the
// burndown). A cycle has no status column: its state comes from the dates
// (State).
package cycles

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/ptrs"
)

const (
	maxName = 80
	maxGoal = 500
	maxDays = 60
	// MaxCycles is the most cycles one project may have (AppSec L4: every
	// cycle is in every snapshot). 422 too_many_cycles beyond it.
	MaxCycles = 500
)

// ErrTooManyCycles is 422 too_many_cycles (the importer refuses a file
// that would pass MaxCycles before creating any).
func ErrTooManyCycles() *httpx.Error { return errTooManyCycles() }

func errTooManyCycles() *httpx.Error {
	return unprocessable("too_many_cycles", "Maksimal 500 siklus per proyek. Hapus siklus lama yang tidak dipakai.")
}

// Cycle is a cycle as sent in the snapshot, in cycle.created/updated and in
// the POST/PATCH answers: exactly {id, project_id, name, goal, start_date,
// end_date, version, created_at}. Dates are WIB calendar dates (YYYY-MM-DD);
// goal is null when empty.
type Cycle struct {
	ID        uuid.UUID `json:"id"`
	ProjectID uuid.UUID `json:"project_id"`
	Name      string    `json:"name"`
	Goal      *string   `json:"goal"`
	StartDate string    `json:"start_date"`
	EndDate   string    `json:"end_date"`
	Version   int64     `json:"version"`
	CreatedAt time.Time `json:"created_at"`
}

// ErrNotFound is returned by Update for an unknown cycle.
var ErrNotFound = errors.New("cycles: not found")

func unprocessable(code, msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

func errName() *httpx.Error {
	return unprocessable("invalid_cycle_name", "Nama siklus 1–80 karakter.")
}

func errGoal() *httpx.Error {
	return unprocessable("invalid_cycle_goal", "Tujuan siklus maksimal 500 karakter.")
}

func errDate() *httpx.Error {
	return unprocessable("invalid_cycle_date", "Tanggal tidak valid. Pilih ulang tanggal mulai dan selesai.")
}

func errLength() *httpx.Error { return unprocessable("invalid_cycle", "Siklus harus 1–60 hari.") }

func errOverlap(name string) *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "cycle_overlap",
		Message: fmt.Sprintf("Tanggal siklus bertumpuk dengan %s.", name)}
}

func dateStr(d pgtype.Date) string { return d.Time.Format(time.DateOnly) }

func toDTO(id, projectID uuid.UUID, name string, goal *string, start, end pgtype.Date, version int64, created pgtype.Timestamptz) Cycle {
	return Cycle{ID: id, ProjectID: projectID, Name: name, Goal: goal,
		StartDate: dateStr(start), EndDate: dateStr(end), Version: version, CreatedAt: created.Time}
}

// Input is the writable part of a cycle, already parsed.
type Input struct {
	Name      string
	Goal      *string // nil when empty
	StartDate pgtype.Date
	EndDate   pgtype.Date
}

func normalizeName(s string) (string, *httpx.Error) {
	n := strings.TrimSpace(s)
	if c := utf8.RuneCountInString(n); c < 1 || c > maxName {
		return "", errName()
	}
	return n, nil
}

// normalizeGoal trims the text; empty becomes nil.
func normalizeGoal(s string) (*string, *httpx.Error) {
	g := strings.TrimSpace(s)
	if utf8.RuneCountInString(g) > maxGoal {
		return nil, errGoal()
	}
	if g == "" {
		return nil, nil
	}
	return &g, nil
}

// parseDate reads a WIB calendar date; the value is stored as the date
// column, so it is kept at UTC midnight like every other date column.
func parseDate(s *string) (pgtype.Date, *httpx.Error) {
	if s == nil {
		return pgtype.Date{}, errDate()
	}
	t, err := time.Parse(time.DateOnly, *s)
	if err != nil {
		return pgtype.Date{}, errDate()
	}
	return pgtype.Date{Time: t, Valid: true}, nil
}

// checkLength requires 1-60 days, both ends included (end >= start).
func checkLength(start, end pgtype.Date) *httpx.Error {
	if end.Time.Before(start.Time) {
		return errLength()
	}
	if days := int(end.Time.Sub(start.Time).Hours()/24) + 1; days > maxDays {
		return errLength()
	}
	return nil
}

// checkOverlap refuses dates that intersect another cycle of the project
// (except, the cycle being edited). The caller holds the project lock, which
// every cycle writer takes, so two writes cannot both pass.
func checkOverlap(ctx context.Context, q *dbq.Queries, projectID, except uuid.UUID, start, end pgtype.Date) error {
	rows, err := q.OverlappingCycle(ctx, dbq.OverlappingCycleParams{
		ProjectID: projectID, ExceptID: except, StartDate: start, EndDate: end})
	if err != nil {
		return fmt.Errorf("cycles: overlap: %w", err)
	}
	if len(rows) > 0 {
		return errOverlap(rows[0].Name)
	}
	return nil
}

func emit(ctx context.Context, tx pgx.Tx, c Cycle, typ string, actor *uuid.UUID, cmid string) error {
	b, err := json.Marshal(c)
	if err != nil {
		return err
	}
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: c.ProjectID, Type: typ, EntityID: c.ID, Version: c.Version,
		ClientMutationID: cmid, ActorUserID: actor, Payload: b,
	})
	return err
}

// Create stores a cycle and emits cycle.created. in was parsed and its
// length checked by the caller; the caller's tx took the project lock with
// RequireWrite, which serialises the overlap check and the MaxCycles cap.
func Create(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, in Input, actor uuid.UUID, cmid string) (Cycle, error) {
	c, err := Insert(ctx, tx, projectID, in, actor)
	if err != nil {
		return Cycle{}, err
	}
	return c, emit(ctx, tx, c, events.CycleCreated, &actor, cmid)
}

// Insert is Create without the event, for an import: it ends with one
// project.resync, which covers the new cycles.
func Insert(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, in Input, actor uuid.UUID) (Cycle, error) {
	q := dbq.New(tx)
	if e := checkLength(in.StartDate, in.EndDate); e != nil {
		return Cycle{}, e
	}
	if err := checkOverlap(ctx, q, projectID, uuid.Nil, in.StartDate, in.EndDate); err != nil {
		return Cycle{}, err
	}
	if n, err := q.CountProjectCycles(ctx, projectID); err != nil {
		return Cycle{}, fmt.Errorf("cycles: count: %w", err)
	} else if n >= MaxCycles {
		return Cycle{}, errTooManyCycles()
	}
	id, err := uuid.NewV7()
	if err != nil {
		return Cycle{}, err
	}
	r, err := q.InsertCycle(ctx, dbq.InsertCycleParams{
		ID: id, ProjectID: projectID, Name: in.Name, Goal: in.Goal,
		StartDate: in.StartDate, EndDate: in.EndDate, CreatedBy: actor,
	})
	if err != nil {
		return Cycle{}, fmt.Errorf("cycles: insert: %w", err)
	}
	return toDTO(r.ID, r.ProjectID, r.Name, r.Goal, r.StartDate, r.EndDate, r.Version, r.CreatedAt), nil
}

// Touch bumps the version of existing cycles an import attached items to.
// Its scope and status rows are backdated, so they change the past of a
// cycle that may have ended, and what is cached per (id, version)
// (ProgressCache) must be computed again. No event: the import's
// project.resync covers it. The caller's tx holds the project lock.
func Touch(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, ids []uuid.UUID) error {
	if len(ids) == 0 {
		return nil
	}
	n, err := dbq.New(tx).BumpCycleVersions(ctx, dbq.BumpCycleVersionsParams{ProjectID: projectID, Ids: ids})
	if err != nil {
		return fmt.Errorf("cycles: touch: %w", err)
	}
	if int(n) != len(ids) {
		return fmt.Errorf("cycles: touch: %d of %d cycles are not in the project", len(ids)-int(n), len(ids))
	}
	return nil
}

// Patch is a partial update; a nil (or unset) field is left alone. The goal
// may be cleared with null; the dates may not (null is 422
// invalid_cycle_date).
type Patch struct {
	Name      *string
	Goal      items.Opt[string]
	StartDate items.Opt[string]
	EndDate   items.Opt[string]
}

// Update applies p under the project lock. A date sent alone is checked
// against the stored other one. Nothing changed: the current cycle, no
// version bump and no event. Unknown cycle: ErrNotFound.
func Update(ctx context.Context, tx pgx.Tx, id uuid.UUID, p Patch, actor uuid.UUID, cmid string) (Cycle, error) {
	q := dbq.New(tx)
	cur, err := q.GetCycle(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return Cycle{}, ErrNotFound
	}
	if err != nil {
		return Cycle{}, err
	}
	next := Input{Name: cur.Name, Goal: cur.Goal, StartDate: cur.StartDate, EndDate: cur.EndDate}
	if p.Name != nil {
		n, e := normalizeName(*p.Name)
		if e != nil {
			return Cycle{}, e
		}
		next.Name = n
	}
	if p.Goal.Set {
		next.Goal = nil
		if p.Goal.Val != nil {
			g, e := normalizeGoal(*p.Goal.Val)
			if e != nil {
				return Cycle{}, e
			}
			next.Goal = g
		}
	}
	for _, d := range []struct {
		in  items.Opt[string]
		dst *pgtype.Date
	}{{p.StartDate, &next.StartDate}, {p.EndDate, &next.EndDate}} {
		if !d.in.Set {
			continue
		}
		v, e := parseDate(d.in.Val)
		if e != nil {
			return Cycle{}, e
		}
		*d.dst = v
	}
	datesChanged := !next.StartDate.Time.Equal(cur.StartDate.Time) || !next.EndDate.Time.Equal(cur.EndDate.Time)
	if datesChanged {
		if e := checkLength(next.StartDate, next.EndDate); e != nil {
			return Cycle{}, e
		}
	}
	if next.Name == cur.Name && ptrs.Equal(next.Goal, cur.Goal) && !datesChanged {
		return toDTO(cur.ID, cur.ProjectID, cur.Name, cur.Goal, cur.StartDate, cur.EndDate, cur.Version, cur.CreatedAt), nil
	}
	if datesChanged {
		if err := checkOverlap(ctx, q, cur.ProjectID, id, next.StartDate, next.EndDate); err != nil {
			return Cycle{}, err
		}
	}
	r, err := q.UpdateCycle(ctx, dbq.UpdateCycleParams{
		ID: id, Name: next.Name, Goal: next.Goal, StartDate: next.StartDate, EndDate: next.EndDate,
	})
	if err != nil {
		return Cycle{}, fmt.Errorf("cycles: update: %w", err)
	}
	c := toDTO(r.ID, r.ProjectID, r.Name, r.Goal, r.StartDate, r.EndDate, r.Version, r.CreatedAt)
	return c, emit(ctx, tx, c, events.CycleUpdated, &actor, cmid)
}

// LoadProjectAny returns every cycle of a project, oldest start first: the
// snapshot's cycles array.
func LoadProjectAny(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]any, error) {
	rows, err := q.ListProjectCycles(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("cycles: list: %w", err)
	}
	out := make([]any, len(rows))
	for i, r := range rows {
		out[i] = toDTO(r.ID, r.ProjectID, r.Name, r.Goal, r.StartDate, r.EndDate, r.Version, r.CreatedAt)
	}
	return out, nil
}

// project.resync reasons of the cycle bulk operations (above
// items.BulkThreshold items).
const (
	ResyncReasonCycleDeleted = "cycle_deleted"
	ResyncReasonCarryOver    = "cycle_carry_over"
)

// Remove deletes a cycle under the project lock (ruling F29). Every item in
// it — live, archived and soft-deleted — is locked in id order and detached
// in the same tx: cycle_id NULL with a version bump, a scope row
// cycle_delete each (cycle null; removed for a deleted item), and the
// events of the items that are not deleted through a BulkEmitter
// (item.updated each, nothing for an archived one, or one project.resync
// above items.BulkThreshold). Then the row is deleted and cycle.deleted
// {"id"} emitted. No activity row: the spec defines none for a cycle change.
// Unknown cycle: ErrNotFound.
func Remove(ctx context.Context, tx pgx.Tx, id uuid.UUID, actor uuid.UUID, cmid string) error {
	q := dbq.New(tx)
	cur, err := q.GetCycle(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	locked, err := q.LockCycleItems(ctx, &id)
	if err != nil {
		return fmt.Errorf("cycles: lock items: %w", err)
	}
	live, err := q.ListCycleLiveItems(ctx, &id)
	if err != nil {
		return fmt.Errorf("cycles: list items: %w", err)
	}
	rows := make([]items.Row, len(live))
	for i, r := range live {
		rows[i] = items.Row(r)
	}
	befores, err := items.LoadRows(ctx, q, cur.ProjectID, rows)
	if err != nil {
		return err
	}
	// Versions are bumped here, before the emitter sees a change (F18).
	detached, err := q.DetachCycleItems(ctx, &id)
	if err != nil {
		return fmt.Errorf("cycles: detach items: %w", err)
	}
	if len(detached) != len(locked) {
		return fmt.Errorf("cycles: delete %s: %d items locked, %d detached", id, len(locked), len(detached))
	}
	after := make(map[uuid.UUID]dbq.DetachCycleItemsRow, len(detached))
	for _, d := range detached {
		after[d.ID] = d
	}
	for _, l := range locked {
		if err := items.RecordScope(ctx, tx, items.ScopeChange{
			ProjectID: cur.ProjectID, ItemID: l.ID, EstimatePoints: l.EstimatePoints, Removed: l.DeletedAt.Valid,
			ActorUserID: &actor, Source: items.ScopeCycleDelete,
		}); err != nil {
			return err
		}
	}
	b := items.NewBulkEmitter(cur.ProjectID, len(befores))
	for _, before := range befores {
		d, ok := after[before.ID]
		if !ok {
			return fmt.Errorf("cycles: delete %s: item %s listed but not detached", id, before.ID)
		}
		next := before
		next.CycleID, next.Version, next.UpdatedAt = nil, d.Version, d.UpdatedAt.Time
		if err := b.Change(ctx, tx, &before, next, &actor, cmid); err != nil {
			return err
		}
	}
	if err := b.Finish(ctx, tx, &actor, cmid, ResyncReasonCycleDeleted); err != nil {
		return err
	}
	if err := q.DeleteCycle(ctx, id); err != nil {
		return fmt.Errorf("cycles: delete: %w", err)
	}
	payload, err := json.Marshal(map[string]uuid.UUID{"id": id})
	if err != nil {
		return err
	}
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: cur.ProjectID, Type: events.CycleDeleted, EntityID: id,
		ClientMutationID: cmid, ActorUserID: &actor, Payload: payload,
	})
	return err
}

func errTarget() *httpx.Error {
	return unprocessable("invalid_cycle_target", "Pilih siklus yang belum berakhir.")
}

// CarryOver moves the unfinished items of cycle id to cycle to, under the
// project lock, and returns how many moved. The target must be another cycle
// of the same project that has not ended on today (the WIB date), else 422
// invalid_cycle_target. Moved: items of the cycle that are not deleted, not
// archived and whose category is not done or cancelled (awaiting
// confirmation moves: it is not finished). Each gets cycle_id = to with a
// version bump, a carry_over scope row, and its event through a BulkEmitter
// (one project.resync above items.BulkThreshold). Unknown cycle:
// ErrNotFound.
func CarryOver(ctx context.Context, tx pgx.Tx, id, to uuid.UUID, today time.Time, actor uuid.UUID, cmid string) (int, error) {
	q := dbq.New(tx)
	cur, err := q.GetCycle(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrNotFound
	}
	if err != nil {
		return 0, err
	}
	if to == id {
		return 0, errTarget()
	}
	open, err := items.CycleOpen(ctx, q, cur.ProjectID, to, today)
	if err != nil {
		return 0, err
	}
	if !open {
		return 0, errTarget()
	}
	locked, err := q.LockCarryOverItems(ctx, &id)
	if err != nil {
		return 0, fmt.Errorf("cycles: lock carry-over items: %w", err)
	}
	if len(locked) == 0 {
		return 0, nil
	}
	rows := make([]items.Row, len(locked))
	ids := make([]uuid.UUID, len(locked))
	for i, r := range locked {
		rows[i], ids[i] = items.Row(r), r.ID
	}
	befores, err := items.LoadRows(ctx, q, cur.ProjectID, rows)
	if err != nil {
		return 0, err
	}
	moved, err := q.MoveItemsToCycle(ctx, dbq.MoveItemsToCycleParams{CycleID: to, Ids: ids})
	if err != nil {
		return 0, fmt.Errorf("cycles: carry over: %w", err)
	}
	if len(moved) != len(locked) {
		return 0, fmt.Errorf("cycles: carry over %s: %d items locked, %d moved", id, len(locked), len(moved))
	}
	after := make(map[uuid.UUID]dbq.MoveItemsToCycleRow, len(moved))
	for _, m := range moved {
		after[m.ID] = m
	}
	b := items.NewBulkEmitter(cur.ProjectID, len(befores))
	target := to
	for _, before := range befores {
		m, ok := after[before.ID]
		if !ok {
			return 0, fmt.Errorf("cycles: carry over %s: item %s locked but not moved", id, before.ID)
		}
		if err := items.RecordScope(ctx, tx, items.ScopeChange{
			ProjectID: cur.ProjectID, ItemID: before.ID, CycleID: &target, EstimatePoints: before.EstimatePoints,
			ActorUserID: &actor, Source: items.ScopeCarryOver,
		}); err != nil {
			return 0, err
		}
		next := before
		next.CycleID, next.Version, next.UpdatedAt = &target, m.Version, m.UpdatedAt.Time
		if err := b.Change(ctx, tx, &before, next, &actor, cmid); err != nil {
			return 0, err
		}
	}
	return len(befores), b.Finish(ctx, tx, &actor, cmid, ResyncReasonCarryOver)
}
