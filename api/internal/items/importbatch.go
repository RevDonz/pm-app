package items

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db/dbq"
)

// KindImported is the activity of a task an importer created.
const KindImported = "imported"

// ImportBatch inserts the items of one import many at a time: the rules of
// Insert (both build their rows with prepareInsert), with one statement per
// table and call instead of about twenty per item. What Insert reads for
// every item is read once: the project's statuses and the actor's name; the
// numbers are reserved together. It lives within one transaction that holds
// the project lock, so none of that can change under it.
type ImportBatch struct {
	tx         pgx.Tx
	projectID  uuid.UUID
	createdBy  uuid.UUID
	actorLabel string
	statuses   cachedStatuses
	number     int32 // the last number given out
	last       int32 // the last number reserved
}

// NewImportBatch prepares the insert of at most n items into the project,
// created by createdBy, and reserves their n numbers (Insert gives them out
// in input order; numbers left over are a gap). The caller's tx must have
// started with projects.RequireWrite.
func NewImportBatch(ctx context.Context, tx pgx.Tx, projectID, createdBy uuid.UUID, n int) (*ImportBatch, error) {
	q := dbq.New(tx)
	b := &ImportBatch{tx: tx, projectID: projectID, createdBy: createdBy}
	rows, err := q.ListStatuses(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("items: import statuses: %w", err)
	}
	b.statuses = cachedStatuses{categories: map[uuid.UUID]string{}, first: map[string]uuid.UUID{}}
	for _, r := range rows { // in board order, the order of StatusByCategory
		b.statuses.categories[r.ID] = r.Category
		if _, ok := b.statuses.first[r.Category]; !ok {
			b.statuses.first[r.Category] = r.ID
		}
	}
	if b.actorLabel, err = q.GetUserName(ctx, createdBy); err != nil {
		return nil, fmt.Errorf("items: import actor: %w", err)
	}
	if n > 0 {
		last, err := q.ReserveItemNumbers(ctx, dbq.ReserveItemNumbersParams{N: int32(n), ID: projectID})
		if err != nil {
			return nil, fmt.Errorf("items: reserve numbers: %w", err)
		}
		b.last = int32(last)
		b.number = b.last - int32(n)
	}
	return b, nil
}

// cachedStatuses is a statusSource of the project's statuses read once.
type cachedStatuses struct {
	categories map[uuid.UUID]string
	first      map[string]uuid.UUID // category -> its first status
}

func (s cachedStatuses) category(_ context.Context, id uuid.UUID) (string, error) {
	c, ok := s.categories[id]
	if !ok {
		return "", pgx.ErrNoRows
	}
	return c, nil
}

func (s cachedStatuses) byCategory(_ context.Context, category string) (uuid.UUID, error) {
	id, ok := s.first[category]
	if !ok {
		return uuid.Nil, pgx.ErrNoRows
	}
	return id, nil
}

// Insert creates the items and returns their ids in input order. Each input
// follows Insert's contract for an import, with these differences, refused
// as programming errors: Imported and SkipEvent are required (the caller
// ends with one project.resync), so is SortKey, the project and creator are
// the batch's, and there is no requester. A parent must have been inserted
// by an earlier call (or exist). An error leaves the transaction unusable,
// as any failed statement does.
func (b *ImportBatch) Insert(ctx context.Context, ins []InsertInput) ([]uuid.UUID, error) {
	if len(ins) == 0 {
		return nil, nil
	}
	if int(b.last-b.number) < len(ins) {
		return nil, errors.New("items: import batch: more items than reserved numbers")
	}
	now := time.Now()
	ids := make([]uuid.UUID, len(ins))
	rows := dbq.InsertImportedItemsParams{ProjectID: b.projectID, CreatedBy: b.createdBy}
	history := dbq.InsertImportedStatusHistoryParams{ProjectID: b.projectID, ActorUserID: b.createdBy, Source: SourceImport}
	scope := dbq.InsertImportedScopeHistoryParams{ProjectID: b.projectID, ActorUserID: b.createdBy, Source: ScopeCreate}
	activities := dbq.InsertImportedActivitiesParams{ProjectID: b.projectID, ActorUserID: b.createdBy,
		ActorLabel: b.actorLabel, Kind: KindImported}
	var assignees, labels, modules, followers pairs
	for i, in := range ins {
		switch {
		case !in.Imported || !in.SkipEvent:
			return nil, errors.New("items: import batch: not an import without events")
		case in.ProjectID != b.projectID || in.CreatedBy != b.createdBy:
			return nil, errors.New("items: import batch: another project or creator")
		case in.SortKey == "":
			return nil, errors.New("items: import batch: no sort key")
		case in.RequesterName != "" || in.RequesterEmail != "" || len(in.Requesters) > 0:
			return nil, errors.New("items: import batch: an import has no requester")
		}
		p, err := prepareInsert(ctx, b.statuses, in, now)
		if err != nil {
			return nil, err
		}
		b.number++
		p.row.Number = b.number
		id := p.row.ID
		ids[i] = id
		addItemRow(&rows, p.row)
		for _, c := range p.history {
			if err := addID(&history.Ids); err != nil {
				return nil, err
			}
			history.ItemIds = append(history.ItemIds, id)
			history.FromStatusIds = append(history.FromStatusIds, orNil(c.From))
			history.ToStatusIds = append(history.ToStatusIds, c.To)
			history.Ats = append(history.Ats, tsOf(c.At))
		}
		if s := p.scope; s != nil {
			if err := addID(&scope.Ids); err != nil {
				return nil, err
			}
			scope.ItemIds = append(scope.ItemIds, id)
			scope.CycleIds = append(scope.CycleIds, orNil(s.CycleID))
			scope.EstimatePoints = append(scope.EstimatePoints, estimateOr(s.EstimatePoints))
			scope.Ats = append(scope.Ats, tsOf(s.At))
		}
		assignees.add(id, p.assignees)
		labels.add(id, p.labels)
		modules.add(id, p.modules)
		followers.add(id, p.followers)
		if err := addID(&activities.Ids); err != nil {
			return nil, err
		}
	}
	activities.ItemIds = ids

	q := dbq.New(b.tx)
	if err := q.InsertImportedItems(ctx, rows); err != nil {
		return nil, fmt.Errorf("items: insert imported: %w", err)
	}
	n, err := q.InsertImportedStatusHistory(ctx, history)
	if err != nil {
		return nil, fmt.Errorf("items: record imported statuses: %w", err)
	}
	if int(n) != len(history.Ids) {
		return nil, fmt.Errorf("items: record imported statuses: %d of %d rows, a status is missing", n, len(history.Ids))
	}
	if len(scope.Ids) > 0 {
		if err := q.InsertImportedScopeHistory(ctx, scope); err != nil {
			return nil, fmt.Errorf("items: record imported scope: %w", err)
		}
	}
	if len(assignees.items) > 0 {
		if err := q.InsertImportedAssignees(ctx, dbq.InsertImportedAssigneesParams{ItemIds: assignees.items, UserIds: assignees.others}); err != nil {
			return nil, fmt.Errorf("items: imported assignees: %w", err)
		}
	}
	if len(labels.items) > 0 {
		if err := q.InsertImportedLabels(ctx, dbq.InsertImportedLabelsParams{ItemIds: labels.items, LabelIds: labels.others}); err != nil {
			return nil, fmt.Errorf("items: imported labels: %w", err)
		}
	}
	if len(modules.items) > 0 {
		if err := q.InsertImportedModules(ctx, dbq.InsertImportedModulesParams{ItemIds: modules.items, ModuleIds: modules.others}); err != nil {
			return nil, fmt.Errorf("items: imported modules: %w", err)
		}
	}
	if err := q.InsertImportedFollowers(ctx, dbq.InsertImportedFollowersParams{ItemIds: followers.items, UserIds: followers.others}); err != nil {
		return nil, fmt.Errorf("items: imported followers: %w", err)
	}
	if err := q.InsertImportedActivities(ctx, activities); err != nil {
		return nil, fmt.Errorf("items: imported activities: %w", err)
	}
	return ids, nil
}

// addItemRow appends r to the column arrays of InsertImportedItems. The
// requester and the create mutation id are not among them: an import has
// none (Insert refuses the first, prepareInsert drops the second).
func addItemRow(a *dbq.InsertImportedItemsParams, r dbq.InsertItemParams) {
	a.Ids = append(a.Ids, r.ID)
	a.Numbers = append(a.Numbers, r.Number)
	a.Types = append(a.Types, r.Type)
	a.Titles = append(a.Titles, r.Title)
	a.Descriptions = append(a.Descriptions, r.Description)
	a.DescriptionTexts = append(a.DescriptionTexts, r.DescriptionText)
	a.StatusIds = append(a.StatusIds, r.StatusID)
	a.Priorities = append(a.Priorities, r.Priority)
	a.SortKeys = append(a.SortKeys, r.SortKey)
	a.DueDates = append(a.DueDates, r.DueDate)
	a.IntakeStates = append(a.IntakeStates, strOr(r.IntakeState))
	a.StartDates = append(a.StartDates, r.StartDate)
	a.EstimatePoints = append(a.EstimatePoints, estimateOr(r.EstimatePoints))
	a.ParentIds = append(a.ParentIds, orNil(r.ParentID))
	a.CycleIds = append(a.CycleIds, orNil(r.CycleID))
	a.ImportSources = append(a.ImportSources, strOr(r.ImportSource))
	a.ImportRefs = append(a.ImportRefs, strOr(r.ImportRef))
	a.CreatedAts = append(a.CreatedAts, r.CreatedAt)
}

// pairs are the (item, other) rows of a join table, as parallel arrays.
type pairs struct{ items, others []uuid.UUID }

func (p *pairs) add(item uuid.UUID, others []uuid.UUID) {
	for _, o := range others {
		p.items = append(p.items, item)
		p.others = append(p.others, o)
	}
}

func addID(ids *[]uuid.UUID) error {
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	*ids = append(*ids, id)
	return nil
}

// orNil is *id, or the nil uuid, which the batch statements read as NULL.
func orNil(id *uuid.UUID) uuid.UUID {
	if id == nil {
		return uuid.Nil
	}
	return *id
}

// estimateOr is *e, or -1, which the batch statements read as NULL (an
// estimate is 0–100).
func estimateOr(e *int16) int16 {
	if e == nil {
		return -1
	}
	return *e
}
