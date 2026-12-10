package workflow_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"regexp"
	"strings"
	"testing"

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

// newEnv starts a server on a fresh DB, logs in an admin and creates project BIL.
func newEnv(t *testing.T) *env { return newEnvWith(t, nil) }

// newEnvWith is newEnv with wf passed as server.Deps.Workflow (nil: the
// server builds its own and the test gets an equivalent instance).
func newEnvWith(t *testing.T, wf *workflow.Service) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool, wf: wf}
	e.h = server.New(server.Deps{
		Pool: pool, BaseURL: baseURL, Workflow: wf,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	if e.wf == nil {
		e.wf = workflow.New(mail.NewRenderer("pm-app", baseURL), baseURL, nil)
	}
	e.uid = e.user("a@x.test", "Admin", "admin")
	e.c = e.login("a@x.test")
	rec := e.do("POST", "/api/projects", `{"name":"Billing","key":"BIL"}`, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &e.p))
	return e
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

func errCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var b struct {
		Error struct{ Code string } `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error.Code
}

func (e *env) status(category string) uuid.UUID {
	e.t.Helper()
	st, err := dbq.New(e.pool).StatusByCategory(context.Background(), dbq.StatusByCategoryParams{ProjectID: e.p.ID, Category: category})
	require.NoError(e.t, err)
	return st.ID
}

func (e *env) category(statusID uuid.UUID) string {
	e.t.Helper()
	var c string
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT category FROM statuses WHERE id=$1`, statusID).Scan(&c))
	return c
}

func (e *env) create(body string) items.DTO {
	e.t.Helper()
	rec := e.do("POST", "/api/projects/"+e.p.ID.String()+"/items", body, e.c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	return d
}

// move posts /move with body fields merged over {"status_id": to}.
func (e *env) move(id, to uuid.UUID, extra map[string]any, hdr ...string) (*httptest.ResponseRecorder, items.DTO) {
	e.t.Helper()
	body := map[string]any{"status_id": to}
	for k, v := range extra {
		body[k] = v
	}
	b, _ := json.Marshal(body)
	rec := e.do("POST", "/api/items/"+id.String()+"/move", string(b), e.c, hdr...)
	var d items.DTO
	if rec.Code == 200 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	}
	return rec, d
}

func (e *env) mustMove(id, to uuid.UUID, extra map[string]any) items.DTO {
	e.t.Helper()
	rec, d := e.move(id, to, extra)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	return d
}

// direct runs workflow.Move in its own tx, as the requester and system callers do.
func (e *env) direct(in workflow.MoveInput) (items.DTO, error) {
	var out items.DTO
	err := db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		out, err = e.wf.Move(ctx, tx, in)
		return err
	})
	return out, err
}

func (e *env) load(id uuid.UUID) items.DTO {
	e.t.Helper()
	d, err := items.Load(context.Background(), dbq.New(e.pool), id)
	require.NoError(e.t, err)
	return d
}

func (e *env) events() []events.Event {
	e.t.Helper()
	evs, err := events.LoadSince(context.Background(), e.pool, e.p.ID, 0, 10000)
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

func (e *env) count(q string, args ...any) int {
	e.t.Helper()
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(), q, args...).Scan(&n))
	return n
}

type activity struct {
	Kind       string
	ActorLabel *string
	Data       map[string]any
}

func (e *env) activities(itemID uuid.UUID) []activity {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(),
		`SELECT kind, actor_label, data FROM activities WHERE item_id=$1 ORDER BY created_at, id`, itemID)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []activity
	for rows.Next() {
		var a activity
		var raw []byte
		require.NoError(e.t, rows.Scan(&a.Kind, &a.ActorLabel, &raw))
		if raw != nil {
			require.NoError(e.t, json.Unmarshal(raw, &a.Data))
		}
		out = append(out, a)
	}
	return out
}

func kinds(acts []activity) []string {
	out := make([]string, len(acts))
	for i, a := range acts {
		out[i] = a.Kind
	}
	return out
}

func findActivity(acts []activity, kind string) *activity {
	for i := range acts {
		if acts[i].Kind == kind {
			return &acts[i]
		}
	}
	return nil
}

type outboxRow struct {
	ID         uuid.UUID
	Kind, To   string
	DedupeKey  string
	HTML, Text string
	Status     string
}

func (e *env) outbox(itemID uuid.UUID) []outboxRow {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(),
		`SELECT id, kind, to_email, dedupe_key, html, text, status FROM email_outbox WHERE item_id=$1 ORDER BY created_at, id`, itemID)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []outboxRow
	for rows.Next() {
		var r outboxRow
		require.NoError(e.t, rows.Scan(&r.ID, &r.Kind, &r.To, &r.DedupeKey, &r.HTML, &r.Text, &r.Status))
		out = append(out, r)
	}
	return out
}

var linkRe = regexp.MustCompile(regexp.QuoteMeta(baseURL) + `/r/([A-Za-z0-9_-]{43})`)

// rawToken extracts the requester token from an email's text body.
func rawToken(t *testing.T, text string) string {
	t.Helper()
	m := linkRe.FindStringSubmatch(text)
	require.NotNil(t, m, "no requester link in email:\n%s", text)
	return m[1]
}

type confirmation struct {
	ID     uuid.UUID
	Round  int
	Status string
	Note   *string
}

func (e *env) confirmations(itemID uuid.UUID) []confirmation {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(),
		`SELECT id, round, status, note FROM confirmations WHERE item_id=$1 ORDER BY round`, itemID)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []confirmation
	for rows.Next() {
		var c confirmation
		require.NoError(e.t, rows.Scan(&c.ID, &c.Round, &c.Status, &c.Note))
		out = append(out, c)
	}
	return out
}
