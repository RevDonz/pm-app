package webhooks

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/access"
	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/mutation"
)

// MaxPerProject is how many webhooks one project may have (spec §5.9.1).
const MaxPerProject = 10

const (
	maxDescription = 200 // characters, webhooks_description_check
	secretPrefix   = "whsec_"
)

// Every value a CHECK of migration 0029 looks at is validated here before it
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

// cleanDescription trims s; an empty one is nil. Control and line-breaking
// characters are refused: it is a one-line label, and Postgres rejects NUL.
func cleanDescription(s *string) (*string, *httpx.Error) {
	if s == nil {
		return nil, nil
	}
	d := strings.TrimSpace(*s)
	if utf8.RuneCountInString(d) > maxDescription ||
		strings.ContainsFunc(d, func(r rune) bool { return unicode.In(r, unicode.Cc, unicode.Zl, unicode.Zp) }) {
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
	if user.Role != "admin" {
		return errForbidden()
	}
	return nil
}

// hide turns the 404 of a hidden project into webhook_not_found, so a webhook
// of a private project reads like an unknown one.
func hide(e *httpx.Error) error {
	if e.Status == http.StatusNotFound {
		return errWebhookNotFound()
	}
	return e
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

// lock authorises a change of one webhook: the project lock and admin check
// (mutation.RequireAdminProject), then the webhook's row. It returns the
// project (immutable, so reading it before the lock is safe) and the row.
func lock(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID) (uuid.UUID, dbq.LockWebhookRow, error) {
	q := dbq.New(tx)
	row, err := q.GetWebhookProject(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, dbq.LockWebhookRow{}, errWebhookNotFound()
	}
	if err != nil {
		return uuid.Nil, dbq.LockWebhookRow{}, err
	}
	if e := mutation.RequireAdminProject(ctx, tx, user, row.ProjectID); e != nil {
		return uuid.Nil, dbq.LockWebhookRow{}, hide(e)
	}
	cur, err := q.LockWebhook(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) { // deleted while we waited
		return uuid.Nil, cur, errWebhookNotFound()
	}
	return row.ProjectID, cur, err
}

func list(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, id *uuid.UUID) ([]WebhookDTO, error) {
	rows, err := q.ListWebhooks(ctx, dbq.ListWebhooksParams{V1Types: EventTypesV1, ProjectID: projectID, ID: id})
	if err != nil {
		return nil, err
	}
	out := make([]WebhookDTO, len(rows))
	for i, r := range rows {
		out[i] = toDTO(r)
	}
	return out, nil
}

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
func create(ctx context.Context, tx pgx.Tx, user auth.User, projectID uuid.UUID, in createInput) (WebhookDTO, string, error) {
	if e := mutation.RequireAdminProject(ctx, tx, user, projectID); e != nil {
		return WebhookDTO{}, "", e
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
	if err := q.InsertWebhook(ctx, dbq.InsertWebhookParams{ID: id, ProjectID: projectID, OwnerUserID: user.ID,
		Url: in.url, Description: in.description, Secret: secret, EventTypes: in.eventTypes}); err != nil {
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

func update(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID, p patch) (WebhookDTO, error) {
	projectID, cur, err := lock(ctx, tx, user, id)
	if err != nil {
		return WebhookDTO{}, err
	}
	q := dbq.New(tx)
	if p.url != nil || p.setDescription || p.setEventTypes {
		if err := q.UpdateWebhookConfig(ctx, dbq.UpdateWebhookConfigParams{ID: id, Url: p.url, Caller: user.ID,
			SetDescription: p.setDescription, Description: p.description,
			SetEventTypes: p.setEventTypes, EventTypes: p.eventTypes}); err != nil {
			return WebhookDTO{}, err
		}
	}
	owner := cur.OwnerUserID
	if p.url != nil {
		owner = user.ID
	}
	switch {
	case p.state == "" || p.state == cur.State: // keeps the reason of an existing pause
	case p.state == statePaused:
		err = q.PauseWebhook(ctx, id)
	default:
		err = resume(ctx, q, projectID, id, owner, nil, false)
	}
	if err != nil {
		return WebhookDTO{}, err
	}
	return load(ctx, q, projectID, id)
}

// resumeFrom serves the resume endpoint: active again, from the cursor or
// from now, with the caller as the new owner when takeOver.
func resumeFrom(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID, fromNow, takeOver bool) (WebhookDTO, error) {
	projectID, cur, err := lock(ctx, tx, user, id)
	if err != nil {
		return WebhookDTO{}, err
	}
	owner, newOwner := cur.OwnerUserID, (*uuid.UUID)(nil)
	if takeOver {
		owner, newOwner = user.ID, &user.ID
	}
	q := dbq.New(tx)
	if err := resume(ctx, q, projectID, id, owner, newOwner, fromNow); err != nil {
		return WebhookDTO{}, err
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
func rotate(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID, immediate bool) (string, *time.Time, error) {
	if _, _, err := lock(ctx, tx, user, id); err != nil {
		return "", nil, err
	}
	secret := NewSecret()
	until, err := dbq.New(tx).RotateWebhookSecret(ctx, dbq.RotateWebhookSecretParams{ID: id, NewSecret: secret, Immediate: immediate})
	if err != nil {
		return "", nil, err
	}
	return secret, timePtr(until), nil
}

func remove(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID) error {
	if _, _, err := lock(ctx, tx, user, id); err != nil {
		return err
	}
	_, err := dbq.New(tx).DeleteWebhook(ctx, id)
	return err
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
