// Package apienv is a test-only helper: one api (server.New) on a fresh test
// database with an admin session and a public project, plus the request and
// query shortcuts the intake and archive tests share (ruling F22(d)). Only
// _test.go files import it.
package apienv

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/items"
	"pmapp/internal/mail"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
	"pmapp/internal/workflow"
)

// BaseURL is the api's BASE_URL (and the Origin every request sends).
const BaseURL = "http://localhost:8780"

// Env is one api on a fresh database. C is the session of the admin UID; P
// the public project New created.
type Env struct {
	T    *testing.T
	Pool *pgxpool.Pool
	H    http.Handler
	WF   *workflow.Service
	C    *http.Cookie
	UID  uuid.UUID
	P    Project
}

// Project is a created project.
type Project struct {
	ID  uuid.UUID `json:"id"`
	Key string    `json:"key"`
}

// New starts a server on a fresh DB, logs in an admin and creates a public
// project with the given key. now is the handlers' clock (nil: time.Now).
func New(t *testing.T, key string, now func() time.Time) *Env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &Env{T: t, Pool: pool}
	e.WF = workflow.New(mail.NewRenderer("pm-app", BaseURL), BaseURL, nil)
	e.H = server.New(server.Deps{
		Pool: pool, BaseURL: BaseURL, Workflow: e.WF, Now: now,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	e.UID = e.User("a@x.test", "Admin", "admin")
	e.C = e.Login("a@x.test")
	e.P = e.Project(e.C, key, false)
	return e
}

// Project creates a project through the API as the session c.
func (e *Env) Project(c *http.Cookie, key string, private bool) Project {
	e.T.Helper()
	b, _ := json.Marshal(map[string]any{"name": "Proyek " + key, "key": key, "is_private": private})
	rec := e.Do("POST", "/api/projects", string(b), c)
	require.Equal(e.T, 201, rec.Code, rec.Body.String())
	var p Project
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &p))
	return p
}

// User creates an active user (password rahasia123) and returns its id.
func (e *Env) User(email, name, role string) uuid.UUID {
	e.T.Helper()
	var id uuid.UUID
	require.NoError(e.T, db.WithTx(context.Background(), e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		id, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: email, Name: name, Password: "rahasia123", Role: role})
		return err
	}))
	return id
}

// Do sends one request with Origin BaseURL, a JSON content type, the
// header pairs hdr and the session c (nil: none).
func (e *Env) Do(method, path, body string, c *http.Cookie, hdr ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Origin", BaseURL)
	req.Header.Set("Content-Type", "application/json")
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.H.ServeHTTP(rec, req)
	return rec
}

// DoToken sends one request with the personal API token raw as
// "Authorization: Bearer raw" (none when raw is ""), a JSON content type and
// the header pairs hdr. Unlike Do it sends no cookie and no Origin unless hdr
// has them.
func (e *Env) DoToken(method, path, body, raw string, hdr ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if raw != "" {
		req.Header.Set("Authorization", "Bearer "+raw)
	}
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	e.H.ServeHTTP(rec, req)
	return rec
}

// Login logs email in (password rahasia123) and returns its session cookie.
func (e *Env) Login(email string) *http.Cookie {
	e.T.Helper()
	rec := e.Do("POST", "/api/auth/login", `{"email":"`+email+`","password":"rahasia123"}`, nil)
	require.Equal(e.T, 200, rec.Code, rec.Body.String())
	for _, c := range rec.Result().Cookies() {
		if c.Name == "pm_session" {
			return c
		}
	}
	e.T.Fatal("no cookie")
	return nil
}

// APIErr is the {"error":{"code","message"}} body.
type APIErr struct{ Code, Message string }

// ErrOf decodes the error body of rec.
func ErrOf(t *testing.T, rec *httptest.ResponseRecorder) APIErr {
	t.Helper()
	var b struct {
		Error APIErr `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error
}

// Status is the first status of category in P.
func (e *Env) Status(category string) uuid.UUID {
	e.T.Helper()
	return e.StatusIn(e.P.ID, category)
}

// StatusIn is the first status of category in projectID.
func (e *Env) StatusIn(projectID uuid.UUID, category string) uuid.UUID {
	e.T.Helper()
	st, err := dbq.New(e.Pool).StatusByCategory(context.Background(), dbq.StatusByCategoryParams{ProjectID: projectID, Category: category})
	require.NoError(e.T, err)
	return st.ID
}

// Category is the category of the item's current status.
func (e *Env) Category(itemID uuid.UUID) string {
	e.T.Helper()
	var c string
	require.NoError(e.T, e.Pool.QueryRow(context.Background(),
		`SELECT s.category FROM work_items w JOIN statuses s ON s.id = w.status_id WHERE w.id=$1`, itemID).Scan(&c))
	return c
}

// CreateIn creates an item of p from a raw JSON body (201 required).
func (e *Env) CreateIn(p Project, body string) items.DTO {
	e.T.Helper()
	rec := e.Do("POST", "/api/projects/"+p.ID.String()+"/items", body, e.C)
	require.Equal(e.T, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &d))
	return d
}

// Create creates a board item titled title in P.
func (e *Env) Create(title string) items.DTO {
	e.T.Helper()
	b, _ := json.Marshal(map[string]string{"title": title})
	return e.CreateIn(e.P, string(b))
}

// Move posts /api/items/{id}/move to status to, plus extra body fields.
func (e *Env) Move(id, to uuid.UUID, extra map[string]any) *httptest.ResponseRecorder {
	e.T.Helper()
	body := map[string]any{"status_id": to}
	for k, v := range extra {
		body[k] = v
	}
	b, _ := json.Marshal(body)
	return e.Do("POST", "/api/items/"+id.String()+"/move", string(b), e.C)
}

// done creates an item and moves it to Done (no requester, so no round).
func (e *Env) Done(title string) items.DTO {
	e.T.Helper()
	d := e.Create(title)
	rec := e.Move(d.ID, e.Status("done"), nil)
	require.Equal(e.T, 200, rec.Code, rec.Body.String())
	var out items.DTO
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &out))
	return out
}

// awaiting creates an item with a requester and moves it to Done, which
// routes it to Menunggu Konfirmasi with a pending round.
func (e *Env) Awaiting(title string) items.DTO {
	e.T.Helper()
	b, _ := json.Marshal(map[string]string{"title": title, "requester_email": "sari@kantor.id"})
	d := e.CreateIn(e.P, string(b))
	rec := e.Move(d.ID, e.Status("done"), map[string]any{"completion_note": "Sudah diperbaiki"})
	require.Equal(e.T, 200, rec.Code, rec.Body.String())
	require.Equal(e.T, "awaiting_confirmation", e.Category(d.ID))
	return e.Load(d.ID)
}

// Load reads the item DTO straight from the DB.
func (e *Env) Load(id uuid.UUID) items.DTO {
	e.T.Helper()
	d, err := items.Load(context.Background(), dbq.New(e.Pool), id)
	require.NoError(e.T, err)
	return d
}

// VersionResp is the {"id","version"} answer of archive and intake actions.
type VersionResp struct {
	ID      uuid.UUID `json:"id"`
	Version int64     `json:"version"`
}

// action posts /api/items/{id}/{archive|unarchive} with a mutation id.
func (e *Env) Action(id uuid.UUID, verb, cmid string, c *http.Cookie) *httptest.ResponseRecorder {
	return e.Do("POST", "/api/items/"+id.String()+"/"+verb, "", c, "X-Client-Mutation-Id", cmid)
}

// MustAction is Action as the admin with cmid "cm-"+verb, 200 required.
func (e *Env) MustAction(id uuid.UUID, verb string) VersionResp {
	e.T.Helper()
	rec := e.Action(id, verb, "cm-"+verb, e.C)
	require.Equal(e.T, 200, rec.Code, rec.Body.String())
	var v VersionResp
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &v))
	return v
}

// Events are P's stored events.
func (e *Env) Events() []events.Event {
	e.T.Helper()
	return e.EventsOf(e.P.ID)
}

// EventsOf are the stored events of projectID, oldest first.
func (e *Env) EventsOf(projectID uuid.UUID) []events.Event {
	e.T.Helper()
	evs, err := events.LoadSince(context.Background(), e.Pool, projectID, 0, 100000)
	require.NoError(e.T, err)
	return evs
}

// OfType keeps the events of type typ.
func OfType(evs []events.Event, typ string) []events.Event {
	var out []events.Event
	for _, ev := range evs {
		if ev.Type == typ {
			out = append(out, ev)
		}
	}
	return out
}

// itemEvents are the item.* and intake.* events about id.
func ItemEvents(evs []events.Event, id uuid.UUID) []events.Event {
	var out []events.Event
	for _, ev := range evs {
		if (strings.HasPrefix(ev.Type, "item.") || strings.HasPrefix(ev.Type, "intake.")) && ev.EntityID == id {
			out = append(out, ev)
		}
	}
	return out
}

// Count runs a count query.
func (e *Env) Count(q string, args ...any) int {
	e.T.Helper()
	var n int
	require.NoError(e.T, e.Pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

// Exec runs a statement.
func (e *Env) Exec(q string, args ...any) {
	e.T.Helper()
	_, err := e.Pool.Exec(context.Background(), q, args...)
	require.NoError(e.T, err)
}

// Activity is one activities row, as the tests read it.
type Activity struct {
	Kind        string
	ActorUserID *uuid.UUID
	ActorLabel  *string
}

// Activities are the item's activity rows, oldest first.
func (e *Env) Activities(itemID uuid.UUID) []Activity {
	e.T.Helper()
	rows, err := e.Pool.Query(context.Background(),
		`SELECT kind, actor_user_id, actor_label FROM activities WHERE item_id=$1 ORDER BY created_at, id`, itemID)
	require.NoError(e.T, err)
	defer rows.Close()
	var out []Activity
	for rows.Next() {
		var a Activity
		require.NoError(e.T, rows.Scan(&a.Kind, &a.ActorUserID, &a.ActorLabel))
		out = append(out, a)
	}
	return out
}

// LastActivity is the last of acts (zero when none).
func LastActivity(acts []Activity) Activity {
	if len(acts) == 0 {
		return Activity{}
	}
	return acts[len(acts)-1]
}

// snapshotIDs returns the ids of the snapshot's items.
func (e *Env) SnapshotIDs() []uuid.UUID {
	e.T.Helper()
	rec := e.Do("GET", "/api/projects/"+e.P.ID.String()+"/snapshot", "", e.C)
	require.Equal(e.T, 200, rec.Code, rec.Body.String())
	var sn struct {
		Items []json.RawMessage `json:"items"`
	}
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &sn))
	out := make([]uuid.UUID, len(sn.Items))
	for i, raw := range sn.Items {
		var m map[string]json.RawMessage
		require.NoError(e.T, json.Unmarshal(raw, &m))
		_, has := m["archived_at"]
		require.False(e.T, has, "a board item carries no archived_at key: %s", raw)
		var id struct{ ID uuid.UUID }
		require.NoError(e.T, json.Unmarshal(raw, &id))
		out[i] = id.ID
	}
	return out
}

var linkRe = regexp.MustCompile(regexp.QuoteMeta(BaseURL) + `/r/([A-Za-z0-9_-]{43})`)

// requesterToken returns the raw token of the item's latest requester email.
func (e *Env) RequesterToken(itemID uuid.UUID) string {
	e.T.Helper()
	var text string
	require.NoError(e.T, e.Pool.QueryRow(context.Background(),
		`SELECT text FROM email_outbox WHERE item_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1`, itemID).Scan(&text))
	m := linkRe.FindStringSubmatch(text)
	require.NotNil(e.T, m, "no requester link in email:\n%s", text)
	return m[1]
}
