package webhooks

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db/dbq"
	"pmapp/internal/mail"
)

// noticeHost is the part of a webhook URL an email may show: its host and
// port. A path or query often is the credential (chat services).
func noticeHost(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return u.Host
}

// sendNotice queues the emails about a change of where a project's events go
// (action: mail.WebhookCreated, …): one to the caller and, when the webhook
// changed hands, one to its previous owner if still active. Like the notice
// of a new API token they ignore the email preferences: a webhook set up from
// a stolen session must not stay unnoticed. The previous owner learns the
// project's name, and a new address, only while they can see the project.
func sendNotice(ctx context.Context, q *dbq.Queries, tx pgx.Tx, r *mail.Renderer, c caller, projectID uuid.UUID, previous *uuid.UUID, action, rawURL string) error {
	project, err := q.GetProject(ctx, projectID)
	if err != nil {
		return err
	}
	event, err := uuid.NewV7() // one per change, so no two changes share a dedupe key
	if err != nil {
		return err
	}
	send := func(to string, recipient uuid.UUID, d mail.WebhookNoticeData) error {
		return mail.Enqueue(ctx, tx, r, mail.Message{Kind: "webhook_notice", To: to,
			DedupeKey: fmt.Sprintf("webhook_notice:%s:%s", event, recipient), Data: d})
	}
	d := mail.WebhookNoticeData{Action: action, Project: project.Name, Host: noticeHost(rawURL), Who: c.user.Name, At: time.Now()}
	if err := send(c.user.Email, c.user.ID, d); err != nil {
		return err
	}
	if previous == nil || *previous == c.user.ID {
		return nil
	}
	p, err := q.GetWebhookNoticeRecipient(ctx, dbq.GetWebhookNoticeRecipientParams{UserID: *previous, ProjectID: projectID})
	if errors.Is(err, pgx.ErrNoRows) { // deactivated
		return nil
	}
	if err != nil {
		return err
	}
	d.PreviousOwner = true
	if !p.CanView {
		d.Project = ""
		if action == mail.WebhookURLChanged { // the new address is project content too
			d.Host = ""
		}
	}
	return send(p.Email, *previous, d)
}

// PauseForReset pauses a user's active and failing webhooks with reason
// owner_reset: a password reset recovers an account, and a webhook made from
// a stolen session must not go on exporting data. Reactivating a deactivated
// account calls it too, so its webhooks do not start again by themselves. The
// cursor stays, so any project admin can resume without a loss.
//
// Call it in the reset's transaction after the users row was updated, beside
// auth.Sessions.RevokeAllForUser, and take no project lock afterwards (lock
// order: project, users, webhooks). Every webhook change share-locks its
// caller's users row and then re-checks the session, so one in flight either
// is seen here or fails. Reload the Notifier after the commit.
func PauseForReset(ctx context.Context, tx pgx.Tx, userID uuid.UUID) error {
	if _, err := dbq.New(tx).PauseWebhooksOfOwner(ctx, userID); err != nil {
		return fmt.Errorf("webhooks: pause for reset: %w", err)
	}
	return nil
}
