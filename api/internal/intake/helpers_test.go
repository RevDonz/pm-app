package intake_test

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

const baseURL = "http://localhost:8780"

type env struct {
	t    *testing.T
	pool *pgxpool.Pool
	h    http.Handler
	wf   *workflow.Service
	c    *http.Cookie
	uid  uuid.UUID
	p    project
}

type project struct {
	ID  uuid.UUID `json:"id"`
	Key string    `json:"key"`
}

// newEnv starts a server on a fresh DB, logs in an admin and creates a public
// project with the given key.
func newEnv(t *testing.T, key string) *env { return newEnvAt(t, key, nil) }

// newEnvAt is newEnv with the clock the snooze date is validated against.
func newEnvAt(t *testing.T, key string, now func() time.Time) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool}
	e.wf = workflow.New(mail.NewRenderer("pm-app", baseURL), baseURL, nil)
	e.h = server.New(server.Deps{
		Pool: pool, BaseURL: baseURL, Workflow: e.wf, Now: now,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	e.uid = e.user("a@x.test", "Admin", "admin")
	e.c = e.login("a@x.test")
	e.p = e.project(e.c, key, false)
	return e
}

func (e *env) project(c *http.Cookie, key string, private bool) project {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"name": "Proyek " + key, "key": key, "is_private": private})
	rec := e.do("POST", "/api/projects", string(b), c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var p project
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &p))
	return p
}

func (e *env) user(email, name, role string) uuid.UUID {
	e.t.Helper()
	var id uuid.UUID
	require.NoError(e.t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		id, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: email, Name: name, Password: "rahasia123", Role: role})
		return err
	}))
	return id
}

func (e *env) do(method, path, body string, c *http.Cookie, hdr ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e *env) login(email string) *http.Cookie {
	e.t.Helper()
	rec := e.do("POST", "/api/auth/login", `{"email":"`+email+`","password":"rahasia123"}`, nil)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	for _, c := range rec.Result().Cookies() {
		if c.Name == "pm_session" {
			return c
		}
	}
	e.t.Fatal("no cookie")
	return nil
}

type apiErr struct{ Code, Message string }

func errOf(t *testing.T, rec *httptest.ResponseRecorder) apiErr {
	t.Helper()
	var b struct {
		Error apiErr `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error
}

func (e *env) status(category string) uuid.UUID {
	e.t.Helper()
	return e.statusIn(e.p.ID, category)
}

func (e *env) statusIn(projectID uuid.UUID, category string) uuid.UUID {
	e.t.Helper()
	st, err := dbq.New(e.pool).StatusByCategory(context.Background(), dbq.StatusByCategoryParams{ProjectID: projectID, Category: category})
	require.NoError(e.t, err)
	return st.ID
}

func (e *env) category(itemID uuid.UUID) string {
	e.t.Helper()
	var c string
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT s.category FROM work_items w JOIN statuses s ON s.id = w.status_id WHERE w.id=$1`, itemID).Scan(&c))
	return c
}

func (e *env) createIn(p project, body string) items.DTO {
	e.t.Helper()
	rec := e.do("POST", "/api/projects/"+p.ID.String()+"/items", body, e.c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	return d
}

func (e *env) create(title string) items.DTO {
	e.t.Helper()
	b, _ := json.Marshal(map[string]string{"title": title})
	return e.createIn(e.p, string(b))
}

func (e *env) move(id, to uuid.UUID, extra map[string]any) *httptest.ResponseRecorder {
	e.t.Helper()
	body := map[string]any{"status_id": to}
	for k, v := range extra {
		body[k] = v
	}
	b, _ := json.Marshal(body)
	return e.do("POST", "/api/items/"+id.String()+"/move", string(b), e.c)
}

// done creates an item and moves it to Done (no requester, so no round).
func (e *env) done(title string) items.DTO {
	e.t.Helper()
	d := e.create(title)
	rec := e.move(d.ID, e.status("done"), nil)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var out items.DTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out
}

// awaiting creates an item with a requester and moves it to Done, which
// routes it to Menunggu Konfirmasi with a pending round.
func (e *env) awaiting(title string) items.DTO {
	e.t.Helper()
	b, _ := json.Marshal(map[string]string{"title": title, "requester_email": "sari@kantor.id"})
	d := e.createIn(e.p, string(b))
	rec := e.move(d.ID, e.status("done"), map[string]any{"completion_note": "Sudah diperbaiki"})
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	require.Equal(e.t, "awaiting_confirmation", e.category(d.ID))
	return e.load(d.ID)
}

func (e *env) load(id uuid.UUID) items.DTO {
	e.t.Helper()
	d, err := items.Load(context.Background(), dbq.New(e.pool), id)
	require.NoError(e.t, err)
	return d
}

type versionResp struct {
	ID      uuid.UUID `json:"id"`
	Version int64     `json:"version"`
}

// action posts /api/items/{id}/{archive|unarchive} with a mutation id.
func (e *env) action(id uuid.UUID, verb, cmid string, c *http.Cookie) *httptest.ResponseRecorder {
	return e.do("POST", "/api/items/"+id.String()+"/"+verb, "", c, "X-Client-Mutation-Id", cmid)
}

func (e *env) mustAction(id uuid.UUID, verb string) versionResp {
	e.t.Helper()
	rec := e.action(id, verb, "cm-"+verb, e.c)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var v versionResp
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &v))
	return v
}

func (e *env) events() []events.Event {
	e.t.Helper()
	return e.eventsOf(e.p.ID)
}

func (e *env) eventsOf(projectID uuid.UUID) []events.Event {
	e.t.Helper()
	evs, err := events.LoadSince(context.Background(), e.pool, projectID, 0, 100000)
	require.NoError(e.t, err)
	return evs
}

func ofType(evs []events.Event, typ string) []events.Event {
	var out []events.Event
	for _, ev := range evs {
		if ev.Type == typ {
			out = append(out, ev)
		}
	}
	return out
}

// itemEvents are the item.* and intake.* events about id.
func itemEvents(evs []events.Event, id uuid.UUID) []events.Event {
	var out []events.Event
	for _, ev := range evs {
		if (strings.HasPrefix(ev.Type, "item.") || strings.HasPrefix(ev.Type, "intake.")) && ev.EntityID == id {
			out = append(out, ev)
		}
	}
	return out
}

func (e *env) count(q string, args ...any) int {
	e.t.Helper()
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

func (e *env) exec(q string, args ...any) {
	e.t.Helper()
	_, err := e.pool.Exec(context.Background(), q, args...)
	require.NoError(e.t, err)
}

type activity struct {
	Kind        string
	ActorUserID *uuid.UUID
	ActorLabel  *string
}

func (e *env) activities(itemID uuid.UUID) []activity {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(),
		`SELECT kind, actor_user_id, actor_label FROM activities WHERE item_id=$1 ORDER BY created_at, id`, itemID)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []activity
	for rows.Next() {
		var a activity
		require.NoError(e.t, rows.Scan(&a.Kind, &a.ActorUserID, &a.ActorLabel))
		out = append(out, a)
	}
	return out
}

func lastActivity(acts []activity) activity {
	if len(acts) == 0 {
		return activity{}
	}
	return acts[len(acts)-1]
}

// snapshotIDs returns the ids of the snapshot's items.
func (e *env) snapshotIDs() []uuid.UUID {
	e.t.Helper()
	rec := e.do("GET", "/api/projects/"+e.p.ID.String()+"/snapshot", "", e.c)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var sn struct {
		Items []json.RawMessage `json:"items"`
	}
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &sn))
	out := make([]uuid.UUID, len(sn.Items))
	for i, raw := range sn.Items {
		var m map[string]json.RawMessage
		require.NoError(e.t, json.Unmarshal(raw, &m))
		_, has := m["archived_at"]
		require.False(e.t, has, "a board item carries no archived_at key: %s", raw)
		var id struct{ ID uuid.UUID }
		require.NoError(e.t, json.Unmarshal(raw, &id))
		out[i] = id.ID
	}
	return out
}

var linkRe = regexp.MustCompile(regexp.QuoteMeta(baseURL) + `/r/([A-Za-z0-9_-]{43})`)

// requesterToken returns the raw token of the item's latest requester email.
func (e *env) requesterToken(itemID uuid.UUID) string {
	e.t.Helper()
	var text string
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT text FROM email_outbox WHERE item_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1`, itemID).Scan(&text))
	m := linkRe.FindStringSubmatch(text)
	require.NotNil(e.t, m, "no requester link in email:\n%s", text)
	return m[1]
}
