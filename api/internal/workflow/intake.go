package workflow

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/projects"
)

// KindIntakeAccepted is the activity of an accepted intake request.
const KindIntakeAccepted = "intake_accepted"

// ErrNotInIntake answers an intake action on an item that is not in the
// state the action needs (e.g. accepting a board item, or accepting twice).
func ErrNotInIntake() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "not_in_intake", Message: "Task ini tidak ada di Intake."}
}

// AcceptInput is one "Terima" of an intake request (spec §5.5).
type AcceptInput struct {
	ItemID, StatusID uuid.UUID
	AssignToMe       bool // add Actor as an assignee (and follower)
	// CycleID puts the accepted task in a cycle of its project (spec §5.5,
	// §5.7); nil leaves it in none (a request is never in a cycle).
	CycleID *uuid.UUID
	// Today is the WIB date (wib.Today) the ended-cycle rule reads: a cycle
	// that ended before it is refused (ruling F31). Required with CycleID: a
	// zero Today is an internal error, never "no cycle has ended".
	Today            time.Time
	Actor            items.Actor
	ClientMutationID string
}

// AcceptIntake puts a pending or snoozed intake request on the board, in the
// status StatusID, and returns its new version. The caller's tx authorised the
// actor with RequireWrite (the project lock); the item is locked here in
// Move's order (project, item), so concurrent accepts serialise and the
// second one sees the request already accepted (409 not_in_intake).
//
// Rules: the request must be pending or snoozed, else 409 not_in_intake; the
// target must be a status of the project with an open category (backlog,
// unstarted, started, review), else 422 invalid_status; CycleID, when set,
// must be a cycle of the project that has not ended on Today, else 422
// invalid_cycle.
//
// The status changes through the same transition as a member move (history
// source move, status_changed activity and notifications) with its event
// suppressed, or through reorder when the target is the current status. The
// version is bumped exactly once either way (spec §5.0.5: always, so the
// client's deletedItems tombstone never holds the item back), intake_state
// becomes accepted (the snooze date is cleared), the activity
// intake_accepted is logged, cycle_id is set with a scope row (source
// intake_accept) when CycleID is given, and exactly one event is emitted:
// EmitItemChange with the real intake before, which routes to item.created
// with the new version.
func (s *Service) AcceptIntake(ctx context.Context, tx pgx.Tx, in AcceptInput) (version int64, err error) {
	q := dbq.New(tx)
	cur, err := lockItem(ctx, q, in.ItemID)
	if err != nil {
		return 0, err
	}
	if !items.InIntakeQueue(cur.IntakeState) {
		return 0, ErrNotInIntake()
	}
	to, err := q.GetStatus(ctx, in.StatusID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (to.ProjectID != cur.ProjectID || !projects.IsOpenCategory(to.Category))) {
		return 0, items.ErrInvalidStatus()
	}
	if err != nil {
		return 0, fmt.Errorf("workflow: target status: %w", err)
	}
	if in.CycleID != nil {
		if in.Today.IsZero() {
			return 0, errors.New("workflow: accept into a cycle without Today")
		}
		if err := items.CheckCycle(ctx, q, cur.ProjectID, *in.CycleID, in.Today); err != nil {
			return 0, err
		}
	}
	from, err := q.GetStatus(ctx, cur.StatusID)
	if err != nil {
		return 0, fmt.Errorf("workflow: current status: %w", err)
	}
	db.OnCommit(ctx, s.dispatcher.Notify)
	before, err := items.Load(ctx, q, cur.ID)
	if err != nil {
		return 0, err
	}

	// An open target needs none of the member rules (no awaiting redirect,
	// no close reason, no round), so the plan is the target itself.
	mv := MoveInput{ItemID: cur.ID, ToStatusID: to.ID, Actor: in.Actor, ClientMutationID: in.ClientMutationID, suppressEmit: true}
	var moved items.DTO
	if to.ID == cur.StatusID {
		moved, err = s.reorder(ctx, tx, cur, mv)
	} else {
		moved, err = s.transition(ctx, tx, cur, from, plan{target: to}, mv)
	}
	if err != nil {
		return 0, err
	}
	if moved.Version == cur.Version { // reorder without a new sort key
		if err := q.BumpItemVersion(ctx, cur.ID); err != nil {
			return 0, fmt.Errorf("workflow: bump version: %w", err)
		}
	}
	if n, err := q.SetIntakeAccepted(ctx, dbq.SetIntakeAcceptedParams{ID: cur.ID, CycleID: in.CycleID}); err != nil {
		return 0, fmt.Errorf("workflow: accept intake: %w", err)
	} else if n != 1 { // cannot happen: the row is locked and was in the queue
		return 0, fmt.Errorf("workflow: intake request %s left the queue under its lock", cur.ID)
	}
	if in.CycleID != nil {
		if err := items.RecordScope(ctx, tx, items.ScopeChange{
			ProjectID: cur.ProjectID, ItemID: cur.ID, CycleID: in.CycleID, EstimatePoints: cur.EstimatePoints,
			ActorUserID: in.Actor.UserID, Source: items.ScopeIntakeAccept,
		}); err != nil {
			return 0, err
		}
	}

	label := in.Actor.Label
	if in.Actor.Kind == kindSystem {
		label = systemLabel
	}
	if in.AssignToMe && in.Actor.UserID != nil {
		if err := assignActor(ctx, tx, q, cur, *in.Actor.UserID, label); err != nil {
			return 0, err
		}
	}
	if err := items.LogActivity(ctx, tx, cur.ProjectID, &cur.ID, in.Actor.UserID, label, KindIntakeAccepted, nil); err != nil {
		return 0, err
	}

	after, err := items.Load(ctx, q, cur.ID)
	if err != nil {
		return 0, err
	}
	if after.Version != cur.Version+1 {
		return 0, fmt.Errorf("workflow: accept bumped item %s from %d to %d", cur.ID, cur.Version, after.Version)
	}
	if err := items.EmitItemChange(ctx, tx, &before, after, in.Actor.UserID, in.ClientMutationID); err != nil {
		return 0, err
	}
	return after.Version, nil
}

// assignActor adds the actor as an assignee and follower of the item
// (items.Assign, the row writes PATCH assignee_ids uses too), with the
// assignee_added activity, unless already assigned. It differs from the
// PATCH path on purpose in three ways: no assignee validation (the actor
// passed RequireWrite on this project, which is exactly the "may be
// assigned" rule), no OnAssigned notification (the actor assigned
// themself; notify skips the actor anyway), and no version bump of its own
// (accept bumps once for everything and emits one intake event).
func assignActor(ctx context.Context, tx pgx.Tx, q *dbq.Queries, cur items.Row, userID uuid.UUID, label string) error {
	have, err := q.ListItemAssignees(ctx, []uuid.UUID{cur.ID})
	if err != nil {
		return fmt.Errorf("workflow: assignees: %w", err)
	}
	if slices.ContainsFunc(have, func(a dbq.WorkItemAssignee) bool { return a.UserID == userID }) {
		return nil
	}
	if err := items.Assign(ctx, tx, cur.ID, userID); err != nil {
		return err
	}
	return items.LogActivity(ctx, tx, cur.ProjectID, &cur.ID, &userID, label, items.KindAssigneeAdded, map[string]any{"user_id": userID})
}

// Activity kinds of the intake actions besides accept.
const (
	KindIntakeDeclined = "intake_declined"
	KindIntakeSnoozed  = "intake_snoozed"
	KindIntakeReopened = "intake_reopened"
)

// DeclineInput is one "Tolak" of an intake request (spec §5.5).
type DeclineInput struct {
	ItemID uuid.UUID
	// NotifyRequester nil means true: the cancel email of rule 5 is sent when
	// the item has a requester email.
	NotifyRequester *bool
	// Reason is only recorded in the intake_declined activity; the handler
	// stores it as an internal comment.
	Reason           string
	Actor            items.Actor
	ClientMutationID string
}

// actorLabel is the label an activity of actor carries.
func actorLabel(a items.Actor) string {
	if a.Kind == kindSystem {
		return systemLabel
	}
	return a.Label
}

// DeclineIntake declines a pending or snoozed request and returns its new
// version: the status moves to the project's first cancelled status through
// transition (history source move, status_changed activity, notifications,
// and rule 5's cancel email when the item has a requester email and
// NotifyRequester is not false), intake_state becomes declined, the activity
// intake_declined {"reason"} is logged, and exactly one event is emitted:
// EmitItemChange with the real before, i.e. intake.updated. The version is
// bumped once (by the move). The caller's tx authorised the actor with
// RequireWrite; a request in any other state is 409 not_in_intake.
func (s *Service) DeclineIntake(ctx context.Context, tx pgx.Tx, in DeclineInput) (int64, error) {
	q := dbq.New(tx)
	cur, err := lockItem(ctx, q, in.ItemID)
	if err != nil {
		return 0, err
	}
	if !items.InIntakeQueue(cur.IntakeState) {
		return 0, ErrNotInIntake()
	}
	to, err := statusByCategory(ctx, q, cur.ProjectID, catCancelled)
	if err != nil {
		return 0, err
	}
	from, err := q.GetStatus(ctx, cur.StatusID)
	if err != nil {
		return 0, fmt.Errorf("workflow: current status: %w", err)
	}
	db.OnCommit(ctx, s.dispatcher.Notify)
	before, err := items.Load(ctx, q, cur.ID)
	if err != nil {
		return 0, err
	}

	mv := MoveInput{ItemID: cur.ID, ToStatusID: to.ID, Actor: in.Actor, ClientMutationID: in.ClientMutationID,
		NotifyRequesterOnCancel: in.NotifyRequester, suppressEmit: true}
	if to.ID == cur.StatusID { // an intake request never sits in a cancelled status; defensive
		err = q.BumpItemVersion(ctx, cur.ID)
	} else {
		_, err = s.transition(ctx, tx, cur, from, plan{target: to}, mv)
	}
	if err != nil {
		return 0, err
	}
	if n, err := q.SetIntakeDeclined(ctx, cur.ID); err != nil {
		return 0, fmt.Errorf("workflow: decline intake: %w", err)
	} else if n != 1 { // cannot happen: the row is locked and was in the queue
		return 0, fmt.Errorf("workflow: intake request %s left the queue under its lock", cur.ID)
	}
	var data any
	if in.Reason != "" {
		data = map[string]any{"reason": in.Reason}
	}
	if err := items.LogActivity(ctx, tx, cur.ProjectID, &cur.ID, in.Actor.UserID, actorLabel(in.Actor), KindIntakeDeclined, data); err != nil {
		return 0, err
	}
	return s.finishIntake(ctx, tx, q, cur, before, in.Actor, in.ClientMutationID)
}

// ReopenIntake returns a declined or snoozed request to pending and returns
// its new version. From declined the status first moves to the project's
// first backlog status (else the first unstarted one) through transition;
// from snoozed the status stays and the version is bumped here;
// intake_snoozed_until is cleared. Logs intake_reopened and emits one
// intake.updated. Any other state is 409 not_in_intake.
func (s *Service) ReopenIntake(ctx context.Context, tx pgx.Tx, itemID uuid.UUID, actor items.Actor, cmid string) (int64, error) {
	q := dbq.New(tx)
	cur, err := lockItem(ctx, q, itemID)
	if err != nil {
		return 0, err
	}
	declined := cur.IntakeState != nil && *cur.IntakeState == items.IntakeDeclined
	snoozed := cur.IntakeState != nil && *cur.IntakeState == items.IntakeSnoozed
	if !declined && !snoozed {
		return 0, ErrNotInIntake()
	}
	db.OnCommit(ctx, s.dispatcher.Notify)
	before, err := items.Load(ctx, q, cur.ID)
	if err != nil {
		return 0, err
	}
	if declined {
		to, err := statusByCategory(ctx, q, cur.ProjectID, "backlog")
		if errors.Is(err, pgx.ErrNoRows) {
			to, err = statusByCategory(ctx, q, cur.ProjectID, "unstarted")
		}
		if err != nil {
			return 0, err
		}
		from, err := q.GetStatus(ctx, cur.StatusID)
		if err != nil {
			return 0, fmt.Errorf("workflow: current status: %w", err)
		}
		if to.ID == cur.StatusID {
			err = q.BumpItemVersion(ctx, cur.ID)
		} else {
			_, err = s.transition(ctx, tx, cur, from, plan{target: to},
				MoveInput{ItemID: cur.ID, ToStatusID: to.ID, Actor: actor, ClientMutationID: cmid, suppressEmit: true})
		}
		if err != nil {
			return 0, err
		}
	} else if err := q.BumpItemVersion(ctx, cur.ID); err != nil {
		return 0, fmt.Errorf("workflow: bump version: %w", err)
	}
	if n, err := q.SetIntakePending(ctx, cur.ID); err != nil {
		return 0, fmt.Errorf("workflow: reopen intake: %w", err)
	} else if n != 1 {
		return 0, fmt.Errorf("workflow: intake request %s changed under its lock", cur.ID)
	}
	if err := items.LogActivity(ctx, tx, cur.ProjectID, &cur.ID, actor.UserID, actorLabel(actor), KindIntakeReopened, nil); err != nil {
		return 0, err
	}
	return s.finishIntake(ctx, tx, q, cur, before, actor, cmid)
}

// SnoozeIntake snoozes a pending or snoozed request until the WIB date until
// (validated by the caller) and returns its new version. The status stays;
// the version is bumped once. Logs intake_snoozed {"until"} and emits one
// intake.updated. Any other state is 409 not_in_intake.
func (s *Service) SnoozeIntake(ctx context.Context, tx pgx.Tx, itemID uuid.UUID, until time.Time, actor items.Actor, cmid string) (int64, error) {
	q := dbq.New(tx)
	cur, err := lockItem(ctx, q, itemID)
	if err != nil {
		return 0, err
	}
	if !items.InIntakeQueue(cur.IntakeState) {
		return 0, ErrNotInIntake()
	}
	db.OnCommit(ctx, s.dispatcher.Notify)
	before, err := items.Load(ctx, q, cur.ID)
	if err != nil {
		return 0, err
	}
	// The date column's value is the calendar date written in until.
	y, m, d := until.Date()
	day := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
	if n, err := q.SetIntakeSnoozed(ctx, dbq.SetIntakeSnoozedParams{ID: cur.ID, Until: pgtype.Date{Time: day, Valid: true}}); err != nil {
		return 0, fmt.Errorf("workflow: snooze intake: %w", err)
	} else if n != 1 {
		return 0, fmt.Errorf("workflow: intake request %s left the queue under its lock", cur.ID)
	}
	if err := items.LogActivity(ctx, tx, cur.ProjectID, &cur.ID, actor.UserID, actorLabel(actor), KindIntakeSnoozed,
		map[string]any{"until": day.Format(time.DateOnly)}); err != nil {
		return 0, err
	}
	return s.finishIntake(ctx, tx, q, cur, before, actor, cmid)
}

// UnsnoozeDue reopens a snoozed request whose WIB date is on or before today
// (the date's own calendar day, from wib.Today), as the system actor. It
// rechecks under the item lock and reports false, changing nothing, when the
// request is no longer snoozed, was snoozed again to a later date, or its
// project is archived (ruling F32).
func (s *Service) UnsnoozeDue(ctx context.Context, tx pgx.Tx, itemID uuid.UUID, today time.Time) (bool, error) {
	cur, err := lockItem(ctx, dbq.New(tx), itemID)
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if cur.IntakeState == nil || *cur.IntakeState != items.IntakeSnoozed || !cur.IntakeSnoozedUntil.Valid {
		return false, nil
	}
	// An archived project is frozen (ruling F32): re-checked under the
	// project lock lockItem took, as the project may have been archived
	// since the due list was read.
	archived, err := dbq.New(tx).ProjectIsArchived(ctx, cur.ProjectID)
	if err != nil {
		return false, fmt.Errorf("workflow: project archived: %w", err)
	}
	if archived {
		return false, nil
	}
	y, m, d := cur.IntakeSnoozedUntil.Time.Date()
	ty, tm, td := today.Date()
	if time.Date(y, m, d, 0, 0, 0, 0, time.UTC).After(time.Date(ty, tm, td, 0, 0, 0, 0, time.UTC)) {
		return false, nil
	}
	_, err = s.ReopenIntake(ctx, tx, itemID, items.Actor{Kind: kindSystem, Label: systemLabel}, "")
	return err == nil, err
}

// finishIntake checks the single-bump invariant of an intake action and emits
// its one event with the real before.
func (s *Service) finishIntake(ctx context.Context, tx pgx.Tx, q *dbq.Queries, cur items.Row, before items.DTO, actor items.Actor, cmid string) (int64, error) {
	after, err := items.Load(ctx, q, cur.ID)
	if err != nil {
		return 0, err
	}
	if after.Version != cur.Version+1 {
		return 0, fmt.Errorf("workflow: intake action bumped item %s from %d to %d", cur.ID, cur.Version, after.Version)
	}
	if err := items.EmitItemChange(ctx, tx, &before, after, actor.UserID, cmid); err != nil {
		return 0, err
	}
	return after.Version, nil
}
