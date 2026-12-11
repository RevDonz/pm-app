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
	"pmapp/internal/mail"
	"pmapp/internal/token"
)

// requesterKinds are the outbox kinds that reach the requester and show up as
// the DTO's requester.last_email.
var requesterKinds = []string{"awaiting_confirmation", "developer_reply", "cancelled"}

var errNoRequester = errors.New("workflow: item has no requester email")

// mintLink stores a new requester link for the item's current requester email
// and returns {BaseURL}/r/{raw}. Only the hash is stored; the raw token lives
// only in the email.
func (s *Service) mintLink(ctx context.Context, q *dbq.Queries, item items.DTO) (string, error) {
	raw, hash := token.New()
	id, err := uuid.NewV7()
	if err != nil {
		return "", err
	}
	if err := q.InsertRequesterLink(ctx, dbq.InsertRequesterLinkParams{
		ID: id, ItemID: item.ID, Email: item.Requester.Email, TokenHash: hash,
	}); err != nil {
		return "", fmt.Errorf("workflow: insert requester link: %w", err)
	}
	return s.baseURL + "/r/" + raw, nil
}

// SendAwaitingEmail mints a new link and queues the awaiting_confirmation
// email for the confirmation round.
func (s *Service) SendAwaitingEmail(ctx context.Context, tx pgx.Tx, item items.DTO, confirmationID uuid.UUID) error {
	if !item.Requester.HasEmail() {
		return errNoRequester
	}
	q := dbq.New(tx)
	conf, err := q.GetConfirmation(ctx, confirmationID)
	if err != nil {
		return fmt.Errorf("workflow: load confirmation: %w", err)
	}
	if conf.ItemID != item.ID {
		return fmt.Errorf("workflow: confirmation %s belongs to another item", confirmationID)
	}
	link, err := s.mintLink(ctx, q, item)
	if err != nil {
		return err
	}
	note := ""
	if conf.Note != nil {
		note = *conf.Note
	}
	return mail.Enqueue(ctx, tx, s.renderer, mail.Message{
		Kind:      "awaiting_confirmation",
		To:        item.Requester.Email,
		DedupeKey: fmt.Sprintf("confirmation:%s:awaiting:%s", confirmationID, item.Requester.Email),
		ItemID:    &item.ID,
		Data: mail.AwaitingData{
			Key: item.Key, Title: item.Title, RequesterName: item.Requester.Name, Note: note, Link: link,
			ExpiresAt: conf.ExpiresAt.Time,
		},
	})
}

// SendDeveloperReply mints a new link and queues the developer_reply email for
// a comment marked "kirim ke pemohon". It works before any confirmation round.
// It goes through the requester-mail throttle (mailthrottle.go, the comment's
// author as the actor): when a cap is reached nothing is minted or queued,
// the skip is logged and queued is false (the caller keeps the comment and
// marks it requester_email_status "skipped").
func (s *Service) SendDeveloperReply(ctx context.Context, tx pgx.Tx, item items.DTO, commentID uuid.UUID) (queued bool, err error) {
	if !item.Requester.HasEmail() {
		return false, errNoRequester
	}
	q := dbq.New(tx)
	c, err := q.GetCommentReplyText(ctx, dbq.GetCommentReplyTextParams{ID: commentID, ItemID: item.ID})
	if err != nil {
		return false, fmt.Errorf("workflow: load comment: %w", err)
	}
	if ok, err := allowRequesterMail(ctx, q, kindDeveloperReply, item, c.AuthorUserID); err != nil || !ok {
		return false, err
	}
	link, err := s.mintLink(ctx, q, item)
	if err != nil {
		return false, err
	}
	return true, mail.Enqueue(ctx, tx, s.renderer, mail.Message{
		Kind:        kindDeveloperReply,
		To:          item.Requester.Email,
		DedupeKey:   "comment:" + commentID.String(),
		ItemID:      &item.ID,
		ActorUserID: c.AuthorUserID,
		Data: mail.DeveloperReplyData{
			Key: item.Key, Title: item.Title, RequesterName: item.Requester.Name, ReplyText: c.BodyText, Link: link,
		},
	})
}

// SendCancelled queues the cancelled email for a cancel by actor (nil: the
// system). It carries no link. item must be loaded after the move so its
// version makes the dedupe key unique. It goes through the requester-mail
// throttle (mailthrottle.go): when a cap is reached nothing is queued (the
// move itself succeeds), the skip is logged and the item gets the activity
// requester_email_skipped {"email_kind":"cancelled","reason":"daily_limit"}
// as "Sistem".
func (s *Service) SendCancelled(ctx context.Context, tx pgx.Tx, item items.DTO, actor *uuid.UUID) error {
	if !item.Requester.HasEmail() {
		return errNoRequester
	}
	q := dbq.New(tx)
	ok, err := allowRequesterMail(ctx, q, kindCancelled, item, actor)
	if err != nil {
		return err
	}
	if !ok {
		// Visible to the team: one Sistem line in the item's activity.
		return items.LogActivity(ctx, tx, item.ProjectID, &item.ID, nil, systemLabel, KindRequesterEmailSkipped,
			map[string]any{"email_kind": kindCancelled, "reason": "daily_limit"})
	}
	return mail.Enqueue(ctx, tx, s.renderer, mail.Message{
		Kind:        kindCancelled,
		To:          item.Requester.Email,
		DedupeKey:   fmt.Sprintf("cancelled:%s:%d", item.ID, item.Version),
		ItemID:      &item.ID,
		ActorUserID: actor,
		Data:        mail.CancelledData{Key: item.Key, Title: item.Title, RequesterName: item.Requester.Name},
	})
}

// EmailStatusHook returns the mail worker's onStatus callback. It runs inside
// the worker's outcome transaction. For a requester-facing email of a live
// item it locks the project row then the item row, logs email_failed on
// failure, and — when the row is the item's requester.last_email — bumps the
// version and emits item.updated so clients see the new delivery status. If
// it errors the worker records the outcome without it, so nothing here may be
// required for correctness.
//
// Lock order here is the worker's: outbox row (locked by MarkEmailSent /
// MarkEmailAttemptFailed) → project → item. That is safe because nothing
// locks a queued or sending outbox row after taking a project lock: resend
// reads the row unlocked and only locks it while it is failed, which the
// worker never claims, and Move only inserts outbox rows with fresh dedupe keys.
func (s *Service) EmailStatusHook() mail.StatusFunc {
	return func(ctx context.Context, tx pgx.Tx, outboxID uuid.UUID, itemID *uuid.UUID, status string) error {
		if itemID == nil {
			return nil
		}
		q := dbq.New(tx)
		info, err := q.GetOutboxInfo(ctx, outboxID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("workflow: outbox row: %w", err)
		}
		if !slices.Contains(requesterKinds, info.Kind) {
			return nil
		}
		cur, err := lockItem(ctx, q, *itemID)
		if errors.Is(err, ErrNotFound) {
			return nil
		}
		if err != nil {
			return err
		}
		db.OnCommit(ctx, s.dispatcher.Notify)
		if status == "failed" {
			if err := items.LogActivity(ctx, tx, cur.ProjectID, &cur.ID, nil, systemLabel, "email_failed",
				map[string]any{"kind": info.Kind, "to": info.ToEmail}); err != nil {
				return err
			}
		}
		item, err := items.Load(ctx, q, cur.ID)
		if err != nil {
			return err
		}
		if item.Requester == nil || item.Requester.LastEmail == nil || item.Requester.LastEmail.OutboxID != outboxID {
			return nil // an older email: the DTO does not change
		}
		_, err = bumpLoadEmit(ctx, tx, cur.ID, nil, "")
		return err
	}
}

// bumpLoadEmit bumps the item version and emits the new DTO (item.updated for
// an item on the board).
func bumpLoadEmit(ctx context.Context, tx pgx.Tx, itemID uuid.UUID, actor *uuid.UUID, cmid string) (items.DTO, error) {
	q := dbq.New(tx)
	if err := q.BumpItemVersion(ctx, itemID); err != nil {
		return items.DTO{}, fmt.Errorf("workflow: bump version: %w", err)
	}
	item, err := items.Load(ctx, q, itemID)
	if err != nil {
		return items.DTO{}, err
	}
	if err := emitInPlace(ctx, tx, item, actor, cmid); err != nil {
		return items.DTO{}, err
	}
	return item, nil
}
