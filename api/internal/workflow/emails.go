package workflow

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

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

// mintLink stores a new requester link for one requester email of the item
// and returns {BaseURL}/r/{raw}. Only the hash is stored; the raw token lives
// only in the email.
func (s *Service) mintLink(ctx context.Context, q *dbq.Queries, itemID uuid.UUID, email string) (string, error) {
	raw, hash := token.New()
	id, err := uuid.NewV7()
	if err != nil {
		return "", err
	}
	if err := q.InsertRequesterLink(ctx, dbq.InsertRequesterLinkParams{
		ID: id, ItemID: itemID, Email: email, TokenHash: hash,
	}); err != nil {
		return "", fmt.Errorf("workflow: insert requester link: %w", err)
	}
	return s.baseURL + "/r/" + raw, nil
}

// recipients are the people the item's requester emails go to, first one
// first. An item whose list is empty but has a first-requester email (a row
// written by the previous image) falls back to that one.
func recipients(item items.DTO) []items.RequesterEntry {
	if len(item.Requesters) > 0 {
		return item.Requesters
	}
	if item.Requester.HasEmail() {
		return []items.RequesterEntry{{Name: item.Requester.Name, Email: item.Requester.Email}}
	}
	return nil
}

// SendAwaitingEmail mints a new link for each requester and queues their
// awaiting_confirmation email for the confirmation round.
func (s *Service) SendAwaitingEmail(ctx context.Context, tx pgx.Tx, item items.DTO, confirmationID uuid.UUID) error {
	rs := recipients(item)
	if len(rs) == 0 {
		return errNoRequester
	}
	for _, r := range rs {
		if _, err := s.SendAwaitingTo(ctx, tx, item, confirmationID, r, nil); err != nil {
			return err
		}
	}
	return nil
}

// SendAwaitingTo is SendAwaitingEmail for one requester. With join nil it is
// a normal round's email: never throttled. With join set, the requester was
// added while the round is pending: the email goes through the late-join
// throttle (mailthrottle.go, join.Actor as the actor, who is also recorded on
// the outbox row so the per-actor count finds it). When a cap is reached
// nothing is minted or queued, the skip is logged as the activity
// requester_email_skipped (email_kind awaiting_confirmation, requester name)
// as "Sistem", and sent is false; the caller carries on. The panel then shows
// the requester without a link and the existing resend sends it later.
func (s *Service) SendAwaitingTo(ctx context.Context, tx pgx.Tx, item items.DTO, confirmationID uuid.UUID, r items.RequesterEntry, join *LateJoin) (sent bool, err error) {
	q := dbq.New(tx)
	conf, err := q.GetConfirmation(ctx, confirmationID)
	if err != nil {
		return false, fmt.Errorf("workflow: load confirmation: %w", err)
	}
	if conf.ItemID != item.ID {
		return false, fmt.Errorf("workflow: confirmation %s belongs to another item", confirmationID)
	}
	late := join != nil
	var actor *uuid.UUID
	if late {
		actor = join.Actor
		ok, err := allowLateAwaiting(ctx, q, item.Key, r.Email, actor)
		if err != nil {
			return false, err
		}
		if !ok {
			return false, items.LogActivity(ctx, tx, item.ProjectID, &item.ID, nil, systemLabel, KindRequesterEmailSkipped,
				map[string]any{"email_kind": kindAwaiting, "reason": "daily_limit", "requester": r.Name})
		}
	}
	link, err := s.mintLink(ctx, q, item.ID, r.Email)
	if err != nil {
		return false, err
	}
	note := ""
	if conf.Note != nil {
		note = *conf.Note
	}
	key := fmt.Sprintf("confirmation:%s:awaiting:%s", confirmationID, r.Email)
	if late {
		// Joining a running round: the link is in the key, so a requester removed
		// and added again in the same round (links revoked meanwhile) gets a mail
		// with the new link.
		key += ":" + shortHash(link)
	}
	if err := mail.Enqueue(ctx, tx, s.renderer, mail.Message{
		Kind:        kindAwaiting,
		To:          r.Email,
		DedupeKey:   key,
		ItemID:      &item.ID,
		ActorUserID: actor,
		Data: mail.AwaitingData{
			Key: item.Key, Title: item.Title, RequesterName: r.Name, Note: note, Link: link,
			ExpiresAt: conf.ExpiresAt.Time,
		},
	}); err != nil {
		return false, err
	}
	return true, nil
}

// LateJoin marks the awaiting_confirmation email of a requester added to a
// pending round; Actor is the member who added them (nil: no per-actor cap).
type LateJoin struct{ Actor *uuid.UUID }

// SendDeveloperReply mints a new link for each requester and queues the
// developer_reply email for a comment marked "kirim ke pemohon" (one shared
// conversation: everybody gets it, each with their own link). It works before
// any confirmation round. Each recipient goes through the requester-mail
// throttle (mailthrottle.go, the comment's author as the actor) on its own:
// when a cap is reached for one address nothing is minted or queued for it,
// the skip is logged and counted in skipped; the others still get the email.
// The caller keeps the comment and marks it requester_email_status "skipped"
// when skipped > 0.
func (s *Service) SendDeveloperReply(ctx context.Context, tx pgx.Tx, item items.DTO, commentID uuid.UUID) (queued, skipped int, err error) {
	rs := recipients(item)
	if len(rs) == 0 {
		return 0, 0, errNoRequester
	}
	q := dbq.New(tx)
	c, err := q.GetCommentReplyText(ctx, dbq.GetCommentReplyTextParams{ID: commentID, ItemID: item.ID})
	if err != nil {
		return 0, 0, fmt.Errorf("workflow: load comment: %w", err)
	}
	for _, r := range inboxOrder(rs) {
		ok, err := allowRequesterMail(ctx, q, kindDeveloperReply, item.Key, r.Email, c.AuthorUserID)
		if err != nil {
			return queued, skipped, err
		}
		if !ok {
			skipped++
			continue
		}
		link, err := s.mintLink(ctx, q, item.ID, r.Email)
		if err != nil {
			return queued, skipped, err
		}
		if err := mail.Enqueue(ctx, tx, s.renderer, mail.Message{
			Kind:        kindDeveloperReply,
			To:          r.Email,
			DedupeKey:   "comment:" + commentID.String() + ":" + r.Email,
			ItemID:      &item.ID,
			ActorUserID: c.AuthorUserID,
			Data: mail.DeveloperReplyData{
				Key: item.Key, Title: item.Title, RequesterName: r.Name, ReplyText: c.BodyText, Link: link,
			},
		}); err != nil {
			return queued, skipped, err
		}
		queued++
	}
	return queued, skipped, nil
}

// SendCancelled queues the cancelled email to every requester for a cancel by
// actor (nil: the system). It carries no link. item must be loaded after the
// move so its version makes the dedupe key unique. Each recipient goes
// through the requester-mail throttle (mailthrottle.go): when a cap is
// reached for one address nothing is queued for it (the move itself
// succeeds), the skip is logged and the item gets the activity
// requester_email_skipped {"email_kind":"cancelled","reason":"daily_limit",
// "requester": name} as "Sistem".
func (s *Service) SendCancelled(ctx context.Context, tx pgx.Tx, item items.DTO, actor *uuid.UUID) error {
	rs := recipients(item)
	if len(rs) == 0 {
		return errNoRequester
	}
	q := dbq.New(tx)
	for _, r := range inboxOrder(rs) {
		ok, err := allowRequesterMail(ctx, q, kindCancelled, item.Key, r.Email, actor)
		if err != nil {
			return err
		}
		if !ok {
			// Visible to the team: one Sistem line in the item's activity.
			if err := items.LogActivity(ctx, tx, item.ProjectID, &item.ID, nil, systemLabel, KindRequesterEmailSkipped,
				map[string]any{"email_kind": kindCancelled, "reason": "daily_limit", "requester": r.Name}); err != nil {
				return err
			}
			continue
		}
		if err := mail.Enqueue(ctx, tx, s.renderer, mail.Message{
			Kind:        kindCancelled,
			To:          r.Email,
			DedupeKey:   fmt.Sprintf("cancelled:%s:%d:%s", item.ID, item.Version, r.Email),
			ItemID:      &item.ID,
			ActorUserID: actor,
			Data:        mail.CancelledData{Key: item.Key, Title: item.Title, RequesterName: r.Name},
		}); err != nil {
			return err
		}
	}
	return nil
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
		if !isLastEmail(item, outboxID) {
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

// isLastEmail reports whether outboxID is the item's requester.last_email or
// the last_email of one of its requesters, i.e. whether the DTO shows it.
func isLastEmail(item items.DTO, outboxID uuid.UUID) bool {
	if item.Requester != nil && item.Requester.LastEmail != nil && item.Requester.LastEmail.OutboxID == outboxID {
		return true
	}
	for _, r := range item.Requesters {
		if r.LastEmail != nil && r.LastEmail.OutboxID == outboxID {
			return true
		}
	}
	return false
}

// inboxOrder is rs ordered by inbox (MailKey). The throttle holds an advisory
// lock per inbox until commit, so two transactions that each take several
// must take them in the same order, or they can deadlock.
func inboxOrder(rs []items.RequesterEntry) []items.RequesterEntry {
	out := slices.Clone(rs)
	slices.SortStableFunc(out, func(a, b items.RequesterEntry) int { return strings.Compare(MailKey(a.Email), MailKey(b.Email)) })
	return out
}
