package items

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
)

// Activity is one row of the item history, also the payload of activity.created.
type Activity struct {
	ID          uuid.UUID       `json:"id"`
	ItemID      *uuid.UUID      `json:"item_id"`
	ActorUserID *uuid.UUID      `json:"actor_user_id"`
	ActorLabel  *string         `json:"actor_label"`
	Kind        string          `json:"kind"`
	Data        json.RawMessage `json:"data"`
	CreatedAt   time.Time       `json:"created_at"`
}

// LogActivity inserts an activity row and emits activity.created with the row
// as payload (EntityID = activity id, Version 1), so open panels update live.
// Like every writer here it must run in a tx whose first statement was
// projects.RequireWrite; it does not wake the dispatcher (the handler registers
// that once per tx).
func LogActivity(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, itemID *uuid.UUID, actorUserID *uuid.UUID, actorLabel, kind string, data any) error {
	return logActivity(ctx, tx, projectID, itemID, actorUserID, actorLabel, kind, data, true)
}

func logActivity(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, itemID, actorUserID *uuid.UUID, actorLabel, kind string, data any, emit bool) error {
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	var raw json.RawMessage
	if data != nil {
		if raw, err = json.Marshal(data); err != nil {
			return fmt.Errorf("items: marshal activity data: %w", err)
		}
	}
	var label *string
	if actorLabel != "" {
		label = &actorLabel
	}
	created, err := dbq.New(tx).InsertActivity(ctx, dbq.InsertActivityParams{
		ID: id, ProjectID: projectID, ItemID: itemID, ActorUserID: actorUserID, ActorLabel: label, Kind: kind, Data: raw,
	})
	if err != nil {
		return fmt.Errorf("items: insert activity: %w", err)
	}
	if !emit {
		return nil
	}
	payload, err := json.Marshal(Activity{ID: id, ItemID: itemID, ActorUserID: actorUserID, ActorLabel: label, Kind: kind, Data: raw, CreatedAt: created.Time})
	if err != nil {
		return err
	}
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: projectID, Type: events.ActivityCreated, EntityID: id, Version: 1, ActorUserID: actorUserID, Payload: payload,
	})
	return err
}

// Follow makes userID a follower of the item. Followers are the creator,
// assignees, commenters and anyone mentioned.
func Follow(ctx context.Context, tx pgx.Tx, itemID, userID uuid.UUID) error {
	return dbq.New(tx).InsertItemFollower(ctx, dbq.InsertItemFollowerParams{ItemID: itemID, UserID: userID})
}

// KindAssigneeAdded is the activity of a new assignee, data {"user_id"};
// KindAssigneeRemoved its removal.
const (
	KindAssigneeAdded   = "assignee_added"
	KindAssigneeRemoved = "assignee_removed"
)

// Assign adds userID as an assignee of the item and makes them a follower:
// the row writes every assignment of an existing item shares (PATCH
// assignee_ids, intake accept "assign to me"). It changes no version and
// logs nothing: the caller logs KindAssigneeAdded in its own activity order
// and bumps the version once for the whole change. userID must not be an
// assignee yet (the primary key would refuse it).
func Assign(ctx context.Context, tx pgx.Tx, itemID, userID uuid.UUID) error {
	if err := dbq.New(tx).InsertItemAssignee(ctx, dbq.InsertItemAssigneeParams{ItemID: itemID, UserID: userID}); err != nil {
		return fmt.Errorf("items: assign: %w", err)
	}
	return Follow(ctx, tx, itemID, userID)
}

// ListActivity returns the last 200 activity rows of the item, oldest first.
func ListActivity(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) ([]Activity, error) {
	rows, err := q.ListItemActivity(ctx, &itemID)
	if err != nil {
		return nil, fmt.Errorf("items: list activity: %w", err)
	}
	out := make([]Activity, len(rows))
	for i, r := range rows {
		out[i] = Activity{ID: r.ID, ItemID: r.ItemID, ActorUserID: r.ActorUserID, ActorLabel: r.ActorLabel, Kind: r.Kind, Data: json.RawMessage(r.Data), CreatedAt: r.CreatedAt.Time}
	}
	return out, nil
}
