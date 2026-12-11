package workflow

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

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
func (s *Service) SendDeveloperReply(ctx context.Context, tx pgx.Tx, item items.DTO, commentID uuid.UUID) error {
	if !item.Requester.HasEmail() {
		return errNoRequester
	}
	q := dbq.New(tx)
	text, err := q.GetCommentReplyText(ctx, dbq.GetCommentReplyTextParams{ID: commentID, ItemID: item.ID})
	if err != nil {
		return fmt.Errorf("workflow: load comment: %w", err)
	}
	link, err := s.mintLink(ctx, q, item)
	if err != nil {
		return err
	}
	return mail.Enqueue(ctx, tx, s.renderer, mail.Message{
		Kind:      "developer_reply",
		To:        item.Requester.Email,
		DedupeKey: "comment:" + commentID.String(),
		ItemID:    &item.ID,
		Data: mail.DeveloperReplyData{
			Key: item.Key, Title: item.Title, RequesterName: item.Requester.Name, ReplyText: text, Link: link,
		},
	})
}

// The per-recipient throttle of the requester "cancelled" email (AppSec L2):
// a member could otherwise loop decline → reopen (or cancel → reopen) and
// mail any address from the office's domain with a title of their choosing.
const (
	// MaxCancelledPerRecipient "cancelled" emails reach one address (any
	// item, any project, case ignored) in any CancelledThrottleWindow;
	// beyond it the action still succeeds and the email is skipped.
	MaxCancelledPerRecipient = 5
	CancelledThrottleWindow  = 24 * time.Hour
	// lockRequesterMail is the int4 class of the per-recipient advisory lock
	// (registered in api/internal/jobs/prune.go).
	lockRequesterMail int32 = 0x706d_0013
)

// SendCancelled queues the cancelled email. It carries no link. item must be
// loaded after the move so its version makes the dedupe key unique. When the
// address already got MaxCancelledPerRecipient of them in the last
// CancelledThrottleWindow, nothing is queued and the skip is logged (the item
// key and a hash of the address, no address). The check and the insert run
// under a per-recipient advisory lock, taken after the project and item
// locks and by nothing else, so concurrent cancels cannot both pass.
func (s *Service) SendCancelled(ctx context.Context, tx pgx.Tx, item items.DTO) error {
	if !item.Requester.HasEmail() {
		return errNoRequester
	}
	q := dbq.New(tx)
	to := item.Requester.Email
	if err := q.LockRequesterMail(ctx, dbq.LockRequesterMailParams{Class: lockRequesterMail, ToEmail: to}); err != nil {
		return fmt.Errorf("workflow: lock requester mail: %w", err)
	}
	n, err := q.CountRecentCancelledEmailsTo(ctx, dbq.CountRecentCancelledEmailsToParams{
		ToEmail: to, Since: pgtype.Timestamptz{Time: time.Now().Add(-CancelledThrottleWindow), Valid: true},
	})
	if err != nil {
		return fmt.Errorf("workflow: count cancelled emails: %w", err)
	}
	if n >= MaxCancelledPerRecipient {
		slog.Warn("workflow: requester cancelled email skipped (per-recipient limit)",
			"item", item.Key, "recipient_hash", recipientHash(to), "limit", MaxCancelledPerRecipient)
		return nil
	}
	return mail.Enqueue(ctx, tx, s.renderer, mail.Message{
		Kind:      "cancelled",
		To:        item.Requester.Email,
		DedupeKey: fmt.Sprintf("cancelled:%s:%d", item.ID, item.Version),
		ItemID:    &item.ID,
		Data:      mail.CancelledData{Key: item.Key, Title: item.Title, RequesterName: item.Requester.Name},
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

// recipientHash identifies an address in logs without revealing it: the
// first 12 hex characters of the SHA-256 of its lower-cased form.
func recipientHash(email string) string {
	sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(email))))
	return hex.EncodeToString(sum[:])[:12]
}
