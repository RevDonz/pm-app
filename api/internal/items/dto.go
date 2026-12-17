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
	// OnRequestersChanged runs when the requesters of an awaiting_confirmation
	// item changed (someone added or removed, an address replaced), after the
	// list was written and the links of removed ones revoked; item has the new
	// list. The workflow gives the newcomers the pending round's email, or
	// starts a new round when nobody from the old list is left, or closes
	// the round when the ones left have all confirmed. actor is the member who
	// edited the list (the late-join email throttle counts it).
	OnRequestersChanged func(ctx context.Context, tx pgx.Tx, item DTO, ch RequestersChange, actor Actor) error
	// OnDelete runs in DELETE /api/items/{id}, in order, after the soft delete
	// and before item.deleted is emitted. item is the DTO as it was, marked
	// Removed, with the version of the delete. An error rolls the delete back.
	OnDelete []func(ctx context.Context, tx pgx.Tx, item DTO) error
}

// DTO is the lean item: what the snapshot, item.created/item.updated events
// and mutation responses that do not touch the description carry. It has no
// description, only whether there is one and its revision; clients fetch the
// doc with GET /api/items/{id} (FullDTO) and cache it per (id, rev).
type DTO struct {
	ID             uuid.UUID   `json:"id"`
	ProjectID      uuid.UUID   `json:"project_id"`
	Number         int32       `json:"number"`
	Key            string      `json:"key"`
	Type           string      `json:"type"`
	Title          string      `json:"title"`
	HasDescription bool        `json:"has_description"` // description_text <> ''
	DescriptionRev int32       `json:"description_rev"`
	StatusID       uuid.UUID   `json:"status_id"`
	Priority       string      `json:"priority"`
	SortKey        string      `json:"sort_key"`
	DueDate        *string     `json:"due_date"`
	AssigneeIDs    []uuid.UUID `json:"assignee_ids"`
	LabelIDs       []uuid.UUID `json:"label_ids"`
	CreatedBy      uuid.UUID   `json:"created_by"`
	// Requester is the first requester (the task's only one before several
	// were allowed); Requesters is the whole list, first one first, omitted
	// when empty (snapshot size, ruling F3): clients read a missing key as [].
	Requester  *Requester       `json:"requester"`
	Requesters []RequesterEntry `json:"requesters,omitempty"`
	Bug        *Bug             `json:"bug"`
	Version    int64            `json:"version"`
	CreatedAt  time.Time        `json:"created_at"`
	UpdatedAt  time.Time        `json:"updated_at"`
	// ArchivedAt is set only on archived items, which reach clients through
	// GET /api/items/{id}, the archive page and lookup, never the snapshot or
	// item.created/updated; omitted when null (snapshot size, ruling F3).
	ArchivedAt *time.Time `json:"archived_at,omitempty"`
	// IntakeState is null for an ordinary item; pending, snoozed and declined
	// requests are in intake (snapshot.intake, intake.* events), accepted ones
	// are on the board again. IntakeSnoozedUntil is the WIB date
	// (YYYY-MM-DD) a snoozed request comes back. Both are omitted when null
	// (snapshot size, ruling F3): clients read a missing key as null.
	IntakeState        *string `json:"intake_state,omitempty"`
	IntakeSnoozedUntil *string `json:"intake_snoozed_until,omitempty"`
	// StartDate (YYYY-MM-DD), EstimatePoints (0-100) and ParentID (the
	// parent of a sub-task, spec §5.2) are omitted when null (snapshot size,
	// ruling F3); an estimate of 0 is sent. Clients read a missing key as
	// null.
	StartDate      *string    `json:"start_date,omitempty"`
	EstimatePoints *int16     `json:"estimate_points,omitempty"`
	ParentID       *uuid.UUID `json:"parent_id,omitempty"`
	// ModuleIDs are the modules the item belongs to (spec §5.8), sorted by
	// id; omitted when empty (snapshot size, ruling F3): clients read a
	// missing key as [].
	ModuleIDs []uuid.UUID `json:"module_ids,omitempty"`
	// AttachmentCount is the number of the item's attachments, omitted when
	// 0 (snapshot size, ruling F3): clients read a missing key as 0. It
	// changes without a version bump; clients take it from the
	// attachment.created/deleted payloads.
	AttachmentCount int `json:"attachment_count,omitempty"`
	// CycleID is the item's cycle (spec §5.7); omitted when null (snapshot
	// size, ruling F3): clients read a missing key as null.
	CycleID *uuid.UUID `json:"cycle_id,omitempty"`
	// IsPublic says the task has a public link (package taskshare), for the
	// panel's "Publik" badge; omitted when false (snapshot size, ruling F3).
	// The link itself is never part of an item.
	IsPublic bool `json:"is_public,omitempty"`

	removed bool `json:"-"` // set by Removed: the after of a soft delete (PlaceOf)
}

// FullDTO is the item with its description doc (null when there is none). It
// is sent by GET /api/items/{id}, by a PATCH whose body carried description,
// and in the 409 version_conflict body.
type FullDTO struct {
	DTO
	Description json.RawMessage `json:"description"`
}

// Requester is the external person who asked for the work. It is null on the
// DTO when the item has neither a requester name nor an email; Email is ""
// when only the name is set (the requester flow needs the email).
type Requester struct {
	Name         string        `json:"name"`
	Email        string        `json:"email"`
	Confirmation *Confirmation `json:"confirmation"`
	LastEmail    *LastEmail    `json:"last_email"`
}

// RequesterEntry is one requester of the list. Confirmed is true when this
// person confirmed in the item's latest confirmation round; LastEmail is the
// latest requester-facing email to this address.
type RequesterEntry struct {
	Name      string     `json:"name"`
	Email     string     `json:"email"`
	Confirmed bool       `json:"confirmed"`
	LastEmail *LastEmail `json:"last_email"`
	// NeedsLink is true when the item's round is pending, this person has not
	// confirmed and holds no live link made for this round (the late-join
	// email was skipped by the throttle, or its link was revoked). Decided
	// from the round's links, not from LastEmail. The resend sends them one.
	NeedsLink bool `json:"needs_link"`
}

// HasEmail reports whether r can be emailed. It is safe on a nil receiver.
func (r *Requester) HasEmail() bool { return r != nil && r.Email != "" }

// Confirmation is the latest confirmation round of the item, in any status.
type Confirmation struct {
	ID        uuid.UUID `json:"id"`
	Round     int32     `json:"round"`
	Status    string    `json:"status"`
	ExpiresAt time.Time `json:"expires_at"`
	Note      *string   `json:"note"`
	// Confirmed of Total: how many of the item's current requesters confirmed
	// in this round.
	Confirmed int `json:"confirmed"`
	Total     int `json:"total"`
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
	out, err := assemble(ctx, q, key, []Row{rowFromGet(row)})
	if err != nil {
		return DTO{}, err
	}
	return out[0], nil
}

// LoadFull returns one item with its description. q may be a pool or a
// transaction.
func LoadFull(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) (FullDTO, error) {
	d, err := Load(ctx, q, itemID)
	if err != nil {
		return FullDTO{}, err
	}
	return withDescription(ctx, q, d)
}

// withDescription adds the stored description to an item DTO that was loaded
// in the same transaction.
func withDescription(ctx context.Context, q *dbq.Queries, d DTO) (FullDTO, error) {
	desc, err := q.GetItemDescription(ctx, d.ID)
	if err != nil {
		return FullDTO{}, fmt.Errorf("items: load description: %w", err)
	}
	return fullOf(d, desc), nil
}

func fullOf(d DTO, desc []byte) FullDTO {
	f := FullDTO{DTO: d}
	if len(desc) > 0 {
		f.Description = json.RawMessage(desc)
	}
	return f
}

// LoadProject returns the board of the project (the ON_BOARD items: not
// deleted, not archived, not in intake) ordered by (sort_key, id), loading
// children in five batched queries.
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
	lean := make([]Row, len(rows))
	for i, r := range rows {
		lean[i] = rowFromList(r)
	}
	return assemble(ctx, q, key, lean)
}

// LoadProjectForAnalytics returns the analytics item set of the project
// (spec §5.5, G15): not deleted and not in intake, archived items included,
// in no particular order. The DTOs are partial, for filter.Match and
// analytics.Compute only: never send one to a client. Filled are ID,
// ProjectID, Number, Key, Type, Title, StatusID, Priority, DueDate, StartDate,
// CreatedAt, ArchivedAt, EstimatePoints, CycleID, AssigneeIDs, LabelIDs,
// ModuleIDs (ids in no particular order) and Requester with its Email only
// (nil without one); the rest is zero, IntakeState included
// (analytics' lean_test.go pins both halves). The caller checked the project
// is visible to the user.
func LoadProjectForAnalytics(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]DTO, error) {
	rows, err := q.ListAnalyticsItems(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("items: list analytics items: %w", err)
	}
	if len(rows) == 0 {
		return []DTO{}, nil
	}
	key, err := q.GetProjectKey(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("items: load project key: %w", err)
	}
	out := make([]DTO, len(rows))
	byID := make(map[uuid.UUID]*DTO, len(rows))
	for i, r := range rows {
		d := DTO{ID: r.ID, ProjectID: projectID, Number: r.Number, Key: fmt.Sprintf("%s-%d", key, r.Number),
			Type: r.Type, Title: r.Title, StatusID: r.StatusID, Priority: r.Priority,
			AssigneeIDs: []uuid.UUID{}, LabelIDs: []uuid.UUID{}, CreatedAt: r.CreatedAt.Time,
			EstimatePoints: r.EstimatePoints, CycleID: r.CycleID}
		if r.DueDate.Valid {
			s := r.DueDate.Time.Format(time.DateOnly)
			d.DueDate = &s
		}
		if r.StartDate.Valid {
			s := r.StartDate.Time.Format(time.DateOnly)
			d.StartDate = &s
		}
		if r.ArchivedAt.Valid {
			d.ArchivedAt = &r.ArchivedAt.Time
		}
		if email := strOr(r.RequesterEmail); email != "" {
			d.Requester = &Requester{Email: email}
		}
		out[i] = d
		byID[r.ID] = &out[i]
	}
	as, err := q.ListAnalyticsAssignees(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("items: load assignees: %w", err)
	}
	for _, a := range as {
		if d := byID[a.ItemID]; d != nil {
			d.AssigneeIDs = append(d.AssigneeIDs, a.UserID)
		}
	}
	ls, err := q.ListAnalyticsLabels(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("items: load labels: %w", err)
	}
	for _, l := range ls {
		if d := byID[l.ItemID]; d != nil {
			d.LabelIDs = append(d.LabelIDs, l.LabelID)
		}
	}
	ms, err := q.ListAnalyticsModules(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("items: load modules: %w", err)
	}
	for _, m := range ms {
		if d := byID[m.ItemID]; d != nil {
			d.ModuleIDs = append(d.ModuleIDs, m.ModuleID)
		}
	}
	return out, nil
}

// LoadProjectAny is LoadProject typed for projects.ItemLoader (the snapshot's
// Items).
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

// LoadProjectIntake returns the project's pending and snoozed intake
// requests, newest first, assembled like LoadProject. The caller checked the
// project is visible to the user.
func LoadProjectIntake(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]DTO, error) {
	rows, err := q.ListProjectIntake(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("items: list project intake: %w", err)
	}
	lean := make([]Row, len(rows))
	for i, r := range rows {
		lean[i] = rowFromIntake(r)
	}
	return LoadRows(ctx, q, projectID, lean)
}

// LoadProjectIntakeAny is LoadProjectIntake typed for projects.ItemLoader
// (the snapshot's Intake).
func LoadProjectIntakeAny(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]any, error) {
	dtos, err := LoadProjectIntake(ctx, q, projectID)
	if err != nil {
		return nil, err
	}
	out := make([]any, len(dtos))
	for i, d := range dtos {
		out[i] = d
	}
	return out, nil
}

// LoadRows assembles the DTOs of lean rows of one project (the archive page,
// bulk operations) with the same batched child queries as LoadProject. The
// rows keep their order; none may be of another project.
func LoadRows(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, rows []Row) ([]DTO, error) {
	if len(rows) == 0 {
		return []DTO{}, nil
	}
	for _, r := range rows {
		if r.ProjectID != projectID {
			return nil, fmt.Errorf("items: load rows: item %s is not in project %s", r.ID, projectID)
		}
	}
	key, err := q.GetProjectKey(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("items: load project key: %w", err)
	}
	return assemble(ctx, q, key, rows)
}

func assemble(ctx context.Context, q *dbq.Queries, key string, rows []Row) ([]DTO, error) {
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
	modules := map[uuid.UUID][]uuid.UUID{}
	ms, err := q.ListItemModules(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load modules: %w", err)
	}
	for _, m := range ms {
		modules[m.ItemID] = append(modules[m.ItemID], m.ModuleID)
	}
	confs := map[uuid.UUID]*Confirmation{}
	cs, err := q.ListLatestConfirmations(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load confirmations: %w", err)
	}
	for _, c := range cs {
		confs[c.ItemID] = &Confirmation{ID: c.ID, Round: c.Round, Status: c.Status, ExpiresAt: c.ExpiresAt.Time, Note: c.Note}
	}
	reqRows, err := q.ListItemRequesters(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load requesters: %w", err)
	}
	acked := map[uuid.UUID]map[string]bool{}
	acks, err := q.ListLatestConfirmationAcks(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load confirmation acks: %w", err)
	}
	for _, a := range acks {
		if acked[a.ItemID] == nil {
			acked[a.ItemID] = map[string]bool{}
		}
		acked[a.ItemID][a.Email] = true
	}
	perEmail := map[uuid.UUID]map[string]*LastEmail{}
	pes, err := q.ListLastEmailPerRequester(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load last emails per requester: %w", err)
	}
	for _, e := range pes {
		if e.ItemID == nil {
			continue
		}
		if perEmail[*e.ItemID] == nil {
			perEmail[*e.ItemID] = map[string]*LastEmail{}
		}
		perEmail[*e.ItemID][e.ToEmail] = &LastEmail{OutboxID: e.OutboxID, Kind: e.Kind, Status: e.Status, UpdatedAt: e.UpdatedAt.Time}
	}
	noLink := map[uuid.UUID]map[string]bool{}
	nl, err := q.ListRequestersNeedingLink(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load requesters without a link: %w", err)
	}
	for _, n := range nl {
		if noLink[n.ItemID] == nil {
			noLink[n.ItemID] = map[string]bool{}
		}
		noLink[n.ItemID][n.Email] = true
	}
	requesters := map[uuid.UUID][]RequesterEntry{}
	for _, r := range reqRows {
		requesters[r.ItemID] = append(requesters[r.ItemID], RequesterEntry{
			Name: r.Name, Email: r.Email, Confirmed: acked[r.ItemID][r.Email], LastEmail: perEmail[r.ItemID][r.Email], NeedsLink: noLink[r.ItemID][r.Email]})
	}
	for id, c := range confs {
		for _, r := range requesters[id] {
			if r.Confirmed {
				c.Confirmed++
			}
		}
		c.Total = len(requesters[id])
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

	parents, err := liveParents(ctx, q, rows)
	if err != nil {
		return nil, err
	}

	attachments := map[uuid.UUID]int{}
	acs, err := q.ListAttachmentCounts(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load attachment counts: %w", err)
	}
	for _, a := range acs {
		attachments[a.ItemID] = int(a.N)
	}

	shared := map[uuid.UUID]bool{}
	sids, err := q.ListSharedItemIDs(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("items: load shared: %w", err)
	}
	for _, id := range sids {
		shared[id] = true
	}

	out := make([]DTO, len(rows))
	for i, r := range rows {
		d := DTO{
			ID: r.ID, ProjectID: r.ProjectID, Number: r.Number, Key: fmt.Sprintf("%s-%d", key, r.Number),
			Type: r.Type, Title: r.Title, HasDescription: r.HasDescription, DescriptionRev: r.DescriptionRev,
			StatusID: r.StatusID, Priority: r.Priority, SortKey: r.SortKey,
			AssigneeIDs: orEmpty(assignees[r.ID]), LabelIDs: orEmpty(labels[r.ID]), CreatedBy: r.CreatedBy,
			Version: r.Version, CreatedAt: r.CreatedAt.Time, UpdatedAt: r.UpdatedAt.Time,
			AttachmentCount: attachments[r.ID], IsPublic: shared[r.ID],
		}
		if r.DueDate.Valid {
			s := r.DueDate.Time.Format(time.DateOnly)
			d.DueDate = &s
		}
		if r.ArchivedAt.Valid {
			at := r.ArchivedAt.Time
			d.ArchivedAt = &at
		}
		d.IntakeState = r.IntakeState
		if r.IntakeSnoozedUntil.Valid {
			s := r.IntakeSnoozedUntil.Time.Format(time.DateOnly)
			d.IntakeSnoozedUntil = &s
		}
		if r.StartDate.Valid {
			s := r.StartDate.Time.Format(time.DateOnly)
			d.StartDate = &s
		}
		d.EstimatePoints = r.EstimatePoints
		d.ModuleIDs = modules[r.ID] // nil when none: omitted from the JSON
		d.CycleID = r.CycleID
		if r.ParentID != nil && parents[*r.ParentID] {
			d.ParentID = r.ParentID
		}
		d.Requesters = requesters[r.ID]
		if name, email := strOr(r.RequesterName), strOr(r.RequesterEmail); name != "" || email != "" {
			d.Requester = &Requester{Name: name, Email: email, Confirmation: confs[r.ID], LastEmail: emails[r.ID]}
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
