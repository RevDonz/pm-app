package jobs

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/apitokens"
	"pmapp/internal/archive"
	"pmapp/internal/attachments"
	"pmapp/internal/audit"
	"pmapp/internal/events"
	"pmapp/internal/intake"
	"pmapp/internal/mail"
	"pmapp/internal/pages"
	"pmapp/internal/storage"
	"pmapp/internal/webhooks"
	"pmapp/internal/workflow"
)

// EventRetention is how long sync events are kept.
const EventRetention = 30 * 24 * time.Hour

// SentEmailRetention is how long outbox rows are kept once delivered (and, in
// mail.PruneFailed, once failed). Their bodies are cleared at delivery (and 30
// days after a failure): what stays is who, when, subject and status, which the
// admin's "Email keluar" list shows (migration 0036 / docs/audit-log.md).
const SentEmailRetention = 365 * 24 * time.Hour

// PruneFunc deletes events older than the cutoff (events.Prune).
type PruneFunc func(ctx context.Context, pool *pgxpool.Pool, olderThan time.Time) (int64, error)

// Advisory lock ids, one per job (arbitrary constants unique to pm-app).
// The whole 0x706d_00xx range is reserved for pm-app advisory keys. In use:
//
//	0x706d_0001 expire-confirmations (below)
//	0x706d_0002 prune-events (below)
//	0x706d_0003 auto-archive, hourly (below; Fase 2)
//	0x706d_0004 unsnooze-intake, every 10 min (below; Fase 2)
//	0x706d_0005 attachment-sweep, every 6 h (below; Fase 2)
//	0x706d_0006 page-housekeeping, every 6 h (below; Fase 3)
//	0x706d_0007 webhook-worker leader (Fase 3c; session lock on a dedicated
//	            pool connection)
//	0x706d_0008 webhook-housekeeping, every 10 min (below; Fase 3c)
//	0x706d_0009 token-housekeeping, daily (below; Fase 3c)
//	0x706d_0010 admin set (members.lockAdminSet, api/internal/members/users.go)
//	0x706d_0011 personal saved views (views.lockPersonalViews,
//	            api/internal/views/service.go; two-key form: this is the int4
//	            class id of pg_advisory_xact_lock(class, key))
//	0x706d_0012 one uploader's recording transactions (attachments.lockUserUploads,
//	            api/internal/attachments/quota.go; two-key form)
//	0x706d_0013 one inbox's throttled requester emails
//	            (workflow.lockRequesterMail, api/internal/workflow/mailthrottle.go;
//	            two-key form)
//	0x706d_0014 one member's throttled requester emails
//	            (workflow.lockRequesterMailActor, same file; two-key form)
//	0x706d_0015 one user's API token creation, for the 20-active limit
//	            (apitokens.lockUserTokens, api/internal/apitokens/service.go;
//	            two-key form)
//	0x706d_0016 one editor's page mentions per rolling hour
//	            (pages.lockPageMentions, api/internal/pages/mentions.go;
//	            two-key form)
//	0x706d_0017 audit-retention, daily (below; audit log, migration 0036)
//
// Pick a new key here before adding one elsewhere.
const (
	lockExpire           int64 = 0x706d_0001
	lockPrune            int64 = 0x706d_0002
	lockAutoArchive      int64 = 0x706d_0003
	lockUnsnooze         int64 = 0x706d_0004
	lockAttachmentSweep  int64 = 0x706d_0005
	lockPageHousekeeping int64 = 0x706d_0006
	lockWebhooks         int64 = 0x706d_0008
	lockTokens           int64 = 0x706d_0009
	lockAuditRetention   int64 = 0x706d_0017
)

// Deps are what the jobs need.
type Deps struct {
	Pool     *pgxpool.Pool
	Workflow *workflow.Service
	// Prune deletes old events; nil means events.Prune.
	Prune PruneFunc
	// Notify wakes the event dispatcher after a job commit that emitted
	// events without going through Workflow (auto-archive); nil leaves it
	// to the dispatcher's poll.
	Notify func()
	// Store is the attachment store; nil (UPLOAD_DIR empty) registers no
	// attachment sweep.
	Store storage.Store
}

// DefaultJobs is the production schedule: auto-close every minute, unsnooze
// intake requests every 10 minutes, reconcile and auto-archive every hour,
// event and sent-email pruning every 6 hours, audit retention every day, page housekeeping every 6
// hours, ended API tokens deleted every day, webhook housekeeping every 10
// minutes, and, when d.Store is set, the attachment sweep every 6 hours (last
// in the list). New jobs go after the existing ones and before the sweep
// (tests address the existing ones by index; X-4).
func DefaultJobs(d Deps) []Job {
	pool, wf, prune := d.Pool, d.Workflow, d.Prune
	if prune == nil {
		prune = events.Prune
	}
	js := []Job{
		{Name: "expire-confirmations", LockID: lockExpire, Interval: time.Minute, Run: func(ctx context.Context) error {
			n, err := ExpireDue(ctx, pool, wf, time.Now())
			if n > 0 {
				slog.Info("jobs: confirmations auto-closed", "count", n)
			}
			return err
		}},
		{Name: "prune-events", LockID: lockPrune, Interval: 6 * time.Hour, Run: func(ctx context.Context) error {
			n, err := prune(ctx, pool, time.Now().Add(-EventRetention))
			if n > 0 {
				slog.Info("jobs: events pruned", "count", n)
			}
			if err != nil {
				return fmt.Errorf("prune events: %w", err)
			}
			n, err = mail.PruneSent(ctx, pool, time.Now().Add(-SentEmailRetention))
			if n > 0 {
				slog.Info("jobs: sent emails pruned", "count", n)
			}
			if err != nil {
				return fmt.Errorf("prune sent emails: %w", err)
			}
			n, err = mail.PruneFailed(ctx, pool, time.Now().Add(-SentEmailRetention))
			if n > 0 {
				slog.Info("jobs: old failed emails pruned", "count", n)
			}
			if err != nil {
				return fmt.Errorf("prune failed emails: %w", err)
			}
			n, err = mail.RedactFailed(ctx, pool, time.Now().Add(-mail.FailedEmailRetention))
			if n > 0 {
				slog.Info("jobs: failed email bodies redacted", "count", n)
			}
			if err != nil {
				return fmt.Errorf("redact failed emails: %w", err)
			}
			return nil
		}},
		{Name: "unsnooze-intake", LockID: lockUnsnooze, Interval: 10 * time.Minute, Run: func(ctx context.Context) error {
			n, err := intake.Unsnooze(ctx, pool, wf, time.Now())
			if n > 0 {
				slog.Info("jobs: snoozed intake requests reopened", "count", n)
			}
			return err
		}},
		// Every round first repairs what a rolled-back api left (spec §5.0.6:
		// archived items moved out of Selesai/Dibatalkan, intake requests it
		// moved, module memberships of items it deleted), then auto-archives.
		{Name: "auto-archive", LockID: lockAutoArchive, Interval: time.Hour, Run: func(ctx context.Context) error {
			rf, rerr := archive.RollForward(ctx, pool, d.Notify)
			if rf.Restored > 0 {
				slog.Info("jobs: archived items restored by reconcile", "count", rf.Restored)
			}
			if rf.Accepted > 0 {
				slog.Info("jobs: stranded intake requests accepted by reconcile", "count", rf.Accepted)
			}
			if rf.Memberships > 0 {
				slog.Info("jobs: module memberships of deleted items removed", "count", rf.Memberships)
			}
			if rerr != nil {
				rerr = fmt.Errorf("reconcile: %w", rerr)
			}
			res, err := archive.AutoArchive(ctx, pool, time.Now(), d.Notify)
			switch {
			case res.Archived > 0:
				slog.Info("jobs: items auto-archived", "projects", res.Projects, "count", res.Archived, "skipped", res.Skipped)
			case res.Skipped > 0:
				slog.Debug("jobs: auto-archive skipped parents with open sub-tasks", "projects", res.Projects, "skipped", res.Skipped)
			}
			if err != nil {
				err = fmt.Errorf("auto-archive: %w", err)
			}
			return errors.Join(rerr, err)
		}},
		{Name: "page-housekeeping", LockID: lockPageHousekeeping, Interval: 6 * time.Hour, Run: func(ctx context.Context) error {
			res, err := pages.Housekeep(ctx, pool)
			if res != (pages.HousekeepResult{}) {
				slog.Info("jobs: page housekeeping", "purged", res.Purged, "revisions", res.Revisions,
					"mention_log", res.MentionLog, "grants", res.Grants)
			}
			return err
		}},
		{Name: "token-housekeeping", LockID: lockTokens, Interval: 24 * time.Hour, Run: func(ctx context.Context) error {
			n, err := apitokens.Housekeep(ctx, pool, time.Now())
			if n > 0 {
				slog.Info("jobs: ended api tokens deleted", "count", n)
			}
			return err
		}},
		// Its first run, seconds after the api starts, also finds what a Fase 2
		// image pruned during a rollback without looking at the cursors.
		{Name: "webhook-housekeeping", LockID: lockWebhooks, Interval: 10 * time.Minute, Run: func(ctx context.Context) error {
			return webhooks.Housekeep(ctx, pool, time.Now())
		}},
		// The audit log keeps 12 months; audit_prune() is the one delete its
		// append-only guard allows.
		{Name: "audit-retention", LockID: lockAuditRetention, Interval: 24 * time.Hour, Run: func(ctx context.Context) error {
			n, err := audit.Prune(ctx, pool)
			if n > 0 {
				slog.Info("jobs: audit events past retention deleted", "count", n)
			}
			return err
		}},
	}
	if d.Store != nil {
		st := d.Store
		js = append(js, Job{Name: "attachment-sweep", LockID: lockAttachmentSweep, Interval: 6 * time.Hour, Run: func(ctx context.Context) error {
			res, err := attachments.Sweep(ctx, pool, st, time.Now())
			if res != (attachments.SweepResult{}) {
				slog.Info("jobs: attachments swept", "blobs", res.Blobs, "rows", res.Rows, "tmp", res.Tmp)
			}
			return err
		}})
	}
	return js
}
