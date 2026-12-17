package workflow

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
)

// The requester-mail throttle (AppSec L2 and its re-review). A member can
// trigger two requester emails at will, with text of their choosing, from
// the office's mail domain: "cancelled" (decline/cancel, then reopen, in a
// loop) and "developer_reply" (a comment marked "kirim ke pemohon"). Both
// are capped; when a cap is reached the action itself still succeeds, the
// email is skipped and the skip logged (item key and hashes, no address).
// A third email is throttled apart: the awaiting_confirmation email that
// joins a requester ADDED to a round already pending (OnRequestersChanged;
// emails.go SendAwaitingTo with late). It has its own caps below, the
// "late join" caps. The awaiting_confirmation email of a normal round
// (everybody, when the task enters Menunggu Konfirmasi) is never skipped: the
// round cannot start without it and a silent gap would leave a requester who
// can never answer. It still counts toward the per-recipient figure, so a
// recipient mailed by many rounds cannot also be joined to more. All values
// live here.
const (
	// MaxRequesterMailPerRecipient emails of one kind reach one inbox in
	// any RequesterMailWindow (any item, any project; the inbox is
	// MailKey: case and a "+tag" folded).
	MaxRequesterMailPerRecipient = 5
	// MaxRequesterMailPerActor throttled emails (both kinds together) one
	// member may trigger in any RequesterMailWindow, whatever the
	// recipients.
	MaxRequesterMailPerActor = 100
	RequesterMailWindow      = 24 * time.Hour

	// Late join (a requester added to a pending round): at most
	// MaxLateAwaitingPerRecipient awaiting_confirmation emails (normal rounds
	// and late joins together) reach one inbox in any RequesterMailWindow, and
	// one member may trigger at most MaxLateAwaitingPerActor late joins in it.
	// One PATCH can add 10 requesters, so 30 allows three full lists a day;
	// add, remove, add again makes a new row each time and is counted.
	MaxLateAwaitingPerRecipient = 5
	MaxLateAwaitingPerActor     = 30

	// The int4 classes of the two advisory locks (registered in
	// api/internal/jobs/prune.go). The actor's is taken first, then the
	// inbox's, both after the project and item locks; nothing else takes
	// them.
	lockRequesterMail      int32 = 0x706d_0013
	lockRequesterMailActor int32 = 0x706d_0014
)

// KindRequesterEmailSkipped is the activity of a "cancelled" or late-join
// "awaiting_confirmation" email the
// throttle skipped (data {"email_kind","reason":"daily_limit"}); a skipped
// reply shows on its comment instead (requester_email_status "skipped").
const KindRequesterEmailSkipped = "requester_email_skipped"

// The throttled kinds.
const (
	kindAwaiting       = "awaiting_confirmation"
	kindCancelled      = "cancelled"
	kindDeveloperReply = "developer_reply"
)

// plusTag matches a "+tag" at the end of the local part, with its "@".
var plusTag = regexp.MustCompile(`\+[^@]*@`)

// MailKey is the inbox an address reaches, for the throttle: lower case
// with a "+tag" in the local part folded (User+promo@Kantor.id →
// user@kantor.id). The SQL of CountRecentRequesterMailTo (and its index)
// computes the same: lower(regexp_replace(to_email, '\+[^@]*@', '@')).
func MailKey(email string) string {
	return strings.ToLower(plusTag.ReplaceAllString(strings.TrimSpace(email), "@"))
}

// shortHash identifies a value in logs without revealing it: the first 12
// hex characters of its SHA-256.
func shortHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])[:12]
}

// recipientHash is the log identity of an address (of its inbox).
func recipientHash(email string) string { return shortHash(MailKey(email)) }

// allowRequesterMail reports whether an email of kind to one requester of item,
// triggered by actor (nil: the system, no per-actor cap), may be queued. It
// takes the advisory locks, so the counts and the caller's insert are one
// step for concurrent transactions. A refusal is logged here.
func allowRequesterMail(ctx context.Context, q *dbq.Queries, kind, itemKey, email string, actor *uuid.UUID) (bool, error) {
	since := pgtype.Timestamptz{Time: time.Now().Add(-RequesterMailWindow), Valid: true}
	key := MailKey(email)
	if actor != nil {
		if err := q.LockRequesterMailActor(ctx, dbq.LockRequesterMailActorParams{Class: lockRequesterMailActor, ActorUserID: *actor}); err != nil {
			return false, fmt.Errorf("workflow: lock requester mail actor: %w", err)
		}
		n, err := q.CountRecentRequesterMailBy(ctx, dbq.CountRecentRequesterMailByParams{ActorUserID: *actor, Since: since})
		if err != nil {
			return false, fmt.Errorf("workflow: count actor's requester mail: %w", err)
		}
		if n >= MaxRequesterMailPerActor {
			slog.Warn("workflow: requester email skipped (per-actor limit)", "kind", kind, "item", itemKey,
				"actor", *actor, "limit", MaxRequesterMailPerActor)
			return false, nil
		}
	}
	if err := q.LockRequesterMail(ctx, dbq.LockRequesterMailParams{Class: lockRequesterMail, MailKey: key}); err != nil {
		return false, fmt.Errorf("workflow: lock requester mail: %w", err)
	}
	n, err := q.CountRecentRequesterMailTo(ctx, dbq.CountRecentRequesterMailToParams{Kind: kind, MailKey: key, Since: since})
	if err != nil {
		return false, fmt.Errorf("workflow: count requester mail: %w", err)
	}
	if n >= MaxRequesterMailPerRecipient {
		slog.Warn("workflow: requester email skipped (per-recipient limit)", "kind", kind, "item", itemKey,
			"recipient_hash", shortHash(key), "limit", MaxRequesterMailPerRecipient)
		return false, nil
	}
	return true, nil
}

// allowLateAwaiting reports whether the awaiting_confirmation email that joins
// one requester to a pending round of item, triggered by actor (nil: no
// per-actor cap), may be queued. Same locks and order as allowRequesterMail.
// A refusal is logged here.
func allowLateAwaiting(ctx context.Context, q *dbq.Queries, itemKey, email string, actor *uuid.UUID) (bool, error) {
	since := pgtype.Timestamptz{Time: time.Now().Add(-RequesterMailWindow), Valid: true}
	key := MailKey(email)
	if actor != nil {
		if err := q.LockRequesterMailActor(ctx, dbq.LockRequesterMailActorParams{Class: lockRequesterMailActor, ActorUserID: *actor}); err != nil {
			return false, fmt.Errorf("workflow: lock requester mail actor: %w", err)
		}
		n, err := q.CountRecentAwaitingBy(ctx, dbq.CountRecentAwaitingByParams{ActorUserID: *actor, Since: since})
		if err != nil {
			return false, fmt.Errorf("workflow: count actor's late joins: %w", err)
		}
		if n >= MaxLateAwaitingPerActor {
			slog.Warn("workflow: requester email skipped (per-actor limit)", "kind", kindAwaiting, "item", itemKey,
				"actor", *actor, "limit", MaxLateAwaitingPerActor)
			return false, nil
		}
	}
	if err := q.LockRequesterMail(ctx, dbq.LockRequesterMailParams{Class: lockRequesterMail, MailKey: key}); err != nil {
		return false, fmt.Errorf("workflow: lock requester mail: %w", err)
	}
	n, err := q.CountRecentAwaitingTo(ctx, dbq.CountRecentAwaitingToParams{MailKey: key, Since: since})
	if err != nil {
		return false, fmt.Errorf("workflow: count awaiting mail: %w", err)
	}
	if n >= MaxLateAwaitingPerRecipient {
		slog.Warn("workflow: requester email skipped (per-recipient limit)", "kind", kindAwaiting, "item", itemKey,
			"recipient_hash", shortHash(key), "limit", MaxLateAwaitingPerRecipient)
		return false, nil
	}
	return true, nil
}
