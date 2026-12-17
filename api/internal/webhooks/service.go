package webhooks

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/access"
	"pmapp/internal/audit"
	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/mail"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
)

// MaxPerProject is how many webhooks one project may have (spec §5.9.1).
const MaxPerProject = 10

const (
	maxDescription = 200 // characters, webhooks_description_check
	secretPrefix   = "whsec_"

	// maxPending caps WebhookDTO.Pending.
	maxPending = 1000
)

// Every value a CHECK of migration 0031 looks at is validated here before it
// is written: Postgres logs the whole failing row, the secret included, when
// a CHECK refuses it.

func errWebhookNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "webhook_not_found", Message: "Webhook tidak ditemukan."}
}

func errTooMany() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "too_many_webhooks", Message: "Maksimal 10 webhook per proyek."}
}

func errEventTypes() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_event_types", Message: "Pilih event dari daftar yang tersedia."}
}

func errDescription() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_description", Message: "Keterangan maksimal 200 karakter, satu baris."}
}

func errState() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_state", Message: "Keadaan webhook tidak valid."}
}

func errResumeFrom() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_resume_from", Message: "Pilih kirim event yang tertunda atau mulai dari sekarang."}
}

// errOwnerLost refuses to reactivate a webhook under an owner who is
// deactivated or no longer sees the project: resume with take_over instead.
func errOwnerLost() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "webhook_owner_lost",
		Message: "Pemilik webhook tidak lagi punya akses ke proyek ini. Ambil alih webhook untuk melanjutkan."}
}

// errUnauthenticated is the 401 of auth.RequireUser.
func errUnauthenticated() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnauthorized, Code: "unauthenticated", Message: "Silakan masuk terlebih dahulu"}
}

func errForbidden() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Anda tidak punya akses"}
}

// NewSecret returns a new signing secret: whsec_ and the 43 base64url
// characters of 32 random bytes.
func NewSecret() string {
	b := make([]byte, 32)
	_, _ = rand.Read(b) // never fails (crypto/rand)
	return secretPrefix + base64.RawURLEncoding.EncodeToString(b)
}

// cleanDescription trims s; an empty one is nil. It is a one-line label: at
// most 200 characters, none that httpx.BadLabelRune refuses (Postgres would
// reject a NUL, and log it).
func cleanDescription(s *string) (*string, *httpx.Error) {
	if s == nil {
		return nil, nil
	}
	d := strings.TrimSpace(*s)
	if utf8.RuneCountInString(d) > maxDescription ||
		strings.ContainsFunc(d, httpx.BadLabelRune) {
		return nil, errDescription()
	}
	if d == "" {
		return nil, nil
	}
	return &d, nil
}

// requireAdmin is the check of mutation.RequireAdminProject without its lock,
// for reads and for what must happen before a transaction: token refused,
// 404 when hidden or missing, then 403 for a non-admin.
func requireAdmin(ctx context.Context, q *dbq.Queries, user auth.User, projectID uuid.UUID) *httpx.Error {
	if user.Token != nil {
		return auth.TokenNotAllowed("")
	}
	if e := access.Check(ctx, q, user, projectID); e != nil {
		return e
	}
	if projectID == projects.SystemID {
		return mutation.ErrSystemProject() // no webhooks on the general pages
	}
	if user.Role != "admin" {
		return errForbidden()
	}
	return nil
}

// hide turns the 404 of a hidden project into webhook_not_found, so a webhook
// of a private project reads like an unknown one.
func hide(err error) error {
	var e *httpx.Error
	if errors.As(err, &e) && e.Status == http.StatusNotFound {
		return errWebhookNotFound()
	}
	return err
}

// readable resolves a webhook for a read: its project and URL.
func readable(ctx context.Context, q *dbq.Queries, user auth.User, id uuid.UUID) (dbq.GetWebhookProjectRow, error) {
	row, err := q.GetWebhookProject(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return row, errWebhookNotFound()
	}
	if err != nil {
		return row, err
	}
	if e := requireAdmin(ctx, q, user, row.ProjectID); e != nil {
		return row, hide(e)
	}
	return row, nil
}

// logHook writes the audit row of a change of webhook id. data carries the host
// of its URL, never the URL (it may hold a token in its path or query) or the secret.
func logHook(ctx context.Context, tx pgx.Tx, c caller, action string, projectID, id uuid.UUID, rawURL string, extra map[string]any) error {
	data := map[string]any{"name": hostOf(rawURL)}
	for k, v := range extra {
		data[k] = v
	}
	return audit.Log(ctx, tx, audit.Event{Action: action, ActorID: c.user.ID, TargetType: "webhook", TargetID: id, ProjectID: projectID, Data: data})
}

func hostOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return u.Hostname()
}

// caller is who changes a webhook: the user RequireUser resolved and the
// hash of the session the request came with.
type caller struct {
	user        auth.User
	sessionHash []byte
}

// authorize is the prologue of every change: the project lock and admin check
// (mutation.RequireAdminProject), then a share lock on the caller's users row
// and a fresh look at their session. A password reset or a deactivation
// updates that row, deletes the sessions and pauses or stops the user's
// webhooks; it either waits for this transaction and sees its result, or is
// committed and this request ends with 401 instead of slipping past it.
func authorize(ctx context.Context, tx pgx.Tx, c caller, projectID uuid.UUID) error {
	if e := mutation.RequireAdminProject(ctx, tx, c.user, projectID); e != nil {
		return e
	}
	q := dbq.New(tx)
	if err := q.LockWebhookCaller(ctx, c.user.ID); err != nil {
		return err
	}
	s, err := q.GetSessionUser(ctx, c.sessionHash) // its own statement: a snapshot taken after the lock
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && s.UserID != c.user.ID) {
		return errUnauthenticated()
	}
	if err != nil {
		return err
	}
	if s.Role != "admin" {
		return errForbidden()
	}
	return nil
}

// lock authorises a change of one webhook, then locks its row. It returns the
// project (immutable, so reading it before the lock is safe) and the row.
func lock(ctx context.Context, tx pgx.Tx, c caller, id uuid.UUID) (uuid.UUID, dbq.LockWebhookRow, error) {
	q := dbq.New(tx)
	row, err := q.GetWebhookProject(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, dbq.LockWebhookRow{}, errWebhookNotFound()
	}
	if err != nil {
		return uuid.Nil, dbq.LockWebhookRow{}, err
	}
	if err := authorize(ctx, tx, c, row.ProjectID); err != nil {
		return uuid.Nil, dbq.LockWebhookRow{}, hide(err)
	}
	cur, err := q.LockWebhook(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) { // deleted while we waited
		return uuid.Nil, cur, errWebhookNotFound()
	}
	return row.ProjectID, cur, err
}

// list reads a project's webhooks, or only id, with Pending still 0.
func list(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, id *uuid.UUID) ([]WebhookDTO, error) {
	rows, err := q.ListWebhooks(ctx, dbq.ListWebhooksParams{ProjectID: projectID, ID: id})
	if err != nil {
		return nil, err
	}
	out := make([]WebhookDTO, len(rows))
	for i, r := range rows {
		out[i] = toDTO(r)
	}
	return out, nil
}

// pendingOf counts the waiting events of a project's webhooks, or only of id,
// up to maxPending each. It may read a long stretch of the event log: call it
// outside any transaction that holds the project lock.
func pendingOf(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, id *uuid.UUID) (map[uuid.UUID]int64, error) {
	rows, err := q.ListWebhookPending(ctx, dbq.ListWebhookPendingParams{V1Types: EventTypesV1, MaxCount: maxPending, ProjectID: projectID, ID: id})
	if err != nil {
		return nil, err
	}
	out := make(map[uuid.UUID]int64, len(rows))
	for _, r := range rows {
		out[r.ID] = r.N
	}
	return out, nil
}

// load reads one webhook with Pending 0.
func load(ctx context.Context, q *dbq.Queries, projectID, id uuid.UUID) (WebhookDTO, error) {
	l, err := list(ctx, q, projectID, &id)
	if err != nil {
		return WebhookDTO{}, err
	}
	if len(l) == 0 {
		return WebhookDTO{}, errWebhookNotFound()
	}
	return l[0], nil
}

// createInput is a validated creation request.
type createInput struct {
	url         string // passed Guard.ValidateURL
	description *string
	eventTypes  []string // nil: every type
}

// create stores a webhook owned by the caller, whose cursor starts at the
// project's current seq, and returns its secret. The limit is counted under
// the project lock.
func create(ctx context.Context, tx pgx.Tx, r *mail.Renderer, c caller, projectID uuid.UUID, in createInput) (WebhookDTO, string, error) {
	if err := authorize(ctx, tx, c, projectID); err != nil {
		return WebhookDTO{}, "", err
	}
	q := dbq.New(tx)
	n, err := q.CountProjectWebhooks(ctx, projectID)
	if err != nil {
		return WebhookDTO{}, "", err
	}
	if n >= MaxPerProject {
		return WebhookDTO{}, "", errTooMany()
	}
	id, err := uuid.NewV7()
	if err != nil {
		return WebhookDTO{}, "", err
	}
	secret := NewSecret()
	if err := q.InsertWebhook(ctx, dbq.InsertWebhookParams{ID: id, ProjectID: projectID, OwnerUserID: c.user.ID,
		Url: in.url, Description: in.description, Secret: secret, EventTypes: in.eventTypes}); err != nil {
		return WebhookDTO{}, "", err
	}
	if err := logHook(ctx, tx, c, "webhook.created", projectID, id, in.url, nil); err != nil {
		return WebhookDTO{}, "", err
	}
	if err := sendNotice(ctx, q, tx, r, c, projectID, nil, mail.WebhookCreated, in.url); err != nil {
		return WebhookDTO{}, "", err
	}
	dto, err := load(ctx, q, projectID, id)
	return dto, secret, err
}

// patch is a validated change; nil and unset fields stay as they are.
type patch struct {
	url            *string // passed Guard.ValidateURL; the caller becomes the owner
	setDescription bool
	description    *string
	setEventTypes  bool
	eventTypes     []string
	state          string // "", stateActive or statePaused
}

func update(ctx context.Context, tx pgx.Tx, r *mail.Renderer, c caller, id uuid.UUID, p patch) (WebhookDTO, error) {
	projectID, cur, err := lock(ctx, tx, c, id)
	if err != nil {
		return WebhookDTO{}, err
	}
	q := dbq.New(tx)
	if p.url != nil || p.setDescription || p.setEventTypes {
		if err := q.UpdateWebhookConfig(ctx, dbq.UpdateWebhookConfigParams{ID: id, Url: p.url, Caller: c.user.ID,
			SetDescription: p.setDescription, Description: p.description,
			SetEventTypes: p.setEventTypes, EventTypes: p.eventTypes}); err != nil {
			return WebhookDTO{}, err
		}
	}
	if p.url != nil || p.setDescription || p.setEventTypes {
		var fields []string
		if p.url != nil {
			fields = append(fields, "url")
		}
		if p.setDescription {
			fields = append(fields, "description")
		}
		if p.setEventTypes {
			fields = append(fields, "event_types")
		}
		host := cur.Url
		if p.url != nil {
			host = *p.url
		}
		if err := logHook(ctx, tx, c, "webhook.updated", projectID, id, host, map[string]any{"fields": fields}); err != nil {
			return WebhookDTO{}, err
		}
	}
	owner := cur.OwnerUserID
	if p.url != nil {
		owner = c.user.ID
		if err := sendNotice(ctx, q, tx, r, c, projectID, &cur.OwnerUserID, mail.WebhookURLChanged, *p.url); err != nil {
			return WebhookDTO{}, err
		}
	}
	switch {
	case p.state == "" || p.state == cur.State: // keeps the reason of an existing pause
	case p.state == statePaused:
		if err = q.PauseWebhook(ctx, id); err == nil {
			err = logHook(ctx, tx, c, "webhook.paused", projectID, id, cur.Url, nil)
		}
	default:
		if err = resume(ctx, q, projectID, id, owner, nil, false); err == nil {
			err = logHook(ctx, tx, c, "webhook.resumed", projectID, id, cur.Url, nil)
		}
	}
	if err != nil {
		return WebhookDTO{}, err
	}
	return load(ctx, q, projectID, id)
}

// resumeFrom serves the resume endpoint: active again, from the cursor or
// from now, with the caller as the new owner when takeOver.
func resumeFrom(ctx context.Context, tx pgx.Tx, r *mail.Renderer, c caller, id uuid.UUID, fromNow, takeOver bool) (WebhookDTO, error) {
	projectID, cur, err := lock(ctx, tx, c, id)
	if err != nil {
		return WebhookDTO{}, err
	}
	owner, newOwner := cur.OwnerUserID, (*uuid.UUID)(nil)
	if takeOver {
		owner, newOwner = c.user.ID, &c.user.ID
	}
	q := dbq.New(tx)
	if err := resume(ctx, q, projectID, id, owner, newOwner, fromNow); err != nil {
		return WebhookDTO{}, err
	}
	if err := logHook(ctx, tx, c, "webhook.resumed", projectID, id, cur.Url, nil); err != nil {
		return WebhookDTO{}, err
	}
	if takeOver && cur.OwnerUserID != c.user.ID {
		if err := sendNotice(ctx, q, tx, r, c, projectID, &cur.OwnerUserID, mail.WebhookTakenOver, cur.Url); err != nil {
			return WebhookDTO{}, err
		}
	}
	return load(ctx, q, projectID, id)
}

// resume activates the webhook if its owner after the change (owner) is
// active and can see the project; 409 webhook_owner_lost otherwise.
func resume(ctx context.Context, q *dbq.Queries, projectID, id, owner uuid.UUID, newOwner *uuid.UUID, fromNow bool) error {
	ok, err := q.WebhookOwnerEligible(ctx, dbq.WebhookOwnerEligibleParams{ProjectID: projectID, UserID: owner})
	if err != nil {
		return err
	}
	if !ok {
		return errOwnerLost()
	}
	return q.ResumeWebhook(ctx, dbq.ResumeWebhookParams{ID: id, NewOwner: newOwner, FromNow: fromNow})
}

// rotate gives the webhook a new secret. The old one keeps signing until the
// returned time, or stops at once (nil) when immediate.
func rotate(ctx context.Context, tx pgx.Tx, c caller, id uuid.UUID, immediate bool) (string, *time.Time, error) {
	projectID, cur, err := lock(ctx, tx, c, id)
	if err != nil {
		return "", nil, err
	}
	secret := NewSecret()
	until, err := dbq.New(tx).RotateWebhookSecret(ctx, dbq.RotateWebhookSecretParams{ID: id, NewSecret: secret, Immediate: immediate})
	if err != nil {
		return "", nil, err
	}
	if err := logHook(ctx, tx, c, "webhook.secret_rotated", projectID, id, cur.Url, map[string]any{"kind": map[bool]string{true: "segera", false: "bertahap"}[immediate]}); err != nil {
		return "", nil, err
	}
	return secret, timePtr(until), nil
}

func remove(ctx context.Context, tx pgx.Tx, c caller, id uuid.UUID) error {
	projectID, cur, err := lock(ctx, tx, c, id)
	if err != nil {
		return err
	}
	if _, err := dbq.New(tx).DeleteWebhook(ctx, id); err != nil {
		return err
	}
	return logHook(ctx, tx, c, "webhook.deleted", projectID, id, cur.Url, nil)
}

func deliveries(ctx context.Context, q *dbq.Queries, id uuid.UUID) ([]DeliveryDTO, error) {
	rows, err := q.ListWebhookDeliveries(ctx, id)
	if err != nil {
		return nil, err
	}
	out := make([]DeliveryDTO, len(rows))
	for i, r := range rows {
		out[i] = DeliveryDTO{ID: r.ID, DeliveryID: r.DeliveryID, Seq: r.Seq, EventType: r.EventType, Attempt: r.Attempt,
			Status: r.Status, ErrorKind: r.ErrorKind, Error: r.Error, DurationMs: r.DurationMs, At: r.At.Time}
	}
	return out, nil
}
