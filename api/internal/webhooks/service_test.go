package webhooks_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/server"
	"pmapp/internal/storage"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
	"pmapp/internal/webhooks"
)

const (
	hookURL  = "https://hooks.example.com/pm"
	hookHost = "hooks.example.com"
)

var secretRe = regexp.MustCompile(`^whsec_[A-Za-z0-9_-]{43}$`)

// hookEnv is an api whose webhook guard resolves names without DNS:
// *.example.com is public, db is the compose database, the rest is unknown.
type hookEnv struct {
	*apienv.Env
	notifier *webhooks.Notifier
}

func newHookEnv(t *testing.T) *hookEnv {
	t.Helper()
	e := &hookEnv{Env: apienv.New(t, "HOK", nil)}
	e.notifier = webhooks.NewNotifier(e.Pool)
	guard := webhooks.NewGuard(nil, false)
	guard.Lookup = func(_ context.Context, host string) ([]netip.Addr, error) {
		switch {
		case strings.HasSuffix(host, "example.com"):
			return []netip.Addr{netip.MustParseAddr("93.184.215.14")}, nil
		case host == "db":
			return []netip.Addr{netip.MustParseAddr("172.30.82.2")}, nil
		}
		return nil, errors.New("no such host")
	}
	store, err := storage.NewDiskStore(t.TempDir())
	require.NoError(t, err)
	e.H = server.New(server.Deps{Pool: e.Pool, Store: store, BaseURL: apienv.BaseURL, Workflow: e.WF,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
		WebhookGuard:   guard, WebhookNotifier: e.notifier,
		// Not running: it only takes pings.
		WebhookWorker: webhooks.NewWorker(e.Pool, guard, e.notifier, apienv.BaseURL, webhooks.DefaultWorkerConfig())})
	return e
}

func (e *hookEnv) listPath() string { return "/api/projects/" + e.P.ID.String() + "/webhooks" }

func path(id uuid.UUID, rest string) string { return "/api/webhooks/" + id.String() + rest }

// ok sends a request and decodes its answer, which must have the status.
func (e *hookEnv) ok(status int, method, p, body string, c *http.Cookie, dst any) *httptest.ResponseRecorder {
	e.T.Helper()
	rec := e.Do(method, p, body, c)
	require.Equal(e.T, status, rec.Code, "%s %s: %s", method, p, rec.Body.String())
	if dst != nil {
		require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), dst))
	}
	return rec
}

func (e *hookEnv) wantErr(rec *httptest.ResponseRecorder, status int, code, msg string) {
	e.T.Helper()
	assert.Equal(e.T, status, rec.Code, rec.Body.String())
	assert.Equal(e.T, apienv.APIErr{Code: code, Message: msg}, apienv.ErrOf(e.T, rec))
}

type one struct {
	Webhook webhooks.WebhookDTO `json:"webhook"`
	Secret  string              `json:"secret"`
}

func (e *hookEnv) hook(body string) one {
	e.T.Helper()
	var out one
	e.ok(http.StatusCreated, "POST", e.listPath(), body, e.C, &out)
	return out
}

func (e *hookEnv) defaultHook() one { e.T.Helper(); return e.hook(`{"url":"` + hookURL + `"}`) }

// rawHook inserts a webhook of owner in the state, past the API.
func (e *hookEnv) rawHook(owner uuid.UUID, state string) uuid.UUID {
	e.T.Helper()
	id := uuid.Must(uuid.NewV7())
	e.Exec(`INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		SELECT $1, id, $2, $3, 's', $4, event_seq FROM projects WHERE id = $5`, id, owner, hookURL, state, e.P.ID)
	return id
}

func (e *hookEnv) get(id uuid.UUID) webhooks.WebhookDTO {
	e.T.Helper()
	var out struct{ Webhooks []webhooks.WebhookDTO }
	e.ok(http.StatusOK, "GET", e.listPath(), "", e.C, &out)
	i := slices.IndexFunc(out.Webhooks, func(w webhooks.WebhookDTO) bool { return w.ID == id })
	require.GreaterOrEqual(e.T, i, 0)
	return out.Webhooks[i]
}

func (e *hookEnv) seq() (n int64) {
	e.T.Helper()
	require.NoError(e.T, e.Pool.QueryRow(e.T.Context(), `SELECT event_seq FROM projects WHERE id = $1`, e.P.ID).Scan(&n))
	return n
}

func (e *hookEnv) emit(typ, payload string) {
	e.T.Helper()
	require.NoError(e.T, db.WithTx(e.T.Context(), e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		_, err := events.Emit(ctx, tx, events.Event{ProjectID: e.P.ID, Type: typ, Payload: json.RawMessage(payload)})
		return err
	}))
}

// admin creates a second admin and returns the id and session.
func (e *hookEnv) admin(email, name string) (uuid.UUID, *http.Cookie) {
	e.T.Helper()
	return e.User(email, name, "admin"), e.Login(email)
}

func TestWebhookCRUDAsAdmin(t *testing.T) {
	e := newHookEnv(t)
	e.Create("sudah ada")
	rec := e.Do("POST", e.listPath(), `{"url":" `+hookURL+` ","description":" Bot tim ","event_types":["item.updated","item.created","item.updated"]}`, e.C)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	var got one
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	w := got.Webhook
	assert.Regexp(t, secretRe, got.Secret)
	assert.Equal(t, hookURL, w.URL)
	assert.Equal(t, "Bot tim", *w.Description)
	assert.Equal(t, []string{"item.created", "item.updated"}, w.EventTypes)
	assert.Equal(t, "active", w.State)
	assert.Equal(t, webhooks.OwnerDTO{ID: e.UID, Name: "Admin"}, w.Owner)
	assert.Positive(t, w.LastSeq)
	assert.Equal(t, e.seq(), w.LastSeq, "no history is sent")
	assert.Equal(t, w.ProjectSeq, w.LastSeq)
	assert.Zero(t, w.Pending)
	assert.False(t, w.Retrying)
	assert.Nil(t, w.Gap)

	// The exact keys of §5.9.8, and no secret outside create and rotate.
	rec = e.ok(http.StatusOK, "GET", e.listPath(), "", e.C, nil)
	assert.NotContains(t, rec.Body.String(), "whsec_")
	var raw struct{ Webhooks []map[string]any }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	require.Len(t, raw.Webhooks, 1)
	var keys []string
	for k := range raw.Webhooks[0] {
		keys = append(keys, k)
	}
	assert.ElementsMatch(t, []string{"id", "project_id", "url", "description", "event_types", "state", "paused_reason",
		"retrying", "owner", "last_seq", "project_seq", "pending", "last_status", "last_error", "last_delivered_at",
		"failing_since", "next_attempt_at", "attempt", "gap", "created_at"}, keys)

	// PATCH: pause, change fields, back to active; null means every type.
	var p one
	rec = e.ok(http.StatusOK, "PATCH", path(w.ID, ""), `{"state":"paused"}`, e.C, &p)
	assert.NotContains(t, rec.Body.String(), "whsec_")
	assert.Equal(t, "paused", p.Webhook.State)
	assert.Equal(t, "admin", *p.Webhook.PausedReason)
	e.ok(http.StatusOK, "PATCH", path(w.ID, ""), `{"state":"active","event_types":null,"description":""}`, e.C, &p)
	assert.Equal(t, "active", p.Webhook.State)
	assert.Nil(t, p.Webhook.PausedReason)
	assert.Nil(t, p.Webhook.EventTypes)
	assert.Nil(t, p.Webhook.Description)
	e.ok(http.StatusOK, "PATCH", path(w.ID, ""), `{}`, e.C, &p)
	assert.Equal(t, hookURL, p.Webhook.URL)

	// retrying is derived; the delivery log is newest first.
	e.Exec(`UPDATE webhooks SET attempt = 2, last_error = 'Waktu habis' WHERE id = $1`, w.ID)
	assert.True(t, e.get(w.ID).Retrying)
	e.Exec(`INSERT INTO webhook_deliveries (id, webhook_id, delivery_id, seq, event_type, attempt, status, error_kind, error, duration_ms, at)
		SELECT gen_random_uuid(), $1, 'd' || g, g, 'item.updated', 1, 500, 'http', 'HTTP 500', 12, now() + g * interval '1 second' FROM generate_series(1, 101) g`, w.ID)
	var dl struct{ Deliveries []webhooks.DeliveryDTO }
	e.ok(http.StatusOK, "GET", path(w.ID, "/deliveries"), "", e.C, &dl)
	require.Len(t, dl.Deliveries, 100)
	assert.Equal(t, "d101", dl.Deliveries[0].DeliveryID)
	assert.Equal(t, "http", *dl.Deliveries[0].ErrorKind)

	rec = e.Do("DELETE", path(w.ID, ""), "", e.C)
	assert.Equal(t, http.StatusNoContent, rec.Code)
	e.wantErr(e.Do("DELETE", path(w.ID, ""), "", e.C), http.StatusNotFound, "webhook_not_found", "Webhook tidak ditemukan.")
	assert.Equal(t, `{"webhooks":[]}`, strings.TrimSpace(e.Do("GET", e.listPath(), "", e.C).Body.String()))
}

// Every endpoint, with a body that would succeed.
func (e *hookEnv) endpoints(projectID, hook uuid.UUID) (byProject, byID [][3]string) {
	l := "/api/projects/" + projectID.String() + "/webhooks"
	return [][3]string{{"GET", l, ""}, {"POST", l, `{"url":"` + hookURL + `"}`}},
		[][3]string{
			{"PATCH", path(hook, ""), `{"url":"https://lain.example.com/x"}`},
			{"PATCH", path(hook, ""), `{"state":"paused"}`},
			{"POST", path(hook, "/resume"), `{"from":"now","take_over":true}`},
			{"POST", path(hook, "/rotate-secret"), `{}`},
			{"GET", path(hook, "/deliveries"), ""},
			{"POST", path(hook, "/ping"), ""},
			{"DELETE", path(hook, ""), ""},
		}
}

func TestWebhookPermissions(t *testing.T) {
	e := newHookEnv(t)
	id := e.defaultHook().Webhook.ID
	e.User("budi@x.test", "Budi", "member")
	budi := e.Login("budi@x.test")
	_, outsider := e.admin("b@x.test", "Admin B")
	priv := e.Project(e.C, "PRV", true)
	var hidden one
	e.ok(http.StatusCreated, "POST", "/api/projects/"+priv.ID.String()+"/webhooks", `{"url":"`+hookURL+`"}`, e.C, &hidden)

	// No row of any webhook changes on a refused request.
	state := func() (s string) {
		require.NoError(t, e.Pool.QueryRow(t.Context(), `SELECT string_agg(w::text, E'\n' ORDER BY id) FROM webhooks w`).Scan(&s))
		return s
	}
	before := state()

	byProject, byID := e.endpoints(e.P.ID, id)
	for _, r := range slices.Concat(byProject, byID) {
		e.wantErr(e.Do(r[0], r[1], r[2], budi), http.StatusForbidden, "forbidden", "Anda tidak punya akses")
	}
	tok := testutil.InsertAPIToken(t, e.Pool, e.UID, testutil.TokenOpts{})
	for _, r := range slices.Concat(byProject, byID) {
		e.wantErr(e.DoToken(r[0], r[1], r[2], tok), http.StatusForbidden, "token_not_allowed", "Endpoint ini tidak tersedia lewat token API.")
	}
	// A private project hides its webhooks from admins too, and a missing
	// project or webhook answers the same.
	byProject, byID = e.endpoints(priv.ID, hidden.Webhook.ID)
	noProject, noHook := e.endpoints(uuid.New(), uuid.New())
	for _, r := range slices.Concat(byProject, noProject) {
		e.wantErr(e.Do(r[0], r[1], r[2], outsider), http.StatusNotFound, "project_not_found", "Proyek tidak ditemukan")
	}
	for _, r := range slices.Concat(byID, noHook) {
		e.wantErr(e.Do(r[0], r[1], r[2], outsider), http.StatusNotFound, "webhook_not_found", "Webhook tidak ditemukan.")
	}
	e.wantErr(e.Do("DELETE", "/api/webhooks/x", "", e.C), http.StatusNotFound, "webhook_not_found", "Webhook tidak ditemukan.")
	assert.Equal(t, http.StatusUnauthorized, e.Do("GET", e.listPath(), "", nil).Code)
	assert.Equal(t, before, state())
}

func TestWebhookLimitTen(t *testing.T) {
	e := newHookEnv(t)
	for range webhooks.MaxPerProject { // by SQL: creations are limited per minute
		e.rawHook(e.UID, "active")
	}
	rec := e.Do("POST", e.listPath(), `{"url":"`+hookURL+`"}`, e.C)
	e.wantErr(rec, http.StatusConflict, "too_many_webhooks", "Maksimal 10 webhook per proyek.")

	// Concurrent creations cannot pass it together: the count runs under the
	// project lock.
	e.Exec(`DELETE FROM webhooks WHERE id = (SELECT min(id::text)::uuid FROM webhooks)`)
	codes := make(chan int, 5)
	for range cap(codes) {
		go func() { codes <- e.Do("POST", e.listPath(), `{"url":"`+hookURL+`"}`, e.C).Code }()
	}
	created := 0
	for range cap(codes) {
		if <-codes == http.StatusCreated {
			created++
		}
	}
	assert.Equal(t, 1, created)
	assert.Equal(t, 10, e.Count(`SELECT count(*) FROM webhooks`))
}

const msgRejected = "URL webhook tidak bisa dipakai. Gunakan alamat https:// publik yang bisa dijangkau, atau minta admin server mengizinkannya lewat WEBHOOK_ALLOW_HOSTS."

func TestWebhookURLValidation(t *testing.T) {
	e := newHookEnv(t)
	id := e.defaultHook().Webhook.ID
	long := hookURL + "/" + strings.Repeat("a", 2048)
	for _, send := range []func(u string) *httptest.ResponseRecorder{
		func(u string) *httptest.ResponseRecorder { return e.Do("POST", e.listPath(), `{"url":"`+u+`"}`, e.C) },
		func(u string) *httptest.ResponseRecorder { return e.Do("PATCH", path(id, ""), `{"url":"`+u+`"}`, e.C) },
	} {
		for _, u := range []string{"http://example.com", "", long} {
			e.wantErr(send(u), http.StatusUnprocessableEntity, "invalid_webhook_url", "URL harus diawali https://.")
		}
		for _, u := range []string{"https://db", "https://tidak-ada.test"} {
			e.wantErr(send(u), http.StatusUnprocessableEntity, "webhook_url_rejected", msgRejected)
		}
	}
	e.wantErr(e.Do("PATCH", path(id, ""), `{"url":null}`, e.C), http.StatusUnprocessableEntity, "invalid_webhook_url", "URL harus diawali https://.")
	assert.Equal(t, hookURL, e.get(id).URL)
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM webhooks`))
}

// Everything a CHECK of 0031 looks at is refused before the database sees it.
func TestWebhookFieldValidation(t *testing.T) {
	e := newHookEnv(t)
	id := e.defaultHook().Webhook.ID
	for _, d := range []string{strings.Repeat("é", 201), `a\u0000b`, `a\nb`, `a\u202eb`, `a\u200bb`, `a\u2028b`} {
		for _, rec := range []*httptest.ResponseRecorder{
			e.Do("POST", e.listPath(), `{"url":"`+hookURL+`","description":"`+d+`"}`, e.C),
			e.Do("PATCH", path(id, ""), `{"description":"`+d+`"}`, e.C),
		} {
			assert.Equal(t, http.StatusUnprocessableEntity, rec.Code)
			assert.Equal(t, "invalid_description", apienv.ErrOf(t, rec).Code)
		}
	}
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"description":"`+strings.Repeat("é", 200)+`"}`, e.C, nil)
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"description":"tim `+"\U0001F468\u200d\U0001F4BB"+`"}`, e.C, nil) // ZWJ stays, for emoji
	for _, s := range []string{`"failing"`, `"owner_lost"`, `"x"`, `null`} {
		rec := e.Do("PATCH", path(id, ""), `{"state":`+s+`}`, e.C)
		assert.Equal(t, http.StatusUnprocessableEntity, rec.Code, s)
		assert.Equal(t, "invalid_state", apienv.ErrOf(t, rec).Code)
	}
	for _, b := range []string{`{}`, `{"from":"x"}`} {
		rec := e.Do("POST", path(id, "/resume"), b, e.C)
		assert.Equal(t, http.StatusUnprocessableEntity, rec.Code, b)
		assert.Equal(t, "invalid_resume_from", apienv.ErrOf(t, rec).Code)
	}
}

func TestEventTypesValidation(t *testing.T) {
	e := newHookEnv(t)
	id := e.defaultHook().Webhook.ID
	const msg = "Pilih event dari daftar yang tersedia."
	for _, types := range []string{`["item.created","activity.created"]`, `["webhook.ping"]`, `["intake.created"]`, `[]`} {
		e.wantErr(e.Do("POST", e.listPath(), `{"url":"`+hookURL+`","event_types":`+types+`}`, e.C),
			http.StatusUnprocessableEntity, "invalid_event_types", msg)
		e.wantErr(e.Do("PATCH", path(id, ""), `{"event_types":`+types+`}`, e.C),
			http.StatusUnprocessableEntity, "invalid_event_types", msg)
	}
	// The table of §5.9.7, all of it.
	assert.ElementsMatch(t, []string{
		"item.created", "item.updated", "item.deleted", "comment.created", "comment.updated", "comment.deleted",
		"relation.created", "relation.deleted", "attachment.created", "attachment.deleted", "status.updated",
		"label.created", "label.updated", "label.deleted", "cycle.created", "cycle.updated", "cycle.deleted",
		"module.created", "module.updated", "module.deleted", "page.created", "page.restored", "page.updated", "page.deleted",
		"project.updated", "project.resync"}, webhooks.EventTypesV1)
	all, _ := json.Marshal(webhooks.EventTypesV1)
	var p one
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"event_types":`+string(all)+`}`, e.C, &p)
	assert.Equal(t, webhooks.EventTypesV1, p.Webhook.EventTypes)
}

func TestChangingURLMakesCallerOwner(t *testing.T) {
	e := newHookEnv(t)
	id := e.defaultHook().Webhook.ID
	bID, b := e.admin("b@x.test", "Admin B")
	var p one
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"description":"Bot"}`, b, &p)
	assert.Equal(t, e.UID, p.Webhook.Owner.ID, "a description keeps the owner")
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"url":"`+hookURL+`","description":"Bot 2"}`, b, &p)
	assert.Equal(t, e.UID, p.Webhook.Owner.ID, "the same url is no change")
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"url":"https://baru.example.com/x"}`, b, &p)
	assert.Equal(t, webhooks.OwnerDTO{ID: bID, Name: "Admin B"}, p.Webhook.Owner)
	assert.Equal(t, "https://baru.example.com/x", p.Webhook.URL)
}

func TestResumeFromNowRecordsSkippedGap(t *testing.T) {
	e := newHookEnv(t)
	id := e.defaultHook().Webhook.ID
	old := e.get(id).LastSeq
	for range 5 {
		e.emit(events.ItemUpdated, `{}`)
	}
	e.Exec(`UPDATE webhooks SET state = 'failing', attempt = 7, next_attempt_at = now(), failing_since = now() WHERE id = $1`, id)
	assert.EqualValues(t, 5, e.get(id).Pending)

	// From the cursor: clean retry state, nothing skipped.
	var p one
	e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"cursor"}`, e.C, &p)
	w := p.Webhook
	assert.Equal(t, "active", w.State)
	assert.Zero(t, w.Attempt)
	assert.Nil(t, w.NextAttemptAt)
	assert.Nil(t, w.FailingSince)
	assert.Equal(t, old, w.LastSeq)
	assert.Nil(t, w.Gap)

	notified := func() (b bool) {
		require.NoError(t, e.Pool.QueryRow(t.Context(), `SELECT gap_notified FROM webhooks WHERE id = $1`, id).Scan(&b))
		return b
	}
	assert.True(t, notified())
	e.Exec(`UPDATE webhooks SET state = 'paused', paused_reason = 'gone' WHERE id = $1`, id)
	e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"now"}`, e.C, &p)
	w = p.Webhook
	assert.Equal(t, "active", w.State)
	assert.Nil(t, w.PausedReason)
	assert.Equal(t, e.seq(), w.LastSeq)
	assert.Zero(t, w.Pending)
	require.NotNil(t, w.Gap)
	assert.Equal(t, old+1, w.Gap.FromSeq)
	assert.Equal(t, e.seq(), w.Gap.ToSeq)
	assert.Equal(t, "skipped", w.Gap.Reason)
	require.NotNil(t, w.Gap.At)
	assert.WithinDuration(t, time.Now(), *w.Gap.At, time.Minute)
	assert.False(t, notified())

	// Nothing to skip: the gap stays. More to skip before the receiver was
	// told: one gap covers both. Told: the next gap starts at the cursor.
	prev := *w.Gap
	e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"now"}`, e.C, &p)
	assert.Equal(t, prev.ToSeq, p.Webhook.Gap.ToSeq)
	e.emit(events.ItemUpdated, `{}`)
	e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"now"}`, e.C, &p)
	assert.Equal(t, old+1, p.Webhook.Gap.FromSeq)
	assert.Equal(t, prev.ToSeq+1, p.Webhook.Gap.ToSeq)
	e.Exec(`UPDATE webhooks SET gap_notified = true WHERE id = $1`, id)
	e.emit(events.ItemUpdated, `{}`)
	e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"now"}`, e.C, &p)
	assert.Equal(t, prev.ToSeq+2, p.Webhook.Gap.FromSeq)
	assert.Equal(t, prev.ToSeq+2, p.Webhook.Gap.ToSeq)
}

// Extending a gap the receiver was not told about keeps why it began: a
// restore or a prune means more than an admin skipping events.
func TestResumeFromNowKeepsUnnotifiedGapReason(t *testing.T) {
	for _, tc := range []struct {
		reason, want string
		notified     bool
	}{
		{"restore", "restore", false},
		{"pruned", "pruned", false},
		{"skipped", "skipped", false},
		{"restore", "skipped", true},
	} {
		t.Run(fmt.Sprintf("%s notified=%v", tc.reason, tc.notified), func(t *testing.T) {
			e := newHookEnv(t)
			e.emit(events.ItemUpdated, `{}`)
			e.emit(events.ItemUpdated, `{}`)
			id := e.rawHook(e.UID, "paused")
			cursor := e.seq()
			e.Exec(`UPDATE webhooks SET gap_from_seq = 1, gap_to_seq = last_seq, gap_reason = $2, gap_at = now(), gap_notified = $3 WHERE id = $1`,
				id, tc.reason, tc.notified)
			e.emit(events.ItemUpdated, `{}`)
			var p one
			e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"now"}`, e.C, &p)
			require.NotNil(t, p.Webhook.Gap)
			assert.Equal(t, tc.want, p.Webhook.Gap.Reason)
			from := int64(1)
			if tc.notified {
				from = cursor + 1
			}
			assert.Equal(t, from, p.Webhook.Gap.FromSeq)
			assert.Equal(t, cursor+1, p.Webhook.Gap.ToSeq)
		})
	}
}

// PATCH state "active" resumes from the cursor, also from failing.
func TestPatchActiveFromFailing(t *testing.T) {
	e := newHookEnv(t)
	id := e.rawHook(e.UID, "failing")
	e.Exec(`UPDATE webhooks SET attempt = 9, next_attempt_at = now(), failing_since = now() WHERE id = $1`, id)
	e.emit(events.ItemUpdated, `{}`)
	var p one
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"state":"active"}`, e.C, &p)
	assert.Equal(t, "active", p.Webhook.State)
	assert.Zero(t, p.Webhook.Attempt)
	assert.Nil(t, p.Webhook.NextAttemptAt)
	assert.Nil(t, p.Webhook.FailingSince)
	assert.EqualValues(t, 1, p.Webhook.Pending)
	assert.Nil(t, p.Webhook.Gap)
}

// A corrected URL is tried at once, but only an active webhook forgets its
// failures: failing and paused keep them until resume.
func TestURLChangeResetsRetryOnlyWhenActive(t *testing.T) {
	e := newHookEnv(t)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); e.notifier.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	for _, state := range []string{"active", "failing", "paused"} {
		id := e.rawHook(e.UID, state)
		e.Exec(`UPDATE webhooks SET attempt = 4, next_attempt_at = now() + interval '2 hours', failing_since = now() WHERE id = $1`, id)
		var p one
		e.ok(http.StatusOK, "PATCH", path(id, ""), `{"description":"x"}`, e.C, &p)
		assert.EqualValues(t, 4, p.Webhook.Attempt, state)
		for len(e.notifier.Wake()) > 0 {
			<-e.notifier.Wake()
		}
		e.ok(http.StatusOK, "PATCH", path(id, ""), `{"url":"https://`+state+`.example.com/"}`, e.C, &p)
		assert.Equal(t, state, p.Webhook.State)
		if state != "active" {
			assert.EqualValues(t, 4, p.Webhook.Attempt, state)
			assert.NotNil(t, p.Webhook.NextAttemptAt, state)
			assert.NotNil(t, p.Webhook.FailingSince, state)
			continue
		}
		assert.Zero(t, p.Webhook.Attempt)
		assert.Nil(t, p.Webhook.NextAttemptAt)
		assert.Nil(t, p.Webhook.FailingSince)
		select {
		case <-e.notifier.Wake():
		case <-time.After(5 * time.Second):
			t.Fatal("the worker was not woken")
		}
	}
}

// A webhook never comes back to life under an owner who is deactivated or
// cannot see the project; taking it over, or giving it a new URL, can.
func TestResumeRefusesLostOwner(t *testing.T) {
	const msg = "Pemilik webhook tidak lagi punya akses ke proyek ini. Ambil alih webhook untuk melanjutkan."
	for name, lose := range map[string]string{
		"deactivated": `UPDATE users SET deactivated_at = now() WHERE id = $1`,
		"not a member": `WITH p AS (UPDATE projects SET is_private = true WHERE NOT is_system RETURNING id)
			DELETE FROM project_members WHERE user_id = $1`,
	} {
		t.Run(name, func(t *testing.T) {
			e := newHookEnv(t)
			bID, b := e.admin("b@x.test", "Admin B")
			e.Exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, e.P.ID, e.UID)
			var made one
			e.ok(http.StatusCreated, "POST", e.listPath(), `{"url":"`+hookURL+`"}`, b, &made)
			id := made.Webhook.ID
			require.Equal(t, bID, made.Webhook.Owner.ID)
			e.Exec(lose, bID)
			e.Exec(`UPDATE webhooks SET state = 'owner_lost' WHERE id = $1`, id)

			for _, r := range [][3]string{
				{"POST", path(id, "/resume"), `{"from":"cursor"}`},
				{"POST", path(id, "/resume"), `{"from":"now","take_over":false}`},
				{"PATCH", path(id, ""), `{"state":"active","description":"x"}`},
			} {
				e.wantErr(e.Do(r[0], r[1], r[2], e.C), http.StatusConflict, "webhook_owner_lost", msg)
			}
			w := e.get(id)
			assert.Equal(t, "owner_lost", w.State)
			assert.Nil(t, w.Description, "the refused PATCH changed nothing")
			assert.Equal(t, bID, w.Owner.ID)

			var p one
			e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"cursor","take_over":true}`, e.C, &p)
			assert.Equal(t, "active", p.Webhook.State)
			assert.Equal(t, e.UID, p.Webhook.Owner.ID)

			e.Exec(`UPDATE webhooks SET state = 'owner_lost', owner_user_id = $2 WHERE id = $1`, id, bID)
			e.ok(http.StatusOK, "PATCH", path(id, ""), `{"state":"active","url":"https://baru.example.com/"}`, e.C, &p)
			assert.Equal(t, "active", p.Webhook.State)
			assert.Equal(t, e.UID, p.Webhook.Owner.ID)
		})
	}
}

// Pausing again keeps the reason a webhook was paused for.
func TestPausedWebhookKeepsItsReason(t *testing.T) {
	e := newHookEnv(t)
	id := e.defaultHook().Webhook.ID
	e.Exec(`UPDATE webhooks SET state = 'paused', paused_reason = 'restore' WHERE id = $1`, id)
	var p one
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"state":"paused"}`, e.C, &p)
	assert.Equal(t, "restore", *p.Webhook.PausedReason)
}

func TestRotateSecret(t *testing.T) {
	e := newHookEnv(t)
	made := e.defaultHook()
	stored := func() (secret string, prev *string, until *time.Time) {
		require.NoError(t, e.Pool.QueryRow(t.Context(),
			`SELECT secret, prev_secret, prev_secret_until FROM webhooks WHERE id = $1`, made.Webhook.ID).Scan(&secret, &prev, &until))
		return
	}
	var out struct {
		Secret string     `json:"secret"`
		Until  *time.Time `json:"previous_valid_until"`
	}
	rec := e.ok(http.StatusOK, "POST", path(made.Webhook.ID, "/rotate-secret"), `{}`, e.C, &out)
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	assert.Regexp(t, secretRe, out.Secret)
	assert.NotEqual(t, made.Secret, out.Secret)
	require.NotNil(t, out.Until)
	assert.WithinDuration(t, time.Now().Add(24*time.Hour), *out.Until, time.Minute)
	secret, prev, until := stored()
	assert.Equal(t, out.Secret, secret)
	assert.Equal(t, made.Secret, *prev)
	assert.True(t, until.Equal(*out.Until))

	old := out.Secret
	rec = e.ok(http.StatusOK, "POST", path(made.Webhook.ID, "/rotate-secret"), `{"immediate":true}`, e.C, &out)
	assert.Contains(t, rec.Body.String(), `"previous_valid_until":null`)
	assert.NotEqual(t, old, out.Secret)
	secret, prev, until = stored()
	assert.Equal(t, out.Secret, secret)
	assert.Nil(t, prev)
	assert.Nil(t, until)
}

// Webhook configuration stays with the project admins: no event, activity or
// log line carries it.
func TestWebhookConfigNeverInProjectEvents(t *testing.T) {
	e := newHookEnv(t)
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	seq, acts := e.seq(), e.Count(`SELECT count(*) FROM activities`)

	id := e.defaultHook().Webhook.ID
	_, byID := e.endpoints(e.P.ID, id)
	for _, r := range byID {
		rec := e.Do(r[0], r[1], r[2], e.C)
		require.Less(t, rec.Code, 300, "%s %s: %s", r[0], r[1], rec.Body.String())
	}
	e.Do("POST", e.listPath(), `{"url":"https://db"}`, e.C)
	assert.Equal(t, seq, e.seq(), "no event at all")
	assert.Equal(t, acts, e.Count(`SELECT count(*) FROM activities`))
	assert.Zero(t, e.Count(`SELECT count(*) FROM project_events WHERE payload::text LIKE '%example.com%' OR payload::text LIKE '%whsec_%'`))
	assert.Contains(t, logs.String(), "webhook created")
	assert.NotContains(t, logs.String(), hookHost)
	assert.NotContains(t, logs.String(), "whsec_")
}

func TestNotifierRefreshedAfterCommitOnly(t *testing.T) {
	e := newHookEnv(t)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); e.notifier.Run(ctx) }()
	t.Cleanup(func() { cancel(); <-done })
	drain := func() {
		for {
			select {
			case <-e.notifier.Wake():
			case <-time.After(300 * time.Millisecond):
				return
			}
		}
	}
	insert := `INSERT INTO webhooks (id, project_id, owner_user_id, url, secret, state, last_seq)
		VALUES (gen_random_uuid(), $1, $2, 'https://x.example.com', 's', 'active', 0)`

	// Rolled back: no refresh is asked for, and no refresh sees the row.
	boom := errors.New("boom")
	err := db.WithTx(ctx, e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		db.OnCommit(ctx, e.notifier.RefreshSoon)
		if _, err := tx.Exec(ctx, insert, e.P.ID, e.UID); err != nil {
			return err
		}
		require.NoError(t, e.notifier.Refresh(ctx))
		assert.False(t, e.notifier.HasActive(e.P.ID), "not committed yet")
		return boom
	})
	require.ErrorIs(t, err, boom)
	drain()
	assert.False(t, e.notifier.HasActive(e.P.ID))
	e.notifier.PublishProject(e.P.ID, events.Event{})
	select {
	case <-e.notifier.Wake():
		t.Fatal("woken for a project without an active webhook")
	default:
	}

	// Through the API: known soon after the commit, and the worker is woken.
	id := e.defaultHook().Webhook.ID
	require.Eventually(t, func() bool { return e.notifier.HasActive(e.P.ID) }, 5*time.Second, 5*time.Millisecond)
	drain()
	// Wakes coalesce into one, also behind a panicking publisher.
	multi := events.MultiPublisher{panicPublisher{}, e.notifier}
	for range 3 {
		multi.PublishProject(e.P.ID, events.Event{})
	}
	multi.PublishUser(e.UID, nil)
	<-e.notifier.Wake()
	assert.Empty(t, e.notifier.Wake())
	e.notifier.PublishProject(uuid.New(), events.Event{})
	assert.Empty(t, e.notifier.Wake(), "another project")

	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"state":"paused"}`, e.C, nil)
	require.Eventually(t, func() bool { return !e.notifier.HasActive(e.P.ID) }, 5*time.Second, 5*time.Millisecond)
}

type panicPublisher struct{}

func (panicPublisher) PublishProject(uuid.UUID, events.Event) { panic("boom") }
func (panicPublisher) PublishUser(uuid.UUID, any)             { panic("boom") }

func TestURLChangeRateLimited(t *testing.T) {
	e := newHookEnv(t)
	id, other := e.defaultHook().Webhook.ID, e.defaultHook().Webhook.ID
	change := func(id uuid.UUID, n int) *httptest.ResponseRecorder {
		return e.Do("PATCH", path(id, ""), fmt.Sprintf(`{"url":"https://h%d.example.com/"}`, n), e.C)
	}
	for n := range 10 {
		require.Equal(t, http.StatusOK, change(id, n).Code)
	}
	rec := change(id, 10)
	e.wantErr(rec, http.StatusTooManyRequests, "rate_limited", "Terlalu banyak permintaan. Coba lagi sebentar lagi.")
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	assert.Equal(t, "https://h9.example.com/", e.get(id).URL)
	// Other fields and other webhooks are not limited.
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"description":"x"}`, e.C, nil)
	assert.Equal(t, http.StatusOK, change(other, 0).Code)
}

// One session cannot flood the owners of many webhooks with notices: 30 URL
// changes a minute per user over all webhooks.
func TestURLChangeRateLimitedPerUser(t *testing.T) {
	e := newHookEnv(t)
	for range 3 {
		id := e.rawHook(e.UID, "active")
		for n := range 10 {
			e.ok(http.StatusOK, "PATCH", path(id, ""), fmt.Sprintf(`{"url":"https://h%d.example.com/"}`, n), e.C, nil)
		}
	}
	id := e.rawHook(e.UID, "active")
	rec := e.Do("PATCH", path(id, ""), `{"url":"https://h.example.com/"}`, e.C)
	e.wantErr(rec, http.StatusTooManyRequests, "rate_limited", "Terlalu banyak permintaan. Coba lagi sebentar lagi.")
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	assert.Equal(t, hookURL, e.get(id).URL)
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"description":"x"}`, e.C, nil)
	_, b := e.admin("b@x.test", "Admin B")
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"url":"https://h.example.com/"}`, b, nil)
}

// Ten URL checks a minute, refused ones included: each may resolve a name.
func TestCreateRateLimitedBeforeDNS(t *testing.T) {
	e := newHookEnv(t)
	id := e.rawHook(e.UID, "active")
	const limited = "Terlalu banyak permintaan. Coba lagi sebentar lagi."
	for range 10 {
		require.Equal(t, http.StatusUnprocessableEntity, e.Do("POST", e.listPath(), `{"url":"https://db"}`, e.C).Code)
	}
	for _, u := range []string{hookURL, "https://db", "http://x"} {
		rec := e.Do("POST", e.listPath(), `{"url":"`+u+`"}`, e.C)
		e.wantErr(rec, http.StatusTooManyRequests, "rate_limited", limited)
		assert.NotEmpty(t, rec.Header().Get("Retry-After"))
	}
	_, b := e.admin("b@x.test", "Admin B")
	e.ok(http.StatusCreated, "POST", e.listPath(), `{"url":"`+hookURL+`"}`, b, nil) // per user

	for range 10 {
		require.Equal(t, http.StatusUnprocessableEntity, e.Do("PATCH", path(id, ""), `{"url":"https://db"}`, e.C).Code)
	}
	e.wantErr(e.Do("PATCH", path(id, ""), `{"url":"https://baru.example.com/"}`, e.C), http.StatusTooManyRequests, "rate_limited", limited)
}

func TestPendingIsCapped(t *testing.T) {
	e := newHookEnv(t)
	id := e.rawHook(e.UID, "active")
	fill := func(n int) {
		e.Exec(`INSERT INTO project_events (project_id, seq, type, payload)
			SELECT id, event_seq + g, 'item.updated', '{}' FROM projects, generate_series(1, $2::int) g WHERE id = $1`, e.P.ID, n)
		e.Exec(`UPDATE projects SET event_seq = event_seq + $2 WHERE id = $1`, e.P.ID, n)
	}
	fill(999)
	assert.EqualValues(t, 999, e.get(id).Pending)
	fill(501)
	assert.EqualValues(t, 1000, e.get(id).Pending)
	var p one
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"description":"x"}`, e.C, &p)
	assert.EqualValues(t, 1000, p.Webhook.Pending)
}

// The count runs after the commit and may fail: the change stands and the
// once-only secrets still arrive.
func TestPendingFailureKeepsTheAnswer(t *testing.T) {
	e := newHookEnv(t)
	id := e.rawHook(e.UID, "active")
	for range 3 {
		e.emit(events.ActivityCreated, `{}`)
	}
	e.Exec(`ALTER TABLE project_events RENAME TO project_events_gone`)
	assert.Regexp(t, secretRe, e.defaultHook().Secret)
	var out struct{ Secret string }
	e.ok(http.StatusOK, "POST", path(id, "/rotate-secret"), `{}`, e.C, &out)
	assert.Regexp(t, secretRe, out.Secret)
	var p one
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"description":"x"}`, e.C, &p)
	assert.Equal(t, "x", *p.Webhook.Description)
	assert.EqualValues(t, 3, p.Webhook.Pending, "uncounted: the distance to the project's seq, an upper bound")
	e.ok(http.StatusOK, "POST", path(id, "/resume"), `{"from":"cursor"}`, e.C, &p)
	assert.Equal(t, "active", p.Webhook.State)
	// A cursor ahead of the project (a restored database) is no negative queue.
	e.Exec(`UPDATE webhooks SET last_seq = 9999 WHERE id = $1`, id)
	e.ok(http.StatusOK, "PATCH", path(id, ""), `{"description":"y"}`, e.C, &p)
	assert.Zero(t, p.Webhook.Pending)
}

func TestPendingCountsForwardedTypesOnly(t *testing.T) {
	e := newHookEnv(t)
	all := e.defaultHook().Webhook.ID
	some := e.hook(`{"url":"` + hookURL + `","event_types":["label.created"]}`).Webhook.ID
	for range 3 {
		e.emit(events.ItemUpdated, `{}`)
	}
	e.emit(events.ActivityCreated, `{}`)
	e.emit(events.ActivityCreated, `{}`)
	assert.EqualValues(t, 3, e.get(all).Pending)
	assert.Zero(t, e.get(some).Pending)
	assert.Equal(t, e.get(all).LastSeq+5, e.get(all).ProjectSeq)

	// page.updated counts only for a new title or parent.
	e.emit("page.updated", `{"fields":["content"]}`)
	e.emit("page.updated", `{"fields":["order"]}`)
	e.emit("page.updated", `{}`)
	assert.EqualValues(t, 3, e.get(all).Pending)
	e.emit("page.updated", `{"fields":["content","title"]}`)
	e.emit("page.updated", `{"fields":["parent"]}`)
	assert.EqualValues(t, 5, e.get(all).Pending)
}
