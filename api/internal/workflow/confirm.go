package workflow

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
)

// startRound cancels any pending confirmation, opens the next round (expires
// in 7 days) with note, emails the requester a fresh link and logs
// confirmation_sent. The item must have a requester email.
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
	if !item.Requester.HasEmail() {
		return errRequesterRequired()
	}
	if err := s.SendAwaitingEmail(ctx, tx, item, id); err != nil {
		return err
	}
	return items.LogActivity(ctx, tx, item.ProjectID, &item.ID, actorID, label, "confirmation_sent",
		map[string]any{"confirmation_id": id, "round": round, "to": item.Requester.Email})
}

// OnRequesterEmailChanged is wired to items.Hooks.OnRequesterEmailChanged. It
// runs in the item PATCH transaction (project and item rows already locked,
// old links already revoked) when an awaiting item gets a new requester
// email: the pending round is cancelled and a new one, keeping the previous
// note, is emailed to the new address. The PATCH bumps the version and emits.
func (s *Service) OnRequesterEmailChanged(ctx context.Context, tx pgx.Tx, item items.DTO) error {
	if !item.Requester.HasEmail() {
		return nil
	}
	db.OnCommit(ctx, s.dispatcher.Notify)
	var note *string
	if c := item.Requester.Confirmation; c != nil {
		note = c.Note
	}
	return s.startRound(ctx, tx, item.ID, note, nil, systemLabel)
}
