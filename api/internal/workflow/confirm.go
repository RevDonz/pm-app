package workflow

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
)

// startRound cancels any pending confirmation, opens the next round (expires
// in 7 days) with note, emails every requester a fresh link of their own and
// logs confirmation_sent. The item must have a requester email.
func (s *Service) startRound(ctx context.Context, tx pgx.Tx, itemID uuid.UUID, note *string, actorID *uuid.UUID, label string) error {
	q := dbq.New(tx)
	if err := q.CancelPendingConfirmations(ctx, itemID); err != nil {
		return fmt.Errorf("workflow: cancel confirmation: %w", err)
	}
	round, err := q.NextConfirmationRound(ctx, itemID)
	if err != nil {
		return fmt.Errorf("workflow: next round: %w", err)
	}
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	if err := q.InsertConfirmation(ctx, dbq.InsertConfirmationParams{ID: id, ItemID: itemID, Round: round, Note: note}); err != nil {
		return fmt.Errorf("workflow: insert confirmation: %w", err)
	}
	item, err := items.Load(ctx, q, itemID)
	if err != nil {
		return err
	}
	rs := recipients(item)
	if len(rs) == 0 {
		return errRequesterRequired()
	}
	if err := s.SendAwaitingEmail(ctx, tx, item, id); err != nil {
		return err
	}
	return items.LogActivity(ctx, tx, item.ProjectID, &item.ID, actorID, label, "confirmation_sent",
		map[string]any{"confirmation_id": id, "round": round, "to": rs[0].Email, "count": len(rs)})
}

// OnRequestersChanged is wired to items.Hooks.OnRequestersChanged. It runs in
// the item PATCH transaction (project and item rows already locked, the list
// written, links of removed requesters revoked and their answers dropped)
// when an awaiting item's requesters changed:
//   - nobody from the old list is left: the pending round is cancelled and a
//     new one, keeping the previous note, is emailed to everybody (as an
//     email change did when there was one requester);
//   - newcomers join the pending round: each gets its awaiting email with
//     their own link, and the round now needs them;
//   - only removals: when everybody left has confirmed, the round resolves as
//     confirmed and the task moves to Done as "Sistem".
//
// The PATCH bumps the version and emits.
func (s *Service) OnRequestersChanged(ctx context.Context, tx pgx.Tx, item items.DTO, ch items.RequestersChange, actor items.Actor) error {
	if len(item.Requesters) == 0 {
		return nil
	}
	q := dbq.New(tx)
	conf, err := q.GetPendingConfirmation(ctx, item.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil // awaiting without a round (previous image): nothing to join
	}
	if err != nil {
		return fmt.Errorf("workflow: pending confirmation: %w", err)
	}
	db.OnCommit(ctx, s.dispatcher.Notify)
	if ch.Survivors == 0 {
		return s.startRound(ctx, tx, item.ID, conf.Note, nil, systemLabel)
	}
	// Newcomers in inbox order: the late-join throttle holds an advisory lock
	// per inbox until commit (see inboxOrder). A skipped email does not stop
	// the edit; the requester stays on the list and the round waits for them.
	for _, r := range inboxOrder(item.Requesters) {
		if !slices.ContainsFunc(ch.Added, func(a items.RequesterInput) bool { return a.Email == r.Email }) {
			continue
		}
		if _, err := s.SendAwaitingTo(ctx, tx, item, conf.ID, r, &LateJoin{Actor: actor.UserID}); err != nil {
			return err
		}
	}
	if len(ch.Added) > 0 {
		return nil
	}
	waiting, err := q.ListWaitingRequesters(ctx, dbq.ListWaitingRequestersParams{ItemID: item.ID, ConfirmationID: conf.ID})
	if err != nil {
		return fmt.Errorf("workflow: waiting requesters: %w", err)
	}
	if len(waiting) > 0 {
		return nil
	}
	// Everybody left has confirmed: the round is done.
	_, err = s.Move(ctx, tx, MoveInput{
		ItemID: item.ID, ToCategory: catDone, Actor: items.Actor{Kind: kindSystem, Label: systemLabel},
		ExpectConfirmationID: &conf.ID, AllConfirmed: true,
	})
	return err
}
