// Package relations serves the relations between tasks of one project (spec
// §5.2): blocks, duplicate_of and relates_to ("blocked by" is the inverse of
// blocks, stored reversed; relates_to is stored once, smaller id first).
// A relation connects two live items of the same project; either end may be
// archived, but no relation starts from an archived item. Intake requests
// take none, with one exception: Create with FromIntakeDuplicate, used only
// by the intake "mark duplicate" action.
package relations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/mutation"
)

// Kinds. KindBlockedBy exists only in requests: it is stored as KindBlocks
// reversed.
const (
	KindBlocks      = "blocks"
	KindBlockedBy   = "blocked_by"
	KindDuplicateOf = "duplicate_of"
	KindRelatesTo   = "relates_to"
)

// Activity kinds, logged on both items with data
// {"kind","role":"from"|"to","item":{"id","key"}} where item is the other end.
const (
	ActivityAdded   = "relation_added"
	ActivityRemoved = "relation_removed"
)

// DTO is a relation as sent in the snapshot and in relation.created.
type DTO struct {
	ID         uuid.UUID `json:"id"`
	ProjectID  uuid.UUID `json:"project_id"`
	Kind       string    `json:"kind"`
	FromItemID uuid.UUID `json:"from_item_id"`
	ToItemID   uuid.UUID `json:"to_item_id"`
	CreatedAt  time.Time `json:"created_at"`
}

// MsgInvalid is the message of every 422 invalid_relation.
const MsgInvalid = "Relasi hanya antar-task aktif di proyek yang sama."

// MaxPerItem is the most relations one task may take part in, either end
// (AppSec L4: every relation is in every snapshot). The caller's project
// lock serialises the count. 422 too_many_relations beyond it, for either
// task.
const MaxPerItem = 100

func errTooMany() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "too_many_relations", Message: "Maksimal 100 relasi per task."}
}

func errInvalid() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_relation", Message: MsgInvalid}
}

func errInvalidKind() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_kind", Message: "Jenis relasi tidak valid."}
}

func errExists() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "relation_exists", Message: "Relasi ini sudah ada."}
}

func errCycle() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "relation_cycle", Message: "Dua task tidak bisa saling memblokir."}
}

func errMutualDuplicate() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_relation", Message: "Dua task tidak bisa saling menjadi duplikat."}
}

// CreateInput is one new relation. Kind is a request kind (blocked_by
// allowed); Source is the item the relation is added on, Target the other.
type CreateInput struct {
	ProjectID        uuid.UUID
	Source, Target   uuid.UUID
	Kind             string
	Actor            items.Actor
	ClientMutationID string
	// FromIntakeDuplicate allows a declined intake request as the source of a
	// duplicate_of (the one exception, spec §5.2); nothing else.
	FromIntakeDuplicate bool
}

// Create validates and stores a relation, logs relation_added on both items
// and emits relation.created. The caller's tx authorised the actor with
// RequireWrite on ProjectID (the project lock, which also serialises every
// writer of archived_at, intake_state and deleted_at, so the plain reads
// below cannot go stale). Checks, in order: unknown kind 422 invalid_kind;
// source missing 404 item_not_found; archived source 409 item_archived;
// source in intake (unless FromIntakeDuplicate) or target missing, deleted,
// in another project, in intake or the source itself 422 invalid_relation
// (one answer for all, so another project's items are never revealed);
// the row or its relates_to twin exists 409 relation_exists; blocks with the
// reverse blocks present 409 relation_cycle.
func Create(ctx context.Context, tx pgx.Tx, in CreateInput) (DTO, error) {
	q := dbq.New(tx)
	from, to, kind := in.Source, in.Target, in.Kind
	switch kind {
	case KindBlocks, KindDuplicateOf, KindRelatesTo:
	case KindBlockedBy:
		from, to, kind = in.Target, in.Source, KindBlocks
	default:
		return DTO{}, errInvalidKind()
	}
	if in.FromIntakeDuplicate && kind != KindDuplicateOf {
		return DTO{}, fmt.Errorf("relations: intake source takes only duplicate_of, got %s", kind)
	}
	src, err := items.GetRow(ctx, q, in.Source)
	if errors.Is(err, items.ErrNotFound) || (err == nil && src.ProjectID != in.ProjectID) {
		return DTO{}, mutation.ErrItemNotFound()
	}
	if err != nil {
		return DTO{}, err
	}
	if e := items.GateArchived(src); e != nil {
		return DTO{}, e
	}
	if items.InIntake(src.IntakeState) && !in.FromIntakeDuplicate {
		return DTO{}, errInvalid()
	}
	if in.Target == in.Source {
		return DTO{}, errInvalid()
	}
	dst, err := items.GetRow(ctx, q, in.Target)
	if errors.Is(err, items.ErrNotFound) {
		return DTO{}, errInvalid()
	}
	if err != nil {
		return DTO{}, err
	}
	// An archived target is allowed (ruling F5).
	if dst.ProjectID != in.ProjectID || items.InIntake(dst.IntakeState) {
		return DTO{}, errInvalid()
	}

	if kind == KindRelatesTo {
		if from.String() > to.String() { // one row per unordered pair
			from, to = to, from
		}
		if found, err := q.RelatesPairExists(ctx, dbq.RelatesPairExistsParams{A: from, B: to}); err != nil {
			return DTO{}, err
		} else if found {
			return DTO{}, errExists()
		}
	} else {
		if found, err := q.RelationExists(ctx, dbq.RelationExistsParams{FromItemID: from, ToItemID: to, Kind: kind}); err != nil {
			return DTO{}, err
		} else if found {
			return DTO{}, errExists()
		}
		if kind == KindDuplicateOf {
			if found, err := q.RelationExists(ctx, dbq.RelationExistsParams{FromItemID: to, ToItemID: from, Kind: kind}); err != nil {
				return DTO{}, err
			} else if found {
				return DTO{}, errMutualDuplicate()
			}
		}
		if kind == KindBlocks {
			if found, err := q.RelationExists(ctx, dbq.RelationExistsParams{FromItemID: to, ToItemID: from, Kind: kind}); err != nil {
				return DTO{}, err
			} else if found {
				return DTO{}, errCycle()
			}
		}
	}

	for _, end := range []uuid.UUID{from, to} {
		if n, err := q.CountItemRelations(ctx, end); err != nil {
			return DTO{}, fmt.Errorf("relations: count: %w", err)
		} else if n >= MaxPerItem {
			return DTO{}, errTooMany()
		}
	}

	id, err := uuid.NewV7()
	if err != nil {
		return DTO{}, err
	}
	var creator uuid.UUID
	if in.Actor.UserID != nil {
		creator = *in.Actor.UserID
	}
	row, err := q.InsertRelation(ctx, dbq.InsertRelationParams{
		ID: id, ProjectID: in.ProjectID, FromItemID: from, ToItemID: to, Kind: kind, CreatedBy: creator,
	})
	if err != nil {
		return DTO{}, fmt.Errorf("relations: insert: %w", err)
	}
	dto := DTO{ID: row.ID, ProjectID: row.ProjectID, Kind: row.Kind, FromItemID: row.FromItemID, ToItemID: row.ToItemID, CreatedAt: row.CreatedAt.Time}
	if err := logBoth(ctx, tx, q, dto, in.Actor, ActivityAdded); err != nil {
		return DTO{}, err
	}
	payload, err := json.Marshal(dto)
	if err != nil {
		return DTO{}, err
	}
	if _, err := events.Emit(ctx, tx, events.Event{
		ProjectID: dto.ProjectID, Type: events.RelationCreated, EntityID: dto.ID, Version: 1,
		ClientMutationID: in.ClientMutationID, ActorUserID: in.Actor.UserID, Payload: payload,
	}); err != nil {
		return DTO{}, err
	}
	return dto, nil
}

type itemRef struct {
	ID  uuid.UUID `json:"id"`
	Key string    `json:"key"`
}

type activityData struct {
	Kind string  `json:"kind"`
	Role string  `json:"role"`
	Item itemRef `json:"item"`
}

// logBoth logs kind on the relation's two items, each naming the other end.
func logBoth(ctx context.Context, tx pgx.Tx, q *dbq.Queries, r DTO, actor items.Actor, kind string) error {
	from, err := q.GetItemRef(ctx, r.FromItemID)
	if err != nil {
		return fmt.Errorf("relations: item ref: %w", err)
	}
	to, err := q.GetItemRef(ctx, r.ToItemID)
	if err != nil {
		return fmt.Errorf("relations: item ref: %w", err)
	}
	label := actor.Label
	if err := items.LogActivity(ctx, tx, r.ProjectID, &r.FromItemID, actor.UserID, label, kind,
		activityData{Kind: r.Kind, Role: "from", Item: itemRef{ID: to.ID, Key: to.Key}}); err != nil {
		return err
	}
	return items.LogActivity(ctx, tx, r.ProjectID, &r.ToItemID, actor.UserID, label, kind,
		activityData{Kind: r.Kind, Role: "to", Item: itemRef{ID: from.ID, Key: from.Key}})
}

// Remove deletes a relation under the caller's project lock, logs
// relation_removed on both items and emits relation.deleted {"id",
// "from_item_id","to_item_id"}: the row is gone, and webhooks must know whose
// relation it was (clients read only the id). A missing
// relation is ErrNotFound. Allowed even when an end is archived: it is cleanup,
// and only NEW relations from an archived item are refused (ruling F5).
func Remove(ctx context.Context, tx pgx.Tx, id uuid.UUID, actor items.Actor, cmid string) error {
	q := dbq.New(tx)
	row, err := q.DeleteRelation(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return fmt.Errorf("relations: delete: %w", err)
	}
	dto := DTO{ID: row.ID, ProjectID: row.ProjectID, Kind: row.Kind, FromItemID: row.FromItemID, ToItemID: row.ToItemID}
	if err := logBoth(ctx, tx, q, dto, actor, ActivityRemoved); err != nil {
		return err
	}
	payload, err := json.Marshal(map[string]uuid.UUID{"id": id, "from_item_id": dto.FromItemID, "to_item_id": dto.ToItemID})
	if err != nil {
		return err
	}
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: dto.ProjectID, Type: events.RelationDeleted, EntityID: id, Version: 1,
		ClientMutationID: cmid, ActorUserID: actor.UserID, Payload: payload,
	})
	return err
}

// ErrNotFound is returned by Remove for an unknown relation.
var ErrNotFound = errors.New("relations: not found")

// DeleteForItem drops every relation touching the item, without events: the
// item is being deleted in the caller's tx (spec §5.2; clients drop the
// relations on item.deleted reason "deleted" and on intake.deleted).
func DeleteForItem(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) error {
	if err := q.DeleteRelationsForItem(ctx, itemID); err != nil {
		return fmt.Errorf("relations: delete for item: %w", err)
	}
	return nil
}

// LoadProjectAny returns the relations of a project whose two items are both
// not deleted (archived ones included): the snapshot's relations array. A
// duplicate_of from a declined intake request is included although the
// request is not in the snapshot (final review M8, kept on purpose): spec
// §5.2 ruling M4 shows it on the target task as "Punya duplikat: … (ditolak
// di Intake)", and the web reads relations only from the snapshot, resolving
// the off-board end through its by-id lookup.
func LoadProjectAny(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]any, error) {
	rows, err := q.ListProjectRelations(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("relations: list: %w", err)
	}
	out := make([]any, len(rows))
	for i, r := range rows {
		out[i] = DTO{ID: r.ID, ProjectID: r.ProjectID, Kind: r.Kind, FromItemID: r.FromItemID, ToItemID: r.ToItemID, CreatedAt: r.CreatedAt.Time}
	}
	return out, nil
}
