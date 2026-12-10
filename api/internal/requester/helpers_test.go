package requester_test

import (
	"context"
	"encoding/json"
	"fmt"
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
	"pmapp/internal/items"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

type env struct {
	t    *testing.T
	pool *pgxpool.Pool
	h    http.Handler
	c    *http.Cookie
	uid  uuid.UUID
	pid  uuid.UUID
	// ip is the client address of public requests; tests that make many
	// requests rotate it to stay under the per-IP limit.
	ip string
}

// newEnv starts a server on a fresh DB, logs in admin "Admin Utama" and
// creates project BIL.
func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool, ip: "203.0.113.10"}
	e.h = server.New(server.Deps{
		Pool: pool, BaseURL: baseURL,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	e.uid = e.user("admin@tim.test", "Admin Utama", "admin")
	e.c = e.login("admin@tim.test")
	rec := e.do("POST", "/api/projects", `{"name":"Billing","key":"BIL"}`, e.c)
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var p struct {
		ID uuid.UUID `json:"id"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
	e.pid = p.ID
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

// do sends a member request (with Origin and, when c is set, the session).
func (e *env) do(method, path, body string, c *http.Cookie) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	if c != nil {
		req.AddCookie(c)
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

// public sends an anonymous request from e.ip, as the requester's browser
// (POSTs carry Origin) or a link scanner (GET) would.
func (e *env) public(method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.RemoteAddr = e.ip + ":40000"
	if method != http.MethodGet {
		req.Header.Set("Origin", baseURL)
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e *env) get(raw string) *httptest.ResponseRecorder {
	return e.public(http.MethodGet, "/api/r/"+raw, "")
}

func (e *env) post(raw, action string, body any) *httptest.ResponseRecorder {
	b, err := json.Marshal(body)
	require.NoError(e.t, err)
	return e.public(http.MethodPost, "/api/r/"+raw+"/"+action, string(b))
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

func (e *env) status(category string) uuid.UUID {
	e.t.Helper()
	st, err := dbq.New(e.pool).StatusByCategory(context.Background(), dbq.StatusByCategoryParams{ProjectID: e.pid, Category: category})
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

func (e *env) create(body string) items.DTO {
	e.t.Helper()
	rec := e.do("POST", "/api/projects/"+e.pid.String()+"/items", body, e.c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	return d
}

func (e *env) move(id, to uuid.UUID, extra map[string]any) items.DTO {
	e.t.Helper()
	body := map[string]any{"status_id": to}
	for k, v := range extra {
		body[k] = v
	}
	b, _ := json.Marshal(body)
	rec := e.do("POST", "/api/items/"+id.String()+"/move", string(b), e.c)
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var d items.DTO
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &d))
	return d
}

// awaiting creates an item with requester Sari (plus extra JSON fields), moves
// it to Done (routed to Menunggu Konfirmasi) and returns the item, the raw
// link token from the email and the pending confirmation id.
func (e *env) awaiting(extra string) (items.DTO, string, uuid.UUID) {
	e.t.Helper()
	it := e.create(`{"title":"Laporan bulanan","requester_name":"Sari","requester_email":"sari@kantor.id"` + extra + `}`)
	d := e.move(it.ID, e.status("done"), map[string]any{"completion_note": "Sudah diperbaiki"})
	require.Equal(e.t, "awaiting_confirmation", e.category(d.ID))
	require.NotNil(e.t, d.Requester)
	require.NotNil(e.t, d.Requester.Confirmation)
	return d, e.lastToken(d.ID), d.Requester.Confirmation.ID
}

var linkRe = regexp.MustCompile(regexp.QuoteMeta(baseURL) + `/r/([A-Za-z0-9_-]{43})`)

// lastToken extracts the requester token of the item's latest requester email.
func (e *env) lastToken(itemID uuid.UUID) string {
	e.t.Helper()
	var text string
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT text FROM email_outbox WHERE item_id=$1 AND kind IN ('awaiting_confirmation','developer_reply') ORDER BY created_at DESC, id DESC LIMIT 1`,
		itemID).Scan(&text))
	m := linkRe.FindStringSubmatch(text)
	require.NotNil(e.t, m, "no requester link in email:\n%s", text)
	return m[1]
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

// snapshot counts every table a public request could write to.
func (e *env) snapshot(itemID uuid.UUID) map[string]int {
	e.t.Helper()
	out := map[string]int{}
	for name, q := range map[string]string{
		"events":        `SELECT count(*) FROM project_events`,
		"outbox":        `SELECT count(*) FROM email_outbox`,
		"activities":    `SELECT count(*) FROM activities`,
		"comments":      `SELECT count(*) FROM comments`,
		"notifications": `SELECT count(*) FROM notifications`,
		"links":         `SELECT count(*) FROM requester_links WHERE revoked_at IS NULL`,
		"confirmations": `SELECT count(*) FROM confirmations WHERE status = 'pending'`,
	} {
		out[name] = e.count(q)
	}
	var version int
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT version FROM work_items WHERE id=$1`, itemID).Scan(&version))
	out["version"] = version
	return out
}

// view is the public page body.
type view struct {
	AppName        string  `json:"app_name"`
	Key            string  `json:"key"`
	Title          string  `json:"title"`
	StatusCategory string  `json:"status_category"`
	StatusName     string  `json:"status_name"`
	Note           *string `json:"note"`
	Confirmation   *struct {
		ID        uuid.UUID `json:"id"`
		Status    string    `json:"status"`
		ExpiresAt time.Time `json:"expires_at"`
	} `json:"confirmation"`
	Thread []struct {
		Kind       string `json:"kind"`
		AuthorName string `json:"author_name"`
		BodyText   string `json:"body_text"`
		CreatedAt  string `json:"created_at"`
	} `json:"thread"`
	CanReply bool `json:"can_reply"`
}

func decodeView(t *testing.T, rec *httptest.ResponseRecorder) view {
	t.Helper()
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var v view
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &v))
	return v
}

func errBody(code, msg string) string {
	return fmt.Sprintf(`{"error":{"code":%q,"message":%q}}`, code, msg)
}

func errCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var b struct {
		Error struct{ Code string } `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error.Code
}

// countKind counts the user's notifications of kind.
func (e *env) countKind(uid uuid.UUID, kind string) int {
	e.t.Helper()
	return e.count(`SELECT count(*) FROM notifications WHERE user_id=$1 AND kind=$2`, uid, kind)
}
