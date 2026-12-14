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

	"pmapp/internal/archive"
	"pmapp/internal/auth"
	"pmapp/internal/collab"
	"pmapp/internal/config"
	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/jobs"
	"pmapp/internal/mail"
	"pmapp/internal/members"
	"pmapp/internal/notify"
	"pmapp/internal/pages"
	"pmapp/internal/realtime"
	"pmapp/internal/server"
	"pmapp/internal/storage"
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
	default:
		return fmt.Errorf("unknown command %q (%s)", strings.Join(args, " "), usage)
	}
}

const usage = "usage: api serve | api migrate | api healthcheck | " +
	"api admin create | api admin reset-password | api admin reactivate | api admin after-restore"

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
	fmt.Println("password updated; all sessions of", *email, "were revoked")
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
// api serves clients: it pushes every project's event seq past anything a
// client may hold, so stale clients get resync_required (see
// events.RestoreSeqJump). It also ends every public page link: one switched
// off since the backup would be alive again.
func adminAfterRestore(args []string) error {
	if len(args) > 0 {
		return errors.New("usage: api admin after-restore")
	}
	ctx := context.Background()
	pool, err := openPool(ctx)
	if err != nil {
		return err
	}
	defer pool.Close()
	n, err := events.BumpSeqAfterRestore(ctx, pool)
	if err != nil {
		return err
	}
	fmt.Printf("event seq of %d project(s) advanced by %d; clients will reload their boards\n", n, events.RestoreSeqJump)
	links, err := pages.EndAllShares(ctx, pool)
	if err != nil {
		return err
	}
	fmt.Printf("%d public page link(s) switched off; share those pages again where still wanted\n", links)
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

	hub := realtime.NewHub(pool)
	// With collab enabled, revocations and page deletes go to the collab
	// server too (§5.6.4). The pushes are best effort and never block.
	publishers := events.MultiPublisher{hub}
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
		return err
	})
	if err != nil {
		return err
	}
	fmt.Println(id)
	return nil
}
