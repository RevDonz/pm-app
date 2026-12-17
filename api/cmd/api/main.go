// Command api is the pm-app server: `api serve`, `api migrate`,
// `api healthcheck` and the operator commands under `api admin`.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/sync/errgroup"

	"pmapp/internal/apitokens"
	"pmapp/internal/archive"
	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/collab"
	"pmapp/internal/config"
	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/items"
	"pmapp/internal/jobs"
	"pmapp/internal/mail"
	"pmapp/internal/members"
	"pmapp/internal/notify"
	"pmapp/internal/pages"
	"pmapp/internal/realtime"
	"pmapp/internal/server"
	"pmapp/internal/storage"
	"pmapp/internal/taskshare"
	"pmapp/internal/webhooks"
	"pmapp/internal/workflow"
)

func main() {
	if err := run(os.Args[1:], os.Stdin); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func run(args []string, stdin io.Reader) error {
	if len(args) == 0 {
		return errors.New(usage)
	}
	switch {
	case args[0] == "serve":
		return serve()
	case args[0] == "migrate":
		return migrateCmd()
	case args[0] == "healthcheck":
		return healthcheckCmd()
	case args[0] == "admin" && len(args) > 1 && args[1] == "create":
		return adminCreate(args[2:], stdin)
	case args[0] == "admin" && len(args) > 1 && args[1] == "reset-password":
		return adminResetPassword(args[2:], stdin)
	case args[0] == "admin" && len(args) > 1 && args[1] == "reactivate":
		return adminReactivate(args[2:])
	case args[0] == "admin" && len(args) > 1 && args[1] == "after-restore":
		return adminAfterRestore(args[2:])
	case args[0] == "admin" && len(args) > 1 && args[1] == "revoke-tokens":
		return adminRevokeTokens(args[2:])
	default:
		return fmt.Errorf("unknown command %q (%s)", strings.Join(args, " "), usage)
	}
}

const usage = "usage: api serve | api migrate | api healthcheck | " +
	"api admin create | api admin reset-password | api admin reactivate | api admin after-restore [--revoke-tokens] | " +
	"api admin revoke-tokens [--email EMAIL]"

// openPool loads the config and opens the database for a one-shot command.
func openPool(ctx context.Context) (*pgxpool.Pool, error) {
	cfg, err := config.Load()
	if err != nil {
		return nil, err
	}
	return db.Open(ctx, cfg.DatabaseURL)
}

// maxPasswordBytes bounds what --password-stdin reads.
const maxPasswordBytes = 4096

// passwordFlags is the flag set of an admin command that takes a password:
// --password, or --password-stdin, which keeps it out of the shell history and
// the process list of a shared account. After Parse, read returns it. From
// stdin one trailing newline is dropped; everything else counts.
func passwordFlags(name string) (fs *flag.FlagSet, read func(stdin io.Reader) (string, error)) {
	fs = flag.NewFlagSet(name, flag.ContinueOnError)
	password := fs.String("password", "", "password (min 8 characters); visible in the shell history and in ps")
	fromStdin := fs.Bool("password-stdin", false, "read the password from standard input")
	return fs, func(stdin io.Reader) (string, error) {
		given := false
		fs.Visit(func(f *flag.Flag) { given = given || f.Name == "password" })
		switch {
		case *fromStdin && given:
			return "", errors.New("use --password or --password-stdin, not both")
		case !*fromStdin && *password == "":
			return "", errors.New("a password is required: --password-stdin (or --password PASSWORD)")
		case !*fromStdin:
			return *password, nil
		}
		b, err := io.ReadAll(io.LimitReader(stdin, maxPasswordBytes+1))
		if err != nil {
			return "", fmt.Errorf("read the password from standard input: %w", err)
		}
		if len(b) > maxPasswordBytes {
			return "", errors.New("the password on standard input is too long")
		}
		pw, cut := strings.CutSuffix(string(b), "\n")
		if cut {
			pw = strings.TrimSuffix(pw, "\r")
		}
		if pw == "" {
			return "", errors.New("the password on standard input is empty")
		}
		return pw, nil
	}
}

// adminResetPassword sets a user's password and revokes all their sessions:
// the recovery path when nobody can log in (no SMTP for "Lupa password").
func adminResetPassword(args []string, stdin io.Reader) error {
	fs, readPassword := passwordFlags("admin reset-password")
	email := fs.String("email", "", "user email")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *email == "" {
		return errors.New("usage: api admin reset-password --email EMAIL --password-stdin")
	}
	password, err := readPassword(stdin)
	if err != nil {
		return err
	}
	ctx := context.Background()
	pool, err := openPool(ctx)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := members.AdminResetPassword(ctx, pool, *email, password); err != nil {
		return err
	}
	fmt.Println("password updated; all sessions and API tokens of", *email, "were revoked and their webhooks paused")
	return nil
}

// adminReactivate lets a deactivated user log in again.
func adminReactivate(args []string) error {
	fs := flag.NewFlagSet("admin reactivate", flag.ContinueOnError)
	email := fs.String("email", "", "user email")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *email == "" {
		return errors.New("usage: api admin reactivate --email EMAIL")
	}
	ctx := context.Background()
	pool, err := openPool(ctx)
	if err != nil {
		return err
	}
	defer pool.Close()
	changed, err := members.Reactivate(ctx, pool, *email)
	if err != nil {
		return err
	}
	if changed {
		fmt.Println(*email, "reactivated")
	} else {
		fmt.Println(*email, "was already active")
	}
	return nil
}

// adminAfterRestore must run once right after a database restore, before the
// api serves clients (see runAfterRestore). It pushes every project's event seq
// past anything a client may hold, and ends every public page link: one
// switched off since the backup would be alive again.
func adminAfterRestore(args []string) error {
	fs := flag.NewFlagSet("admin after-restore", flag.ContinueOnError)
	revoke := fs.Bool("revoke-tokens", false, "revoke every active API token")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return errors.New("usage: api admin after-restore [--revoke-tokens]")
	}
	ctx := context.Background()
	pool, err := openPool(ctx)
	if err != nil {
		return err
	}
	defer pool.Close()
	return runAfterRestore(ctx, pool, os.Stdout, *revoke)
}

// runAfterRestore pushes every project's event seq past anything a client may
// hold, so stale clients get resync_required (see events.RestoreSeqJump).
// In the same transaction webhooks are paused and moved to the new seqs
// (webhooks.AfterRestore). Then it lists the active API tokens: one revoked
// after the backup was taken is active again in the restored database. revoke
// ends them all. The migrations have not run yet, so a backup of an older
// version has no webhooks or no tokens table.
func runAfterRestore(ctx context.Context, pool *pgxpool.Pool, out io.Writer, revoke bool) error {
	var projects int64
	var hasHooks, hasTokens bool
	var hooks []webhooks.Restored
	if err := db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) (err error) {
		if err := tx.QueryRow(ctx, `SELECT to_regclass('webhooks') IS NOT NULL, to_regclass('api_tokens') IS NOT NULL`).Scan(&hasHooks, &hasTokens); err != nil {
			return err
		}
		if projects, err = events.BumpSeqAfterRestore(ctx, tx); err != nil {
			return err
		}
		if !hasHooks {
			return audit.LogIfAvailable(ctx, tx, audit.Event{Action: "admin.after_restore", ActorLabel: members.CLILabel,
				Data: map[string]any{"projects": projects, "reason": map[bool]string{true: "revoke_tokens", false: ""}[revoke]}})
		}
		if _, err = webhooks.AfterRestore(ctx, tx); err != nil {
			return err
		}
		if hooks, err = webhooks.ListRestored(ctx, tx); err != nil {
			return err
		}
		return audit.LogIfAvailable(ctx, tx, audit.Event{Action: "admin.after_restore", ActorLabel: members.CLILabel,
			Data: map[string]any{"projects": projects, "paused": int64(len(hooks)), "reason": map[bool]string{true: "revoke_tokens", false: ""}[revoke]}})
	}); err != nil {
		return fmt.Errorf("after-restore did not finish; do not start the api, run this command again: %w", err)
	}
	fmt.Fprintf(out, "event seq of %d project(s) advanced by %d; clients will reload their boards\n", projects, events.RestoreSeqJump)
	printRestoredWebhooks(out, hasHooks, hooks)
	// EndAllShares answers 0 on a backup that predates public links.
	links, err := pages.EndAllShares(ctx, pool)
	if err != nil {
		return fmt.Errorf("after-restore did not finish; do not start the api, run this command again: %w", err)
	}
	fmt.Fprintf(out, "%d public page link(s) switched off; share those pages again where still wanted\n", links)
	// The same for task links, 0 on a backup that predates them.
	taskLinks, err := taskshare.EndAll(ctx, pool)
	if err != nil {
		return fmt.Errorf("after-restore did not finish; do not start the api, run this command again: %w", err)
	}
	fmt.Fprintf(out, "%d public task link(s) switched off; share those tasks again where still wanted\n", taskLinks)
	if !hasTokens {
		fmt.Fprintln(out, "this backup has no API tokens table (older version): no tokens to check")
		return nil
	}
	tokens, err := apitokens.ListActive(ctx, pool)
	if err != nil {
		return err
	}
	if len(tokens) == 0 {
		fmt.Fprintln(out, "no active API tokens")
		return nil
	}
	fmt.Fprintf(out, "%d active API token(s); any revoked after the backup was taken are active again:\n", len(tokens))
	for _, t := range tokens {
		fmt.Fprintf(out, "%s  %s  %s  %s\n", t.Prefix, t.OwnerEmail, t.Scope, t.CreatedAt.Format(time.RFC3339))
	}
	if !revoke {
		fmt.Fprintln(out, "run `api admin revoke-tokens` to revoke them all, or revoke single ones in Admin > Token API")
		return nil
	}
	revoked, err := apitokens.RevokeAll(ctx, pool, "restore")
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "%d API token(s) revoked\n", revoked)
	return nil
}

// printRestoredWebhooks tells the operator what to do before resuming each
// webhook. Everything done to one after the backup is undone: a deletion, a
// new URL or owner, and an immediate rotation because the secret leaked.
func printRestoredWebhooks(out io.Writer, exists bool, hooks []webhooks.Restored) {
	switch {
	case !exists:
		fmt.Fprintln(out, "this backup has no webhooks table (older version): no webhooks to pause")
	case len(hooks) == 0:
		fmt.Fprintln(out, "no webhooks")
	default:
		fmt.Fprintf(out, "%d webhook(s) paused (project, host, owner):\n", len(hooks))
		for _, h := range hooks {
			fmt.Fprintf(out, "%s  %s  %s\n", h.ProjectKey, h.Host, h.OwnerEmail)
		}
		fmt.Fprintln(out, "Changes made after the backup are undone. For each webhook, in the project settings, before Lanjutkan:\n"+
			"  1. check the URL and the owner; delete it if it had been deleted;\n"+
			"  2. rotate its secret with effect at once (\"segera\"): an old secret that was replaced is valid again.")
	}
}

const revokeTokensUsage = "usage: api admin revoke-tokens [--email EMAIL]"

// parseRevokeTokens returns the --email value, nil when the flag is absent
// (all users). An empty value, from an unset shell variable, is an error: it
// must not turn "this user" into "everyone".
func parseRevokeTokens(args []string) (*string, error) {
	fs := flag.NewFlagSet("admin revoke-tokens", flag.ContinueOnError)
	email := fs.String("email", "", "only this user's tokens (default: every user's)")
	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	given := false
	fs.Visit(func(f *flag.Flag) { given = given || f.Name == "email" })
	e := strings.ToLower(strings.TrimSpace(*email))
	if fs.NArg() > 0 || (given && e == "") {
		return nil, errors.New(revokeTokensUsage)
	}
	if !given {
		return nil, nil
	}
	return &e, nil
}

// adminRevokeTokens revokes active API tokens after an incident or a
// rollback to an image that does not know about them (see runRevokeTokens).
func adminRevokeTokens(args []string) error {
	email, err := parseRevokeTokens(args)
	if err != nil {
		return err
	}
	ctx := context.Background()
	pool, err := openPool(ctx)
	if err != nil {
		return err
	}
	defer pool.Close()
	return runRevokeTokens(ctx, pool, os.Stdout, email)
}

// runRevokeTokens revokes every active API token, or those of one user,
// with reason "admin". Unlike after-restore it changes nothing else: no event
// seq, no webhook, no session. It takes effect at once on a running api.
func runRevokeTokens(ctx context.Context, pool *pgxpool.Pool, out io.Writer, email *string) error {
	if email == nil {
		n, err := apitokens.RevokeAll(ctx, pool, "admin")
		if err != nil {
			return err
		}
		fmt.Fprintf(out, "%d API token(s) revoked\n", n)
		return nil
	}
	n, err := apitokens.RevokeAllOfUser(ctx, pool, *email, "admin")
	if err != nil {
		return err
	}
	fmt.Fprintf(out, "%d API token(s) of %s revoked\n", n, *email)
	return nil
}

func serve() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	// Attachments, checked before migrating: a set but unusable UPLOAD_DIR
	// (missing root, not writable) is a deployment error, so the api refuses
	// to start rather than run without them. Empty disables them (503
	// uploads_disabled).
	var store storage.Store // stays a nil interface when disabled
	if cfg.UploadDir == "" {
		slog.Warn("UPLOAD_DIR is empty: attachments are disabled")
	} else {
		ds, err := storage.NewDiskStore(cfg.UploadDir)
		if err != nil {
			slog.Error("UPLOAD_DIR is not usable; create it, writable by the api's user, or leave UPLOAD_DIR empty to disable attachments",
				"dir", cfg.UploadDir, "err", err)
			return fmt.Errorf("UPLOAD_DIR %q: %w", cfg.UploadDir, err)
		}
		store = ds
		slog.Info("attachments enabled", "dir", cfg.UploadDir)
	}
	allow, err := webhooks.ParseAllowHosts(cfg.WebhookAllow, cfg.WebhookAllowBroad)
	if err != nil {
		return err
	}
	webhookGuard := webhooks.NewGuard(allow, cfg.WebhookTestLoopback)
	if cfg.WebhookTestLoopback {
		slog.Warn("WEBHOOK_TEST_LOOPBACK=1: webhooks may reach loopback addresses (dev and E2E only)")
	}
	if err := db.Migrate(cfg.DatabaseURL); err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	pool, err := db.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	// After a rollback window of the previous image: its single-requester
	// writes are brought into the requester list (items.ReconcileRequesters).
	if err := db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		n, err := items.ReconcileRequesters(ctx, tx)
		if n > 0 {
			slog.Info("requesters reconciled with the single-requester columns", "tasks", n)
		}
		return err
	}); err != nil {
		return err
	}

	hub := realtime.NewHub(pool)
	webhookNotifier := webhooks.NewNotifier(pool)
	// With collab enabled, revocations and page deletes go to the collab
	// server too (§5.6.4). The pushes are best effort and never block.
	publishers := events.MultiPublisher{hub, webhookNotifier}
	disconnectors := collab.Fanout{hub}
	var collabNotifier *collab.Notifier
	if cfg.CollabEnabled() {
		collabNotifier = collab.NewNotifier(cfg.CollabInternalURL, []byte(cfg.APIToCollabSecret), collab.NotifierOptions{Off: cfg.CollabNotifyOff})
		publishers = append(publishers, collabNotifier)
		disconnectors = append(disconnectors, collabNotifier)
		if cfg.CollabNotifyOff {
			slog.Warn("COLLAB_NOTIFY=off: revoked access ends only at collab's 60 s re-check")
		}
	}
	dispatcher := events.NewDispatcher(pool, publishers)
	// The start snapshot must precede serving: an event committed before it is
	// treated as already sent, so a client accepted earlier could miss it.
	if err := dispatcher.Start(ctx); err != nil {
		return fmt.Errorf("start dispatcher: %w", err)
	}
	// Background workers share one errgroup. Their contexts are not derived
	// from the signal ctx: live events must keep flowing while the hub drains
	// sockets on SIGTERM, so shutdown stops them explicitly, in order, below.
	// A worker's error is logged, never fatal.
	var workers errgroup.Group
	dispatchCtx, stopDispatch := context.WithCancel(context.Background())
	workers.Go(func() error {
		dispatcher.Run(dispatchCtx)
		return nil
	})
	workCtx, stopWork := context.WithCancel(context.Background())
	defer func() {
		stopDispatch()
		stopWork()
		_ = workers.Wait() // before pool.Close (deferred above)
	}()

	if collabNotifier != nil {
		workers.Go(func() error {
			collabNotifier.Run(workCtx)
			return nil
		})
	}

	// Roll forward after a rollback window (spec §5.0.6): archived items the
	// Fase 1.1 api moved out of Selesai/Dibatalkan go back to the board. It
	// runs in the background so serving never waits for it; it is idempotent
	// and safe with another instance starting at once (project locks). A
	// failure is logged, not fatal: every auto-archive round runs it again.
	workers.Go(func() error {
		if err := reconcileArchive(workCtx, pool, dispatcher.Notify); err != nil && workCtx.Err() == nil {
			slog.Error("archive reconcile at start", "err", err)
		}
		return nil
	})

	renderer := mail.NewRenderer(cfg.AppName, cfg.BaseURL)
	// The single workflow instance: the item hooks and the move endpoints use
	// it, and Task 14 hands it to the mail worker and the expiry job.
	wf := workflow.New(renderer, cfg.BaseURL, dispatcher)
	notifier := notify.New(hub, renderer, cfg.BaseURL)
	wf.SetNotifier(notifier)

	if cfg.SMTPHost == "" {
		slog.Warn("SMTP_HOST is empty: email delivery is disabled, emails stay queued in the outbox")
	} else {
		if cfg.SMTPUsername == "" && !mail.IsLocalHost(cfg.SMTPHost) {
			slog.Info("SMTP_USERNAME is empty: mail is sent over TLS without a login, so the relay must accept this server's IP address", "host", cfg.SMTPHost)
		}
		mailWorker := mail.NewWorker(pool, mail.NewSMTPSender(cfg), wf.EmailStatusHook())
		workers.Go(func() error {
			mailWorker.Run(workCtx)
			return nil
		})
	}
	runner := jobs.NewRunner(pool, jobs.DefaultJobs(jobs.Deps{Pool: pool, Workflow: wf, Notify: dispatcher.Notify, Store: store}))
	workers.Go(func() error {
		runner.Run(workCtx)
		return nil
	})

	// Webhooks: the notifier keeps the set of projects with an active webhook
	// and wakes the worker. The worker of one process, the leader, delivers.
	// It keeps one pool connection for its whole life (the leader lock) and
	// uses at most three more for moments, so at most 4 of pool_max_conns=20.
	// A container that does not lead borrows one every 5 s.
	//
	// Its context ends first on shutdown: a POST under way may take 10 s more,
	// which then runs beside the drain of the HTTP server, not after it.
	workers.Go(func() error {
		webhookNotifier.Run(workCtx)
		return nil
	})
	deliverCtx, stopDeliver := context.WithCancel(workCtx)
	defer stopDeliver()
	webhookWorker := webhooks.NewWorker(pool, webhookGuard, webhookNotifier, cfg.BaseURL, webhooks.DefaultWorkerConfig())
	workers.Go(func() error {
		webhookWorker.Run(deliverCtx)
		return nil
	})

	// Personal API tokens: one store resolves Bearer requests and queues their
	// last use; one writer drains the queue until stopWork (after the HTTP
	// server and the hub shut down).
	tokens := apitokens.NewStore(pool)
	workers.Go(func() error {
		tokens.RunUsage(workCtx)
		return nil
	})

	srv := &http.Server{
		Addr: cfg.HTTPAddr,
		Handler: server.New(server.Deps{
			Pool:                pool,
			BaseURL:             cfg.BaseURL,
			CookieSecure:        cfg.CookieSecure,
			TrustedProxies:      cfg.TrustedProxies,
			Mail:                renderer,
			Workflow:            wf,
			Notify:              notifier,
			Dispatcher:          dispatcher,
			Broadcaster:         hub,
			Disconnector:        disconnectors,
			SessionDisconnector: disconnectors,
			Hub:                 hub,
			Store:               store,
			Tokens:              tokens,
			WebhookGuard:        webhookGuard,
			WebhookNotifier:     webhookNotifier,
			WebhookWorker:       webhookWorker,
			Collab:              pages.CollabConfig{TokenSecret: []byte(cfg.CollabTokenSecret), Enabled: cfg.CollabEnabled()},
		}),
		ReadHeaderTimeout: 10 * time.Second,
	}
	errc := make(chan error, 2)
	go func() { errc <- srv.ListenAndServe() }()
	slog.Info("api listening", "addr", cfg.HTTPAddr)
	// The internal listener (collab → Go, §5.6.4) runs only with collab
	// enabled, on its own address (never the public port, never routed by
	// Caddy); without it pages are read-only (G50).
	var internalSrv *http.Server
	if cfg.CollabEnabled() {
		internalSrv = server.NewInternalServer(cfg.InternalHTTPAddr, server.InternalDeps{
			Pool: pool, Secret: []byte(cfg.CollabToAPISecret), Dispatcher: dispatcher, Notify: notifier, BaseURL: cfg.BaseURL,
		})
		go func() { errc <- internalSrv.ListenAndServe() }()
		slog.Info("internal collab listener", "addr", cfg.InternalHTTPAddr)
	} else {
		slog.Warn("collab is not configured (INTERNAL_HTTP_ADDR and the collab secrets are empty): pages are read-only")
	}
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
		stopDeliver()
		shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		// Stop accepting first (public and internal together), then close
		// the (hijacked) WebSockets with 1001 so clients reconnect to the
		// next instance.
		var internalErr error
		var wg sync.WaitGroup
		if internalSrv != nil {
			wg.Add(1)
			go func() {
				defer wg.Done()
				internalErr = internalSrv.Shutdown(shutCtx)
			}()
		}
		err := srv.Shutdown(shutCtx)
		wg.Wait()
		err = errors.Join(err, internalErr)
		hub.Shutdown(shutCtx)
		stopDispatch() // only now: the drained sockets got live events until closed
		stopWork()
		_ = workers.Wait()
		return err
	}
}

// reconcileArchiveTimeout bounds the start-up reconcile.
const reconcileArchiveTimeout = 2 * time.Minute

func reconcileArchive(ctx context.Context, pool *pgxpool.Pool, notify func()) error {
	ctx, cancel := context.WithTimeout(ctx, reconcileArchiveTimeout)
	defer cancel()
	res, err := archive.RollForward(ctx, pool, notify)
	logRollForward("reconcile at start", res)
	return err
}

// logRollForward logs what an archive.RollForward run repaired.
func logRollForward(when string, res archive.RollForwardResult) {
	if res.Restored > 0 {
		slog.Info(when+": archived items restored to the board", "count", res.Restored)
	}
	if res.Accepted > 0 {
		slog.Info(when+": stranded intake requests accepted", "count", res.Accepted)
	}
	if res.Memberships > 0 {
		slog.Info(when+": module memberships of deleted items removed", "count", res.Memberships)
	}
}

func migrateCmd() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if err := db.Migrate(cfg.DatabaseURL); err != nil {
		return err
	}
	slog.Info("migrations applied")
	return nil
}

func adminCreate(args []string, stdin io.Reader) error {
	fs, readPassword := passwordFlags("admin create")
	email := fs.String("email", "", "admin email")
	name := fs.String("name", "", "display name")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *email == "" || *name == "" {
		return errors.New("usage: api admin create --email EMAIL --name NAME --password-stdin")
	}
	password, err := readPassword(stdin)
	if err != nil {
		return err
	}
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	ctx := context.Background()
	pool, err := db.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	var id uuid.UUID
	err = db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		id, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: *email, Name: *name, Password: password, Role: "admin"})
		if err != nil {
			return err
		}
		return audit.LogIfAvailable(ctx, tx, audit.Event{Action: "member.admin_created", ActorLabel: members.CLILabel, TargetType: "user", TargetID: id,
			Data: map[string]any{"email": strings.ToLower(strings.TrimSpace(*email)), "role": "admin", "source": "cli"}})
	})
	if err != nil {
		return err
	}
	fmt.Println(id)
	return nil
}
