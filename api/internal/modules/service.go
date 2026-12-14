// Package modules serves the modules of a project (spec §5.8): groups of
// tasks per feature, many-to-many with items through work_item_modules. A
// module has no status of its own; its progress is computed from its tasks.
// Membership is set through module_ids on the item (package items); deleting
// a module removes its membership rows without touching item versions, and
// clients drop the id from every item on module.deleted.
package modules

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
	maxName        = 80
	maxDescription = 2000
	// MaxModules is the most modules one project may have (AppSec L4: every
	// module is in every snapshot). 422 too_many_modules beyond it.
	MaxModules = 500
)

// ErrTooManyModules is 422 too_many_modules (the importer refuses a file
// that would pass MaxModules before creating any).
func ErrTooManyModules() *httpx.Error { return errTooManyModules() }

func errTooManyModules() *httpx.Error {
	return unprocessable("too_many_modules", "Maksimal 500 modul per proyek. Hapus modul lama yang tidak dipakai.")
}

// DTO is a module as sent in the snapshot and in module.created/updated.
type DTO struct {
	ID          uuid.UUID  `json:"id"`
	ProjectID   uuid.UUID  `json:"project_id"`
	Name        string     `json:"name"`
	Description *string    `json:"description"`
	LeadUserID  *uuid.UUID `json:"lead_user_id"`
	StartDate   *string    `json:"start_date"` // YYYY-MM-DD
	TargetDate  *string    `json:"target_date"`
	Version     int64      `json:"version"`
	CreatedAt   time.Time  `json:"created_at"`
}

// ErrNotFound is returned by Update and Remove for an unknown module.
var ErrNotFound = errors.New("modules: not found")

func unprocessable(code, msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

func errName() *httpx.Error {
	return unprocessable("invalid_module_name", "Nama modul 1–80 karakter.")
}

func errInvalid() *httpx.Error { return unprocessable("invalid_module", "Modul tidak valid.") }

func errTaken() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "module_name_taken", Message: "Nama modul sudah dipakai."}
}

func errDescription() *httpx.Error {
	return unprocessable("invalid_module_description", "Deskripsi modul maksimal 2000 karakter.")
}

func errDates() *httpx.Error {
	return unprocessable("invalid_module_dates", "Tanggal mulai tidak boleh setelah target.")
}

func errDate() *httpx.Error {
	return unprocessable("invalid_module_date", "Tanggal tidak valid. Pilih ulang tanggal mulai dan target.")
}

func dateStr(d pgtype.Date) *string {
	if !d.Valid {
		return nil
	}
	s := d.Time.Format(time.DateOnly)
	return &s
}

func toDTO(id, projectID uuid.UUID, name string, desc *string, lead *uuid.UUID, start, target pgtype.Date, version int64, created pgtype.Timestamptz) DTO {
	return DTO{ID: id, ProjectID: projectID, Name: name, Description: desc, LeadUserID: lead,
		StartDate: dateStr(start), TargetDate: dateStr(target), Version: version, CreatedAt: created.Time}
}

// Input is the writable part of a module, already parsed.
type Input struct {
	Name        string
	Description *string // plain text; nil when empty
	LeadUserID  *uuid.UUID
	StartDate   pgtype.Date
	TargetDate  pgtype.Date
}

func normalizeName(s string) (string, *httpx.Error) {
	n := strings.TrimSpace(s)
	if c := utf8.RuneCountInString(n); c < 1 || c > maxName {
		return "", errName()
	}
	return n, nil
}

// NormalizeDescription trims the text; empty becomes nil.
func normalizeDescription(s string) (*string, *httpx.Error) {
	d := strings.TrimSpace(s)
	if utf8.RuneCountInString(d) > maxDescription {
		return nil, errDescription()
	}
	if d == "" {
		return nil, nil
	}
	return &d, nil
}

func parseDate(s string) (pgtype.Date, *httpx.Error) {
	t, err := time.Parse(time.DateOnly, s)
	if err != nil {
		return pgtype.Date{}, errDate()
	}
	return pgtype.Date{Time: t, Valid: true}, nil
}

func checkDates(start, target pgtype.Date) *httpx.Error {
	if start.Valid && target.Valid && start.Time.After(target.Time) {
		return errDates()
	}
	return nil
}

// checkLead requires an active user who can view the project.
func checkLead(ctx context.Context, q *dbq.Queries, projectID, lead uuid.UUID) error {
	ok, err := q.ValidAssignees(ctx, dbq.ValidAssigneesParams{ProjectID: projectID, UserIds: []uuid.UUID{lead}})
	if err != nil {
		return fmt.Errorf("modules: check lead: %w", err)
	}
	if len(ok) != 1 {
		return errInvalid()
	}
	return nil
}

func emit(ctx context.Context, tx pgx.Tx, projectID, id uuid.UUID, typ string, version int64, payload any, actor *uuid.UUID, cmid string) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: projectID, Type: typ, EntityID: id, Version: version,
		ClientMutationID: cmid, ActorUserID: actor, Payload: b,
	})
	return err
}

// Create stores a module and emits module.created. The caller's tx took
// the project lock with RequireWrite, which serialises the name check and
// the MaxModules cap.
func Create(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, in Input, actor uuid.UUID, cmid string) (DTO, error) {
	dto, err := Insert(ctx, tx, projectID, in, actor)
	if err != nil {
		return DTO{}, err
	}
	return dto, emit(ctx, tx, projectID, dto.ID, events.ModuleCreated, dto.Version, dto, &actor, cmid)
}

// Insert is Create without the event, for an import: it ends with one
// project.resync, which covers the new modules.
func Insert(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, in Input, actor uuid.UUID) (DTO, error) {
	q := dbq.New(tx)
	if in.LeadUserID != nil {
		if err := checkLead(ctx, q, projectID, *in.LeadUserID); err != nil {
			return DTO{}, err
		}
	}
	if e := checkDates(in.StartDate, in.TargetDate); e != nil {
		return DTO{}, e
	}
	taken, err := q.ModuleNameTaken(ctx, dbq.ModuleNameTakenParams{ProjectID: projectID, Name: in.Name, ExceptID: uuid.Nil})
	if err != nil {
		return DTO{}, err
	}
	if taken {
		return DTO{}, errTaken()
	}
	if n, err := q.CountProjectModules(ctx, projectID); err != nil {
		return DTO{}, fmt.Errorf("modules: count: %w", err)
	} else if n >= MaxModules {
		return DTO{}, errTooManyModules()
	}
	id, err := uuid.NewV7()
	if err != nil {
		return DTO{}, err
	}
	r, err := q.InsertModule(ctx, dbq.InsertModuleParams{
		ID: id, ProjectID: projectID, Name: in.Name, Description: in.Description, LeadUserID: in.LeadUserID,
		StartDate: in.StartDate, TargetDate: in.TargetDate, CreatedBy: actor,
	})
	if err != nil {
		return DTO{}, fmt.Errorf("modules: insert: %w", err)
	}
	return toDTO(r.ID, r.ProjectID, r.Name, r.Description, r.LeadUserID, r.StartDate, r.TargetDate, r.Version, r.CreatedAt), nil
}

// Patch is a partial update; a nil field is left alone, Set fields (Opt) may
// be cleared with null.
type Patch struct {
	Name        *string
	Description items.Opt[string]
	LeadUserID  items.Opt[uuid.UUID]
	StartDate   items.Opt[string]
	TargetDate  items.Opt[string]
}

// Update applies p under the project lock. Nothing changed: the current DTO,
// no version bump and no event. Unknown module: ErrNotFound.
func Update(ctx context.Context, tx pgx.Tx, id uuid.UUID, p Patch, actor uuid.UUID, cmid string) (DTO, error) {
	q := dbq.New(tx)
	cur, err := q.GetModule(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return DTO{}, ErrNotFound
	}
	if err != nil {
		return DTO{}, err
	}
	next := Input{Name: cur.Name, Description: cur.Description, LeadUserID: cur.LeadUserID, StartDate: cur.StartDate, TargetDate: cur.TargetDate}
	if p.Name != nil {
		n, e := normalizeName(*p.Name)
		if e != nil {
			return DTO{}, e
		}
		next.Name = n
	}
	if p.Description.Set {
		next.Description = nil
		if p.Description.Val != nil {
			d, e := normalizeDescription(*p.Description.Val)
			if e != nil {
				return DTO{}, e
			}
			next.Description = d
		}
	}
	if p.LeadUserID.Set {
		next.LeadUserID = p.LeadUserID.Val
		// Re-sending the current lead is no change, so a lead who lost
		// access since does not block an unrelated edit.
		if next.LeadUserID != nil && !ptrs.Equal(next.LeadUserID, cur.LeadUserID) {
			if err := checkLead(ctx, q, cur.ProjectID, *next.LeadUserID); err != nil {
				return DTO{}, err
			}
		}
	}
	for _, d := range []struct {
		in  items.Opt[string]
		dst *pgtype.Date
	}{{p.StartDate, &next.StartDate}, {p.TargetDate, &next.TargetDate}} {
		if !d.in.Set {
			continue
		}
		*d.dst = pgtype.Date{}
		if d.in.Val != nil {
			v, e := parseDate(*d.in.Val)
			if e != nil {
				return DTO{}, e
			}
			*d.dst = v
		}
	}
	if p.StartDate.Set || p.TargetDate.Set {
		if e := checkDates(next.StartDate, next.TargetDate); e != nil {
			return DTO{}, e
		}
	}
	same := next.Name == cur.Name && ptrs.Equal(next.Description, cur.Description) && ptrs.Equal(next.LeadUserID, cur.LeadUserID) &&
		dateEq(next.StartDate, cur.StartDate) && dateEq(next.TargetDate, cur.TargetDate)
	if same {
		return toDTO(cur.ID, cur.ProjectID, cur.Name, cur.Description, cur.LeadUserID, cur.StartDate, cur.TargetDate, cur.Version, cur.CreatedAt), nil
	}
	taken, err := q.ModuleNameTaken(ctx, dbq.ModuleNameTakenParams{ProjectID: cur.ProjectID, Name: next.Name, ExceptID: id})
	if err != nil {
		return DTO{}, err
	}
	if taken {
		return DTO{}, errTaken()
	}
	r, err := q.UpdateModule(ctx, dbq.UpdateModuleParams{
		ID: id, Name: next.Name, Description: next.Description, LeadUserID: next.LeadUserID,
		StartDate: next.StartDate, TargetDate: next.TargetDate,
	})
	if err != nil {
		return DTO{}, fmt.Errorf("modules: update: %w", err)
	}
	dto := toDTO(r.ID, r.ProjectID, r.Name, r.Description, r.LeadUserID, r.StartDate, r.TargetDate, r.Version, r.CreatedAt)
	return dto, emit(ctx, tx, dto.ProjectID, id, events.ModuleUpdated, dto.Version, dto, &actor, cmid)
}

// Remove deletes a module and emits module.deleted {"id"}. Its membership
// rows are removed explicitly, in app code, before the module row; item
// versions are not bumped and no item event is emitted (spec §5.8): the
// event alone tells clients to drop the id from every item, however many
// there are, so there is no per-item fan-out to cap with a resync.
func Remove(ctx context.Context, tx pgx.Tx, id uuid.UUID, actor uuid.UUID, cmid string) error {
	q := dbq.New(tx)
	pid, err := q.GetModuleProjectID(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if err := q.DeleteModuleMembership(ctx, id); err != nil {
		return fmt.Errorf("modules: clear membership: %w", err)
	}
	if err := q.DeleteModule(ctx, id); err != nil {
		return fmt.Errorf("modules: delete: %w", err)
	}
	return emit(ctx, tx, pid, id, events.ModuleDeleted, 0, map[string]uuid.UUID{"id": id}, &actor, cmid)
}

// LoadProjectAny returns the modules of a project: the snapshot's modules array.
func LoadProjectAny(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]any, error) {
	rows, err := q.ListProjectModules(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("modules: list: %w", err)
	}
	out := make([]any, len(rows))
	for i, r := range rows {
		out[i] = toDTO(r.ID, r.ProjectID, r.Name, r.Description, r.LeadUserID, r.StartDate, r.TargetDate, r.Version, r.CreatedAt)
	}
	return out, nil
}

// dateEq compares two date column values by validity and calendar day, not
// with == (a pgtype.Date holds a time.Time, whose == also compares the
// location pointer and monotonic reading).
func dateEq(a, b pgtype.Date) bool {
	if !a.Valid || !b.Valid {
		return a.Valid == b.Valid
	}
	return a.Time.Equal(b.Time)
}

// DeleteForItem is the items.Hooks.OnDelete step that removes a deleted
// item's module memberships, without events or module version bumps (the
// clients drop the item on item.deleted/intake.deleted; final review M7).
func DeleteForItem(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) error {
	if err := q.DeleteModuleMembershipsForItem(ctx, itemID); err != nil {
		return fmt.Errorf("modules: delete for item: %w", err)
	}
	return nil
}
