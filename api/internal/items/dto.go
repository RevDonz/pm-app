// Package items implements work items: CRUD, the DTO, activity and followers.
// Every change bumps the item version, is written together with its sync event
// in the same transaction, and is logged as activity.
package items

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
)

// ErrNotFound is returned by Load when the item does not exist or is deleted.
var ErrNotFound = errors.New("items: not found")

// Actor is who caused a change. Kind is member, requester or system. It lives
// here so workflow, notify and comments can all import it without a cycle.
type Actor struct {
	UserID *uuid.UUID
	Label  string
	Kind   string
}

// Hooks are wired by the server to notify and workflow. Nil funcs are skipped.
type Hooks struct {
	// OnAssigned receives only the newly added assignee ids.
	OnAssigned func(ctx context.Context, tx pgx.Tx, item DTO, userIDs []uuid.UUID, actor Actor) error
	// OnRequesterEmailChanged runs when the email of an awaiting_confirmation
	// item was changed to a new non-empty address.
	OnRequesterEmailChanged func(ctx context.Context, tx pgx.Tx, item DTO) error
}

// DTO is the item as sent to clients and carried in item.* events.
type DTO struct {
	ID          uuid.UUID       `json:"id"`
	ProjectID   uuid.UUID       `json:"project_id"`
	Number      int32           `json:"number"`
	Key         string          `json:"key"`
	Type        string          `json:"type"`
	Title       string          `json:"title"`
	Description json.RawMessage `json:"description"`
	StatusID    uuid.UUID       `json:"status_id"`
	Priority    string          `json:"priority"`
	SortKey     string          `json:"sort_key"`
	DueDate     *string         `json:"due_date"`
	AssigneeIDs []uuid.UUID     `json:"assignee_ids"`
	LabelIDs    []uuid.UUID     `json:"label_ids"`
	CreatedBy   uuid.UUID       `json:"created_by"`
	Requester   *Requester      `json:"requester"`
	Bug         *Bug            `json:"bug"`
	Version     int64           `json:"version"`
	CreatedAt   time.Time       `json:"created_at"`
	UpdatedAt   time.Time       `json:"updated_at"`
}

// Requester is the external person who asked for the work. It is null on the
// DTO when the item has no requester email.
type Requester struct {
	Name         string        `json:"name"`
	Email        string        `json:"email"`
	Confirmation *Confirmation `json:"confirmation"`
	LastEmail    *LastEmail    `json:"last_email"`
}

// Confirmation is the latest confirmation round of the item, in any status.
type Confirmation struct {
	ID        uuid.UUID `json:"id"`
	Round     int32     `json:"round"`
	Status    string    `json:"status"`
	ExpiresAt time.Time `json:"expires_at"`
	Note      *string   `json:"note"`
}

// LastEmail is the latest requester-facing outbox row of the item. UpdatedAt is
// sent_at once sent, else the row's created_at.
type LastEmail struct {
	OutboxID  uuid.UUID `json:"outbox_id"`
	Kind      string    `json:"kind"`
	Status    string    `json:"status"`
	UpdatedAt time.Time `json:"updated_at"`
}

// Bug holds the bug-only fields.
type Bug struct {
	Severity    *string `json:"severity"`
	AppVersion  *string `json:"app_version"`
	Environment *string `json:"environment"`
	Steps       *string `json:"steps"`
}

// Load returns one item DTO. q may be a pool or a transaction.
func Load(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) (DTO, error) {
	row, err := q.GetItem(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return DTO{}, ErrNotFound
	}
	if err != nil {
		return DTO{}, fmt.Errorf("items: load: %w", err)
	}
	key, err := q.GetProjectKey(ctx, row.ProjectID)
	if err != nil {
		return DTO{}, fmt.Errorf("items: load project key: %w", err)
	}
	out, err := assemble(ctx, q, key, []dbq.WorkItem{row})
	if err != nil {
		return DTO{}, err
	}
	return out[0], nil
}

// LoadProject returns every non-deleted item of the project ordered by
// (sort_key, id), loading children in four batched queries.
func LoadProject(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]DTO, error) {
	rows, err := q.ListProjectItems(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("items: list project items: %w", err)
	}
	if len(rows) == 0 {
		return []DTO{}, nil
	}
	key, err := q.GetProjectKey(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("items: load project key: %w", err)
	}
	return assemble(ctx, q, key, rows)
}

// LoadProjectAny is LoadProject typed for projects.ItemLoader (the snapshot).
func LoadProjectAny(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]any, error) {
	dtos, err := LoadProject(ctx, q, projectID)
	if err != nil {
		return nil, err
	}
	out := make([]any, len(dtos))
	for i, d := range dtos {
		out[i] = d
	}
	return out, nil
}

func assemble(ctx context.Context, q *dbq.Queries, key string, rows []dbq.WorkItem) ([]DTO, error) {
	ids := make([]uuid.UUID, len(rows))
	for i, r := range rows {
		ids[i] = r.ID
	}
	assignees := map[uuid.UUID][]uuid.UUID{}
	as, err := q.ListItemAssignees(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load assignees: %w", err)
	}
	for _, a := range as {
		assignees[a.ItemID] = append(assignees[a.ItemID], a.UserID)
	}
	labels := map[uuid.UUID][]uuid.UUID{}
	ls, err := q.ListItemLabels(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load labels: %w", err)
	}
	for _, l := range ls {
		labels[l.ItemID] = append(labels[l.ItemID], l.LabelID)
	}
	confs := map[uuid.UUID]*Confirmation{}
	cs, err := q.ListLatestConfirmations(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load confirmations: %w", err)
	}
	for _, c := range cs {
		confs[c.ItemID] = &Confirmation{ID: c.ID, Round: c.Round, Status: c.Status, ExpiresAt: c.ExpiresAt.Time, Note: c.Note}
	}
	emails := map[uuid.UUID]*LastEmail{}
	es, err := q.ListLastRequesterEmails(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load last emails: %w", err)
	}
	for _, e := range es {
		if e.ItemID != nil {
			emails[*e.ItemID] = &LastEmail{OutboxID: e.OutboxID, Kind: e.Kind, Status: e.Status, UpdatedAt: e.UpdatedAt.Time}
		}
	}

	out := make([]DTO, len(rows))
	for i, r := range rows {
		d := DTO{
			ID: r.ID, ProjectID: r.ProjectID, Number: r.Number, Key: fmt.Sprintf("%s-%d", key, r.Number),
			Type: r.Type, Title: r.Title, StatusID: r.StatusID, Priority: r.Priority, SortKey: r.SortKey,
			AssigneeIDs: orEmpty(assignees[r.ID]), LabelIDs: orEmpty(labels[r.ID]), CreatedBy: r.CreatedBy,
			Version: r.Version, CreatedAt: r.CreatedAt.Time, UpdatedAt: r.UpdatedAt.Time,
		}
		if len(r.Description) > 0 {
			d.Description = json.RawMessage(r.Description)
		}
		if r.DueDate.Valid {
			s := r.DueDate.Time.Format(time.DateOnly)
			d.DueDate = &s
		}
		if r.RequesterEmail != nil && *r.RequesterEmail != "" {
			name := ""
			if r.RequesterName != nil {
				name = *r.RequesterName
			}
			d.Requester = &Requester{Name: name, Email: *r.RequesterEmail, Confirmation: confs[r.ID], LastEmail: emails[r.ID]}
		}
		if r.Type == "bug" || r.BugSeverity != nil || r.BugAppVersion != nil || r.BugEnvironment != nil || r.BugSteps != nil {
			d.Bug = &Bug{Severity: r.BugSeverity, AppVersion: r.BugAppVersion, Environment: r.BugEnvironment, Steps: r.BugSteps}
		}
		out[i] = d
	}
	return out, nil
}

func orEmpty(s []uuid.UUID) []uuid.UUID {
	if s == nil {
		return []uuid.UUID{}
	}
	return s
}

func dateOf(t *time.Time) pgtype.Date {
	if t == nil {
		return pgtype.Date{}
	}
	return pgtype.Date{Time: time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC), Valid: true}
}

// diffIDs returns (added, removed) going from old to next.
func diffIDs(old, next []uuid.UUID) (added, removed []uuid.UUID) {
	for _, id := range next {
		if !slices.Contains(old, id) {
			added = append(added, id)
		}
	}
	for _, id := range old {
		if !slices.Contains(next, id) {
			removed = append(removed, id)
		}
	}
	return added, removed
}
