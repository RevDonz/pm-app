// Package server wires the HTTP router.
package server

import (
	"context"
	"net/http"
	"net/netip"
	"slices"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/analytics"
	"pmapp/internal/apitokens"
	"pmapp/internal/archive"
	"pmapp/internal/attachments"
	"pmapp/internal/auditview"
	"pmapp/internal/auth"
	"pmapp/internal/comments"
	"pmapp/internal/cycles"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/importer/csvimport"
	"pmapp/internal/importer/jira"
	"pmapp/internal/importer/linear"
	"pmapp/internal/importer/trello"
	"pmapp/internal/intake"
	"pmapp/internal/items"
	"pmapp/internal/mail"
	"pmapp/internal/mcpserver"
	"pmapp/internal/members"
	"pmapp/internal/modules"
	"pmapp/internal/notify"
	"pmapp/internal/openapi"
	"pmapp/internal/pages"
	"pmapp/internal/projects"
	"pmapp/internal/realtime"
	"pmapp/internal/relations"
	"pmapp/internal/requester"
	"pmapp/internal/search"
	"pmapp/internal/stakeholders"
	"pmapp/internal/statuses"
	"pmapp/internal/storage"
	"pmapp/internal/taskshare"
	"pmapp/internal/views"
	"pmapp/internal/webhooks"
	"pmapp/internal/workflow"
)

// Deps carries the dependencies handlers need. It grows as later tasks add packages.
type Deps struct {
	Pool           *pgxpool.Pool
	BaseURL        string
	CookieSecure   bool
	TrustedProxies []netip.Prefix
	Mail           *mail.Renderer       // nil: a renderer with the default app name is built
	Disconnector   members.Disconnector // nil: no-op; main wires collab.Fanout
	// SessionDisconnector closes one session's sockets on logout (nil: no-op).
	SessionDisconnector auth.SessionDisconnector
	Dispatcher          *events.Dispatcher   // nil: events are stored but not pushed; main wires it
	Broadcaster         projects.Broadcaster // nil: no-op; main wires the realtime hub
	Hub                 *realtime.Hub        // nil: GET /ws is not mounted
	ItemHooks           items.Hooks          // nil funcs are skipped; main wires notify. A nil OnRequesterEmailChanged gets Workflow's hook.
	Workflow            *workflow.Service    // nil: built from Mail, BaseURL and Dispatcher; main passes its single instance
	Notify              *notify.Service      // nil: built from Mail, BaseURL and Hub; main passes its single instance
	Now                 func() time.Time     // nil: time.Now; tests set the clock the snooze date and the ended-cycle rule read
	// Store keeps attachment blobs (UPLOAD_DIR). nil (a nil interface, not a
	// typed nil) disables attachments: uploads answer 503 uploads_disabled.
	Store storage.Store
	// ViewsPublisher receives the personal saved-view frames
	// (views_changed); nil uses Hub (none without a hub). Tests set a fake.
	ViewsPublisher views.UserPublisher
	// Tokens resolves personal API tokens (Bearer). nil: apitokens.NewStore(Pool),
	// whose last-use writes then stay queued (main passes the store whose
	// RunUsage runs in its workers).
	Tokens auth.TokenLookup
	// WebhookGuard checks webhook URLs (nil: a guard without an allowlist);
	// WebhookNotifier reloads after a webhook change (nil: none);
	// WebhookWorker sends pings (nil: they answer 429). main wires all three.
	WebhookGuard    *webhooks.Guard
	WebhookNotifier *webhooks.Notifier
	WebhookWorker   *webhooks.Worker
	// Collab enables collaborative page editing (collab tokens); the zero
	// value keeps pages in read mode (G50).
	Collab pages.CollabConfig
}

func New(deps Deps) http.Handler {
	r := chi.NewRouter()
	r.NotFound(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusNotFound, Code: "not_found", Message: "Tidak ditemukan"})
	})
	r.MethodNotAllowed(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusMethodNotAllowed, Code: "method_not_allowed", Message: "Metode tidak diizinkan"})
	})
	// The one Sessions instance every handler gets: the token route table is
	// set on it before any Mount (3c F-8), so RequireUser everywhere enforces it.
	sessions := auth.NewSessions(deps.Pool).SetCookieSecure(deps.CookieSecure).
		WithTokenPolicy(auth.NewTokenPolicy(TokenRoutes))
	tokens := deps.Tokens
	if tokens == nil {
		tokens = apitokens.NewStore(deps.Pool)
	}
	authH := auth.NewHandlers(deps.Pool, sessions, deps.TrustedProxies).WithSessionDisconnector(deps.SessionDisconnector)
	renderer := deps.Mail
	if renderer == nil {
		renderer = mail.NewRenderer("Flow", deps.BaseURL)
	}
	membersH := members.NewHandlers(deps.Pool, sessions, renderer, deps.Disconnector, deps.BaseURL, deps.TrustedProxies).
		WithWebhooksChanged(deps.WebhookNotifier.RefreshSoon) // nil-safe
	projectsH := projects.NewHandlers(deps.Pool, sessions, deps.Dispatcher, deps.Broadcaster).
		WithLoaders(projects.Loaders{Items: items.LoadProjectAny, Intake: items.LoadProjectIntakeAny, Relations: relations.LoadProjectAny,
			Cycles: cycles.LoadProjectAny, Modules: modules.LoadProjectAny, Views: views.LoadProjectAny, Pages: pages.LoadProjectAny})
	notifySvc := deps.Notify
	if notifySvc == nil {
		var pub notify.UserPublisher // stays a nil interface without a hub
		if deps.Hub != nil {
			pub = deps.Hub
		}
		notifySvc = notify.New(pub, renderer, deps.BaseURL)
	}
	wf := deps.Workflow
	if wf == nil {
		wf = workflow.New(renderer, deps.BaseURL, deps.Dispatcher)
		wf.SetNotifier(notifySvc) // a Workflow passed in is wired by its owner
	}
	hooks := deps.ItemHooks
	if hooks.OnAssigned == nil {
		hooks.OnAssigned = func(ctx context.Context, tx pgx.Tx, item items.DTO, userIDs []uuid.UUID, actor items.Actor) error {
			return notifySvc.Create(ctx, tx, notify.Input{UserIDs: userIDs, ItemID: item.ID, Kind: notify.KindAssigned, Actor: actor})
		}
	}
	if hooks.OnRequesterEmailChanged == nil {
		hooks.OnRequesterEmailChanged = wf.OnRequesterEmailChanged
	}
	// A deleted item (an intake request too) takes its relations in the same
	// tx, without events; the clients drop them on item.deleted/intake.deleted.
	// Its module memberships go too (final review M7), likewise silent.
	hooks.OnDelete = append(hooks.OnDelete[:len(hooks.OnDelete):len(hooks.OnDelete)],
		func(ctx context.Context, tx pgx.Tx, item items.DTO) error {
			return relations.DeleteForItem(ctx, dbq.New(tx), item.ID)
		},
		func(ctx context.Context, tx pgx.Tx, item items.DTO) error {
			return modules.DeleteForItem(ctx, dbq.New(tx), item.ID)
		})
	hooks.OnDelete = slices.Concat(hooks.OnDelete, []func(context.Context, pgx.Tx, items.DTO) error{attachments.DeleteForItem})
	itemsH := items.NewHandlers(deps.Pool, sessions, deps.Dispatcher, hooks).WithCommentLoader(comments.ListAny)
	commentsSvc := comments.NewService(notifySvc, wf)
	commentsH := comments.NewHandlers(deps.Pool, sessions, commentsSvc, deps.Dispatcher)
	notifyH := notify.NewHandlers(deps.Pool, sessions)
	archiveH := archive.NewHandlers(deps.Pool, sessions, deps.Dispatcher)
	workflowH := workflow.NewHandlers(deps.Pool, sessions, wf)
	intakeH := intake.NewHandlers(deps.Pool, sessions, wf, commentsSvc, deps.Dispatcher)
	cyclesH := cycles.NewHandlers(deps.Pool, sessions, deps.Dispatcher)
	tokensH := apitokens.NewHandlers(deps.Pool, sessions, renderer, deps.TrustedProxies)
	analyticsH := analytics.NewHandlers(deps.Pool, sessions)
	if deps.Now != nil {
		intakeH.WithClock(deps.Now)
		itemsH.WithClock(deps.Now)
		cyclesH.WithClock(deps.Now)
		tokensH.WithClock(deps.Now)
		analyticsH.WithClock(deps.Now)
	}
	viewsPub := deps.ViewsPublisher
	if viewsPub == nil && deps.Hub != nil {
		viewsPub = deps.Hub
	}
	attachmentsH := attachments.NewHandlers(deps.Pool, sessions, deps.Store, deps.Dispatcher)
	requesterH := requester.NewHandlers(deps.Pool, requester.NewService(wf, notifySvc, renderer.AppName()), deps.Dispatcher, deps.TrustedProxies)
	if deps.Hub != nil {
		// Outside /api: the handler checks Origin itself, before the upgrade.
		r.Method(http.MethodGet, "/ws", realtime.Handler(deps.Hub, sessions, deps.Pool, deps.BaseURL))
	}
	// One gate for both token doors, /api and /mcp: shared rate limits.
	gate := auth.NewTokenGate(tokens, deps.TrustedProxies)
	// The MCP endpoint (outside /api): tokens only; it serves its tools by
	// calling the /api routes of MCPRoutes on this router.
	r.Handle("/mcp", mcpserver.New(gate, r, deps.BaseURL, auth.NewTokenPolicy(MCPRoutes), projects.SystemID))
	r.Route("/api", func(r chi.Router) {
		// The principal (spec §5.8.2): a Bearer token, checked and bound to
		// TokenRoutes, or else exactly the old rule — every mutating /api
		// request must come from BASE_URL, and the session cookie is read by
		// RequireUser. Later routes mount here and inherit it.
		// requester.Headers first: the public page's no-referrer/no-store
		// headers must be on its 403s too.
		r.Use(requester.Headers, pages.ShareHeaders, gate.Principal(deps.BaseURL))
		r.With(auth.NoToken).Get("/healthz", func(w http.ResponseWriter, _ *http.Request) {
			httpx.WriteJSON(w, http.StatusOK, map[string]bool{"ok": true})
		})
		authH.Mount(r)
		membersH.Mount(r)
		tokensH.Mount(r) // token management: session only, not in TokenRoutes
		projectsH.Mount(r)
		itemsH.Mount(r)
		// A task's public link: session only, not in TokenRoutes or MCPRoutes.
		taskshare.NewHandlers(deps.Pool, sessions, deps.Dispatcher, deps.BaseURL).Mount(r)
		workflowH.Mount(r)
		commentsH.Mount(r)
		notifyH.Mount(r)
		archiveH.Mount(r)
		intakeH.Mount(r)
		search.NewHandlers(deps.Pool, sessions).Mount(r)
		statuses.NewHandlers(deps.Pool, sessions, wf, deps.Dispatcher).Mount(r)
		relations.NewHandlers(deps.Pool, sessions, deps.Dispatcher).Mount(r)
		cyclesH.Mount(r)
		analyticsH.Mount(r)
		modules.NewHandlers(deps.Pool, sessions, deps.Dispatcher).Mount(r)
		pages.NewHandlers(deps.Pool, sessions, deps.Dispatcher).WithCollab(deps.Collab).WithBaseURL(deps.BaseURL).Mount(r)
		views.NewHandlers(deps.Pool, sessions, deps.Dispatcher, viewsPub).Mount(r)
		attachmentsH.Mount(r)
		// The requester picker's list: session only, not in TokenRoutes.
		stakeholders.NewHandlers(deps.Pool, sessions).Mount(r)
		trello.NewHandlers(deps.Pool, sessions, deps.Dispatcher).Mount(r)
		// The audit viewer: admin and session only, in no token table.
		auditH := auditview.NewHandlers(deps.Pool, sessions)
		if deps.Now != nil {
			auditH.WithClock(deps.Now)
		}
		auditH.Mount(r)
		// Webhook management: session only, not in TokenRoutes.
		webhooks.NewHandlers(deps.Pool, sessions, renderer, deps.WebhookGuard, deps.WebhookNotifier, deps.WebhookWorker).Mount(r)
		csvimport.NewHandlers(deps.Pool, sessions, deps.Dispatcher,
			csvimport.Source{Name: csvimport.SourceJira, Parse: jira.Parse, ErrNot: jira.ErrNotJira,
				NotCode: "not_jira_csv", NotMessage: jira.MsgNotJira},
			csvimport.Source{Name: csvimport.SourceLinear, Parse: linear.Parse, ErrNot: linear.ErrNotLinear,
				NotCode: "not_linear_csv", NotMessage: linear.MsgNotLinear},
		).Mount(r)
		openapi.Mount(r, auth.RequireUser(sessions), renderer.AppName())
		requesterH.Mount(r) // public: no session
		// Public links (no session): pages, and tasks with their files.
		taskPublic := taskshare.NewPublic(deps.Pool, deps.Store, deps.BaseURL, deps.TrustedProxies)
		pages.NewShareHandlers(deps.Pool, deps.TrustedProxies).WithOtherLinks(taskPublic).Mount(r)
		taskPublic.Mount(r)
	})
	return r
}
