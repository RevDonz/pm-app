// Command api is the pm-app server: `api serve` and `api admin create`.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/auth"
	"pmapp/internal/config"
	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/mail"
	"pmapp/internal/notify"
	"pmapp/internal/realtime"
	"pmapp/internal/server"
	"pmapp/internal/workflow"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "error:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: api serve | api migrate | api admin create")
	}
	switch {
	case args[0] == "serve":
		return serve()
	case args[0] == "migrate":
		return migrateCmd()
	case args[0] == "admin" && len(args) > 1 && args[1] == "create":
		return adminCreate(args[2:])
	default:
		return fmt.Errorf("unknown command %q (usage: api serve | api migrate | api admin create)", args[0])
	}
}

func serve() error {
	cfg, err := config.Load()
	if err != nil {
		return err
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
	dispatcher := events.NewDispatcher(pool, hub)
	// The start snapshot must precede serving: an event committed before it is
	// treated as already sent, so a client accepted earlier could miss it.
	if err := dispatcher.Start(ctx); err != nil {
		return fmt.Errorf("start dispatcher: %w", err)
	}
	// Not derived from the signal ctx: live events must keep flowing while
	// the hub drains sockets on SIGTERM. Stopped after hub.Shutdown below.
	dispatchCtx, stopDispatch := context.WithCancel(context.Background())
	dispatchDone := make(chan struct{})
	go func() {
		dispatcher.Run(dispatchCtx)
		close(dispatchDone)
	}()
	defer func() {
		stopDispatch()
		<-dispatchDone
	}()

	renderer := mail.NewRenderer(cfg.AppName, cfg.BaseURL)
	// The single workflow instance: the item hooks and the move endpoints use
	// it, and Task 14 hands it to the mail worker and the expiry job.
	wf := workflow.New(renderer, cfg.BaseURL, dispatcher)
	notifier := notify.New(hub, renderer, cfg.BaseURL)
	wf.SetNotifier(notifier)

	srv := &http.Server{
		Addr: cfg.HTTPAddr,
		Handler: server.New(server.Deps{
			Pool:           pool,
			BaseURL:        cfg.BaseURL,
			CookieSecure:   cfg.CookieSecure,
			TrustedProxies: cfg.TrustedProxies,
			Mail:           renderer,
			Workflow:       wf,
			Notify:         notifier,
			Dispatcher:     dispatcher,
			Broadcaster:    hub,
			Disconnector:   hub,
			Hub:            hub,
		}),
		ReadHeaderTimeout: 10 * time.Second,
	}
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	slog.Info("api listening", "addr", cfg.HTTPAddr)
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
		shutCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		// Stop accepting first, then close the (hijacked) WebSockets with
		// 1001 so clients reconnect to the next instance.
		err := srv.Shutdown(shutCtx)
		hub.Shutdown(shutCtx)
		stopDispatch() // only now: the drained sockets got live events until closed
		return err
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

func adminCreate(args []string) error {
	fs := flag.NewFlagSet("admin create", flag.ContinueOnError)
	email := fs.String("email", "", "admin email")
	name := fs.String("name", "", "display name")
	password := fs.String("password", "", "password (min 8 characters)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *email == "" || *name == "" || *password == "" {
		return errors.New("usage: api admin create --email EMAIL --name NAME --password PASSWORD")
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
		id, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: *email, Name: *name, Password: *password, Role: "admin"})
		return err
	})
	if err != nil {
		return err
	}
	fmt.Println(id)
	return nil
}
