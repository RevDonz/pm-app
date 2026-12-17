// Package workflow owns status transitions. Move is the only function that
// changes work_items.status_id (spec §8.3): member drags, requester
// confirm/reject and the 7-day auto-close all go through it, so the
// requester-confirmation rules (§6.2, §6.3), the event, the activity and the
// requester emails are written in one transaction.
package workflow

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/mail"
	"pmapp/internal/notify"
	"pmapp/internal/projects"
	"pmapp/internal/rank"
)

var (
	// ErrStale is returned to requester and system callers when the expected
	// confirmation is not the item's pending one any more. They treat it as
	// "return the current state".
	ErrStale = errors.New("workflow: confirmation is no longer pending")
	// ErrNotFound is returned when the item does not exist or is deleted.
	ErrNotFound = items.ErrNotFound
)

// Status categories used by the rules.
const (
	catUnstarted = "unstarted"
	catStarted   = "started"
	catAwaiting  = "awaiting_confirmation"
	catDone      = "done"
	catCancelled = "cancelled"
)

// Actor kinds.
const (
	kindMember    = "member"
	kindRequester = "requester"
	kindSystem    = "system"
)

// systemLabel is the actor label of every change made by the system.
const systemLabel = "Sistem"

// Service runs transitions and sends requester emails.
type Service struct {
	renderer   *mail.Renderer
	baseURL    string
	dispatcher *events.Dispatcher // may be nil
	notifier   *notify.Service    // may be nil: status_changed notifications are skipped
}

// SetNotifier makes Move notify followers of real status changes. Call it
// before the service is shared; nil disables the notifications.
func (s *Service) SetNotifier(n *notify.Service) { s.notifier = n }

// New returns a Service. baseURL is the public BASE_URL used in requester
// links; d may be nil (events are stored but nobody is woken).
func New(renderer *mail.Renderer, baseURL string, d *events.Dispatcher) *Service {
	return &Service{renderer: renderer, baseURL: strings.TrimRight(baseURL, "/"), dispatcher: d}
}

// MoveInput is one requested transition.
//
// Member moves follow rules 1–5. Requester and system moves (rule 6) must
// carry ExpectConfirmationID: a requester confirm targets any done status, a
// requester reject any started or unstarted status (Move picks the column:
// the first started status when the item has assignees, else the first
// unstarted one), and a system expiry targets any done status.
//
// ToCategory is used only when ToStatusID is uuid.Nil: Move then targets the
// first status of that category (projects.StatusByCategory), resolved after
// it took the project lock, so a status deleted or reordered while the
// caller waited for the lock is never used (the expiry job passes "done").
type MoveInput struct {
	ItemID, ToStatusID             uuid.UUID
	ToCategory                     string
	SortKey                        string // empty: keep (same column) or append after the max (new column)
	Actor                          items.Actor
	CompletionNote                 *string
	CloseWithoutConfirmationReason *string
	NotifyRequesterOnCancel        *bool // nil means true
	ExpectConfirmationID           *uuid.UUID
	// RequesterEmail is who answers, for a requester move: the address the
	// link belongs to.
	RequesterEmail string
	// AllConfirmed (system moves only, with ExpectConfirmationID): the round
	// resolves as confirmed because every requester left has confirmed.
	AllConfirmed     bool
	ClientMutationID string
	// ViaToken marks a member move made through a personal API token: a
	// move whose plan queues a requester email is refused (G61).
	ViaToken bool

	// suppressEmit makes reorder and transition write everything but the
	// item event: AcceptIntake emits exactly one item.created itself, with
	// the real before (spec §5.0.5).
	suppressEmit bool
}

// Move applies one transition inside tx. Rule violations are 422
// *httpx.Error values.
//
// Lock order: Move reads the item's project_id with a plain SELECT, then locks
// the project row (FOR NO KEY UPDATE), then the item row (FOR UPDATE), then —
// for requester and system actions — the expected confirmation row (FOR
// UPDATE). Callers may already hold the project row, and the item row when
// it was taken in this order (project, then item, e.g. through LockItem): the
// re-locks are idempotent. Callers must not hold a confirmation row, or any
// lock taken outside that order, or two transactions can deadlock. The HTTP
// handler calls projects.RequireWrite first to authorise; the public
// requester API locks through LockItem to re-validate its link first. Requester and system callers authorise through their token or
// job and call Move directly, e.g. the expiry job selects due confirmations
// without locking them (or in a separate tx) and lets Move lock and recheck.
//
// A member move of an archived item is 409 item_archived (GateArchived), of
// an intake request 409 item_in_intake (GateIntake): only the intake
// functions of this package move a request's status.
//
// A move that lands on the item's current status is a reorder only: no
// confirmation logic, no status_changed activity and no email; the version is
// bumped and item.updated emitted only when the sort key changes.
func (s *Service) Move(ctx context.Context, tx pgx.Tx, in MoveInput) (items.DTO, error) {
	pl, err := planMove(ctx, tx, in)
	if err != nil {
		return items.DTO{}, err
	}
	// G61: a token never makes the app email a requester. Decided from the
	// plan under the item lock (after the caller's RequireWrite), before
	// anything is written.
	if in.ViaToken && queuesRequesterEmail(pl.p, pl.cur, in) {
		return items.DTO{}, errTokenRequesterEmail()
	}
	db.OnCommit(ctx, s.dispatcher.Notify)
	if pl.p.ackOnly {
		return s.acknowledge(ctx, tx, pl.cur, pl.p, in)
	}
	if pl.p.target.ID == pl.cur.StatusID {
		return s.reorder(ctx, tx, pl.cur, in)
	}
	return s.transition(ctx, tx, pl.cur, pl.p.from, pl.p, in)
}

// MovePlan is what Move would do for an input, computed by PlanMove.
type MovePlan struct {
	TargetStatusID       uuid.UUID // after the rules (Done on a requester task → awaiting)
	QueuesRequesterEmail bool      // the move would queue an email to the requester
}

// PlanMove applies Move's locks and rules to in and reports the outcome
// without writing anything (rule violations are the same errors as Move's).
func (s *Service) PlanMove(ctx context.Context, tx pgx.Tx, in MoveInput) (MovePlan, error) {
	pl, err := planMove(ctx, tx, in)
	if err != nil {
		return MovePlan{}, err
	}
	return MovePlan{TargetStatusID: pl.p.target.ID, QueuesRequesterEmail: queuesRequesterEmail(pl.p, pl.cur, in)}, nil
}

// errTokenRequesterEmail is 403 token_not_allowed for a token move whose
// plan queues a requester email.
func errTokenRequesterEmail() *httpx.Error {
	return auth.TokenNotAllowed("Perubahan status ini mengirim email ke pemohon. Lakukan lewat aplikasi.")
}

// planned is a move decided under the locks: the locked item and the plan.
type planned struct {
	cur items.Row
	p   plan
}

// planMove takes Move's locks and applies its gates and rules (see Move); it
// writes nothing.
func planMove(ctx context.Context, tx pgx.Tx, in MoveInput) (planned, error) {
	q := dbq.New(tx)
	cur, err := lockItem(ctx, q, in.ItemID)
	if err != nil {
		return planned{}, err
	}
	// Archived items are read-only for members, reorders included. Requester
	// and system moves are never gated (spec §5.0.5): an archived item has no
	// running round, except one the Fase 1.1 image left behind after a
	// rollback, and its confirm/reject/expiry must still land.
	if in.Actor.Kind == kindMember {
		if e := items.GateArchived(cur); e != nil {
			return planned{}, e
		}
		if e := items.GateIntake(cur); e != nil {
			return planned{}, e
		}
	}

	from, err := q.GetStatus(ctx, cur.StatusID)
	if err != nil {
		return planned{}, fmt.Errorf("workflow: current status: %w", err)
	}
	toID := in.ToStatusID
	if toID == uuid.Nil {
		st, err := projects.StatusByCategory(ctx, q, cur.ProjectID, in.ToCategory)
		if errors.Is(err, pgx.ErrNoRows) {
			return planned{}, items.ErrInvalidStatus()
		}
		if err != nil {
			return planned{}, fmt.Errorf("workflow: %s status: %w", in.ToCategory, err)
		}
		toID = st.ID
	}
	to, err := q.GetStatus(ctx, toID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && to.ProjectID != cur.ProjectID) {
		return planned{}, items.ErrInvalidStatus()
	}
	if err != nil {
		return planned{}, fmt.Errorf("workflow: target status: %w", err)
	}
	if in.SortKey != "" {
		if _, err := rank.Between(in.SortKey, ""); err != nil {
			return planned{}, errInvalidSortKey()
		}
	}

	var p plan
	switch in.Actor.Kind {
	case kindMember:
		p, err = memberPlan(ctx, q, cur, from, to, in)
	case kindRequester, kindSystem:
		p, err = actionPlan(ctx, q, cur, from, to, in)
	default:
		err = fmt.Errorf("workflow: unknown actor kind %q", in.Actor.Kind)
	}
	if err != nil {
		return planned{}, err
	}
	p.from = from
	return planned{cur: cur, p: p}, nil
}

// queuesRequesterEmail reports whether the transition planned by p queues an
// email to the requester: entering awaiting (a new confirmation round, rule
// 2) or cancelling a task with a requester email unless notify_requester is
// false (rule 5). A reorder queues nothing. PlanMove, Move's token refusal
// and transition all decide through it, so they cannot disagree.
func queuesRequesterEmail(p plan, cur items.Row, in MoveInput) bool {
	if p.target.ID == cur.StatusID {
		return false
	}
	if p.target.Category == catAwaiting && p.from.Category != catAwaiting {
		return true
	}
	hasEmail := cur.RequesterEmail != nil && *cur.RequesterEmail != ""
	notify := in.NotifyRequesterOnCancel == nil || *in.NotifyRequesterOnCancel
	return p.target.Category == catCancelled && p.from.Category != catCancelled && hasEmail && notify
}

// LockItem locks the item's project row and then the item row, in Move's lock
// order, and returns the locked item. It is for callers without a session
// (the public requester API) that must re-check their own preconditions under
// the item lock before calling Move; Move's re-lock is idempotent. A deleted
// item is ErrNotFound.
func LockItem(ctx context.Context, tx pgx.Tx, itemID uuid.UUID) (items.Row, error) {
	return lockItem(ctx, dbq.New(tx), itemID)
}

// lockItem resolves the item's project with a plain read, then locks the
// project row and the item row in that order. A deleted item is ErrNotFound.
func lockItem(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) (items.Row, error) {
	pid, err := q.GetItemProjectID(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return items.Row{}, ErrNotFound
	}
	if err != nil {
		return items.Row{}, fmt.Errorf("workflow: item project: %w", err)
	}
	if _, err := q.LockProject(ctx, pid); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return items.Row{}, ErrNotFound
		}
		return items.Row{}, fmt.Errorf("workflow: lock project: %w", err)
	}
	row, err := items.LockLean(ctx, q, itemID)
	if errors.Is(err, items.ErrNotFound) {
		return items.Row{}, ErrNotFound
	}
	if err != nil {
		return items.Row{}, fmt.Errorf("workflow: lock item: %w", err)
	}
	return row, nil
}

// reorder moves the item within its current column.
func (s *Service) reorder(ctx context.Context, tx pgx.Tx, cur items.Row, in MoveInput) (items.DTO, error) {
	q := dbq.New(tx)
	if in.SortKey == "" || in.SortKey == cur.SortKey {
		return items.Load(ctx, q, cur.ID)
	}
	if err := q.SetItemSortKey(ctx, dbq.SetItemSortKeyParams{ID: cur.ID, SortKey: in.SortKey}); err != nil {
		return items.DTO{}, fmt.Errorf("workflow: set sort key: %w", err)
	}
	item, err := items.Load(ctx, q, cur.ID)
	if err != nil {
		return items.DTO{}, err
	}
	if in.suppressEmit {
		return item, nil
	}
	if err := emitInPlace(ctx, tx, item, in.Actor.UserID, in.ClientMutationID); err != nil {
		return items.DTO{}, err
	}
	return item, nil
}

// acknowledge records one requester's confirmation while others still have to
// answer: the round stays pending and the item where it is. The version is
// bumped and the item emitted so the panel's progress is live.
func (s *Service) acknowledge(ctx context.Context, tx pgx.Tx, cur items.Row, p plan, in MoveInput) (items.DTO, error) {
	q := dbq.New(tx)
	if _, err := q.InsertConfirmationAck(ctx, dbq.InsertConfirmationAckParams{ConfirmationID: p.conf.ID, Email: p.ackEmail}); err != nil {
		return items.DTO{}, fmt.Errorf("workflow: record confirmation: %w", err)
	}
	data := map[string]any{"confirmation_id": p.conf.ID, "round": p.conf.Round, "confirmed": p.confirmed, "total": p.total}
	if err := items.LogActivity(ctx, tx, cur.ProjectID, &cur.ID, in.Actor.UserID, in.Actor.Label, "confirmation_acknowledged", data); err != nil {
		return items.DTO{}, err
	}
	return bumpLoadEmit(ctx, tx, cur.ID, in.Actor.UserID, in.ClientMutationID)
}

// transition changes the status according to p.
func (s *Service) transition(ctx context.Context, tx pgx.Tx, cur items.Row, from dbq.GetStatusRow, p plan, in MoveInput) (items.DTO, error) {
	p.from = from // intake builds plan{target} itself; queuesRequesterEmail reads p.from
	q := dbq.New(tx)
	sortKey := in.SortKey
	if sortKey == "" {
		max, err := q.MaxItemSortKey(ctx, cur.ProjectID)
		if err != nil {
			return items.DTO{}, err
		}
		if sortKey, err = rank.After(max); err != nil {
			return items.DTO{}, fmt.Errorf("workflow: next sort key: %w", err)
		}
	}
	entering := p.target.Category == catAwaiting && from.Category != catAwaiting
	leaving := from.Category == catAwaiting && p.target.Category != catAwaiting
	var note *string
	if entering {
		note = p.note
	}

	switch {
	case p.conf != nil:
		if p.ackEmail != "" {
			if _, err := q.InsertConfirmationAck(ctx, dbq.InsertConfirmationAckParams{ConfirmationID: p.conf.ID, Email: p.ackEmail}); err != nil {
				return items.DTO{}, fmt.Errorf("workflow: record confirmation: %w", err)
			}
		}
		n, err := q.ResolveConfirmation(ctx, dbq.ResolveConfirmationParams{ID: p.conf.ID, Status: p.resolve})
		if err != nil {
			return items.DTO{}, fmt.Errorf("workflow: resolve confirmation: %w", err)
		}
		if n == 0 { // cannot happen: the row is locked and was pending
			return items.DTO{}, ErrStale
		}
	case leaving:
		// Rules 3 and 4: a member takes the item out of awaiting; the
		// requester page disables its buttons and no email is sent.
		if err := q.CancelPendingConfirmations(ctx, cur.ID); err != nil {
			return items.DTO{}, fmt.Errorf("workflow: cancel confirmation: %w", err)
		}
	}
	if _, err := q.MoveItemStatus(ctx, dbq.MoveItemStatusParams{
		ID: cur.ID, StatusID: p.target.ID, SortKey: sortKey, SetNote: entering, CompletionNote: note,
	}); err != nil {
		return items.DTO{}, fmt.Errorf("workflow: move item: %w", err)
	}
	if err := items.RecordStatus(ctx, tx, items.StatusChange{
		ProjectID: cur.ProjectID, ItemID: cur.ID, From: &cur.StatusID, To: p.target.ID,
		ActorUserID: in.Actor.UserID, Source: historySource(in.Actor.Kind),
	}); err != nil {
		return items.DTO{}, err
	}

	label := in.Actor.Label
	if in.Actor.Kind == kindSystem {
		label = systemLabel
	}
	logAct := func(kind string, data any) error {
		return items.LogActivity(ctx, tx, cur.ProjectID, &cur.ID, in.Actor.UserID, label, kind, data)
	}
	if err := logAct("status_changed", map[string]any{"from": statusRef(from), "to": statusRef(p.target)}); err != nil {
		return items.DTO{}, err
	}
	if p.conf != nil {
		if err := logAct(p.resolveActivity, p.activityData); err != nil {
			return items.DTO{}, err
		}
	}
	if p.closeReason != "" {
		if err := logAct("closed_without_confirmation", map[string]any{"reason": p.closeReason}); err != nil {
			return items.DTO{}, err
		}
	}
	if entering {
		// Rule 2: a new round with a fresh link.
		if err := s.startRound(ctx, tx, cur.ID, note, in.Actor.UserID, label); err != nil {
			return items.DTO{}, err
		}
	}
	if queuesRequesterEmail(p, cur, in) && !entering {
		// Rule 5 (entering awaiting emailed through startRound above). The
		// dedupe key uses the new version, so load after the update.
		item, err := items.Load(ctx, q, cur.ID)
		if err != nil {
			return items.DTO{}, err
		}
		if err := s.SendCancelled(ctx, tx, item, in.Actor.UserID); err != nil {
			return items.DTO{}, err
		}
	}

	if s.notifier != nil {
		followers, err := q.ListItemFollowerIDs(ctx, cur.ID)
		if err != nil {
			return items.DTO{}, fmt.Errorf("workflow: followers: %w", err)
		}
		if err := s.notifier.Create(ctx, tx, notify.Input{
			UserIDs: followers, ItemID: cur.ID, Kind: notify.KindStatusChanged, Actor: in.Actor,
			Data: map[string]string{"from": from.Name, "to": p.target.Name},
		}); err != nil {
			return items.DTO{}, err
		}
	}

	item, err := items.Load(ctx, q, cur.ID)
	if err != nil {
		return items.DTO{}, err
	}
	if in.suppressEmit {
		return item, nil
	}
	if err := emitInPlace(ctx, tx, item, in.Actor.UserID, in.ClientMutationID); err != nil {
		return items.DTO{}, err
	}
	return item, nil
}

// emitInPlace emits the change of an item that stayed where it was. Move and
// the version bumps here change the status, sort key or requester state but
// never move an item between board, archive and intake, so before has the
// place of after (an archived item then emits nothing; operations that do
// change the place call items.EmitItemChange with the real before).
func emitInPlace(ctx context.Context, tx pgx.Tx, item items.DTO, actor *uuid.UUID, cmid string) error {
	return items.EmitItemChange(ctx, tx, &item, item, actor, cmid)
}

// historySource maps an actor kind (validated by Move) to the
// item_status_history source.
func historySource(kind string) string {
	switch kind {
	case kindRequester:
		return items.SourceRequester
	case kindSystem:
		return items.SourceAutoClose
	default:
		return items.SourceMove
	}
}

func statusRef(s dbq.GetStatusRow) map[string]any {
	return map[string]any{"id": s.ID, "name": s.Name, "category": s.Category}
}
