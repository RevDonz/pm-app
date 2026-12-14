package members_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/auth"
	"pmapp/internal/collab"
	"pmapp/internal/db"
	"pmapp/internal/mail"
	"pmapp/internal/members"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
	"pmapp/internal/token"
)

const baseURL = "http://localhost:8780"

type fakeDisc struct {
	mu   sync.Mutex
	ids  []uuid.UUID
	then func() // may be nil
}

func (f *fakeDisc) DisconnectUser(id uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ids = append(f.ids, id)
	if f.then != nil {
		f.then()
	}
}

type env struct {
	t    *testing.T
	pool *pgxpool.Pool
	h    http.Handler
	disc *fakeDisc
}

func newEnv(t *testing.T) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	disc := &fakeDisc{}
	h := server.New(server.Deps{
		Pool: pool, BaseURL: baseURL, Mail: mail.NewRenderer("pm-app", baseURL), Disconnector: disc,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	return &env{t: t, pool: pool, h: h, disc: disc}
}

func (e *env) user(email, name, password, role string) uuid.UUID {
	e.t.Helper()
	var id uuid.UUID
	require.NoError(e.t, db.WithTx(context.Background(), e.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		id, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: email, Name: name, Password: password, Role: role})
		return err
	}))
	return id
}

func (e *env) do(method, path, body string, cookie *http.Cookie, remote string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	if cookie != nil {
		req.AddCookie(cookie)
	}
	if remote != "" {
		req.RemoteAddr = remote
	}
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func (e *env) login(email, password string) *http.Cookie {
	e.t.Helper()
	rec := e.do("POST", "/api/auth/login", `{"email":"`+email+`","password":"`+password+`"}`, nil, "")
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	return cookieOf(rec)
}

func cookieOf(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range rec.Result().Cookies() {
		if c.Name == "pm_session" {
			return c
		}
	}
	return nil
}

func errCode(t *testing.T, rec *httptest.ResponseRecorder) (string, string) {
	t.Helper()
	var b struct {
		Error struct{ Code, Message string } `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error.Code, b.Error.Message
}

var linkRe = regexp.MustCompile(`http://localhost:8780/(invite|reset-password)/([A-Za-z0-9_-]+)`)

// lastLinkToken returns the raw token from the newest outbox email of kind to addr.
func (e *env) lastLinkToken(kind, to string) string {
	e.t.Helper()
	var text string
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT text FROM email_outbox WHERE kind=$1 AND to_email=$2 ORDER BY id DESC LIMIT 1`, kind, to).Scan(&text))
	m := linkRe.FindStringSubmatch(text)
	require.NotNil(e.t, m, text)
	return m[2]
}

func (e *env) outboxCount(kind, to string) int {
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM email_outbox WHERE kind=$1 AND to_email=$2`, kind, to).Scan(&n))
	return n
}

func (e *env) invite(admin *http.Cookie, email, role string) string {
	e.t.Helper()
	rec := e.do("POST", "/api/invites", `{"email":"`+email+`","role":"`+role+`"}`, admin, "")
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	return e.lastLinkToken("invite", strings.ToLower(strings.TrimSpace(email)))
}

func TestInviteOnlyAdmin(t *testing.T) {
	e := newEnv(t)
	e.user("m@x.test", "Mia", "rahasia123", "member")
	c := e.login("m@x.test", "rahasia123")
	rec := e.do("POST", "/api/invites", `{"email":"n@x.test","role":"member"}`, c, "")
	assert.Equal(t, 403, rec.Code)
	code, _ := errCode(t, rec)
	assert.Equal(t, "forbidden", code)
	assert.Equal(t, 401, e.do("POST", "/api/invites", `{"email":"n@x.test","role":"member"}`, nil, "").Code)
}

func TestInviteValidation(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	e.user("taken@x.test", "Tia", "rahasia123", "member")
	c := e.login("a@x.test", "rahasia123")

	rec := e.do("POST", "/api/invites", `{"email":"bukan","role":"member"}`, c, "")
	assert.Equal(t, 422, rec.Code)
	code, msg := errCode(t, rec)
	assert.Equal(t, "invalid_email", code)
	assert.Equal(t, "Format email tidak valid", msg)

	rec = e.do("POST", "/api/invites", `{"email":"n@x.test","role":"root"}`, c, "")
	assert.Equal(t, 422, rec.Code)
	code, _ = errCode(t, rec)
	assert.Equal(t, "invalid_role", code)

	// Deactivated users also block the email.
	rec = e.do("POST", "/api/invites", `{"email":"TAKEN@x.test","role":"member"}`, c, "")
	assert.Equal(t, 409, rec.Code)
	code, msg = errCode(t, rec)
	assert.Equal(t, "email_taken", code)
	assert.Equal(t, "Email sudah terdaftar", msg)
}

func TestInviteAcceptCreatesUserAndSession(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	c := e.login("a@x.test", "rahasia123")
	raw := e.invite(c, "  Baru@X.test ", "admin")

	rec := e.do("GET", "/api/invites/"+raw, "", nil, "")
	require.Equal(t, 200, rec.Code)
	assert.JSONEq(t, `{"email":"baru@x.test"}`, rec.Body.String())

	rec = e.do("POST", "/api/invites/"+raw+"/accept", `{"name":" Budi Baru ","password":"rahasia123"}`, nil, "")
	require.Equal(t, 201, rec.Code, rec.Body.String())
	var out struct {
		User auth.User `json:"user"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	assert.Equal(t, "baru@x.test", out.User.Email)
	assert.Equal(t, "Budi Baru", out.User.Name)
	assert.Equal(t, "admin", out.User.Role)
	assert.Equal(t, "budi_baru", out.User.Handle)
	assert.Regexp(t, `^#[0-9a-f]{6}$`, out.User.AvatarColor)
	ck := cookieOf(rec)
	require.NotNil(t, ck)
	assert.Equal(t, 200, e.do("GET", "/api/me", "", ck, "").Code)
	assert.NotContains(t, rec.Body.String(), raw)
}

func TestInviteExpiredOrUsed404(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	c := e.login("a@x.test", "rahasia123")

	used := e.invite(c, "u@x.test", "member")
	require.Equal(t, 201, e.do("POST", "/api/invites/"+used+"/accept", `{"name":"U","password":"rahasia123"}`, nil, "").Code)
	rec := e.do("POST", "/api/invites/"+used+"/accept", `{"name":"U2","password":"rahasia123"}`, nil, "")
	assert.Equal(t, 404, rec.Code)
	code, msg := errCode(t, rec)
	assert.Equal(t, "invite_invalid", code)
	assert.Equal(t, "Undangan tidak berlaku atau sudah kedaluwarsa", msg)
	assert.Equal(t, 404, e.do("GET", "/api/invites/"+used, "", nil, "").Code)

	old := e.invite(c, "o@x.test", "member")
	_, err := e.pool.Exec(context.Background(), `UPDATE invites SET expires_at = now() - interval '1 second' WHERE email='o@x.test'`)
	require.NoError(t, err)
	assert.Equal(t, 404, e.do("GET", "/api/invites/"+old, "", nil, "").Code)
	assert.Equal(t, 404, e.do("POST", "/api/invites/"+old+"/accept", `{"name":"O","password":"rahasia123"}`, nil, "").Code)
	assert.Equal(t, 404, e.do("GET", "/api/invites/garbage", "", nil, "").Code)
}

func TestInviteExpiresInSevenDays(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	c := e.login("a@x.test", "rahasia123")
	e.invite(c, "n@x.test", "member")
	var ok bool
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT expires_at BETWEEN now() + interval '7 days' - interval '1 minute' AND now() + interval '7 days' FROM invites`).Scan(&ok))
	assert.True(t, ok)
}

func TestReinviteSupersedesOlderLink(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	c := e.login("a@x.test", "rahasia123")
	first := e.invite(c, "n@x.test", "member")
	second := e.invite(c, "n@x.test", "member")
	require.NotEqual(t, first, second)
	assert.Equal(t, 404, e.do("GET", "/api/invites/"+first, "", nil, "").Code)
	assert.Equal(t, 200, e.do("GET", "/api/invites/"+second, "", nil, "").Code)
}

func TestInviteConcurrentAcceptCreatesOneUser(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	c := e.login("a@x.test", "rahasia123")
	raw := e.invite(c, "n@x.test", "member")

	const n = 6
	codes := make([]int, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = e.do("POST", "/api/invites/"+raw+"/accept", `{"name":"Sama","password":"rahasia123"}`, nil, "").Code
		}()
	}
	wg.Wait()
	created, notFound := 0, 0
	for _, code := range codes {
		switch code {
		case 201:
			created++
		case 404:
			notFound++
		}
	}
	assert.Equal(t, 1, created, "%v", codes)
	assert.Equal(t, n-1, notFound, "%v", codes)
	var cnt int
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT count(*) FROM users WHERE email='n@x.test'`).Scan(&cnt))
	assert.Equal(t, 1, cnt)
}

func TestInviteAcceptValidation(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	c := e.login("a@x.test", "rahasia123")
	raw := e.invite(c, "n@x.test", "member")

	rec := e.do("POST", "/api/invites/"+raw+"/accept", `{"name":"N","password":"pendek"}`, nil, "")
	assert.Equal(t, 422, rec.Code)
	code, msg := errCode(t, rec)
	assert.Equal(t, "password_too_short", code)
	assert.Equal(t, "Password minimal 8 karakter", msg)

	rec = e.do("POST", "/api/invites/"+raw+"/accept", `{"name":"  ","password":"rahasia123"}`, nil, "")
	assert.Equal(t, 422, rec.Code)
	code, _ = errCode(t, rec)
	assert.Equal(t, "invalid_name", code)

	// Failed attempts do not burn the invite.
	assert.Equal(t, 200, e.do("GET", "/api/invites/"+raw, "", nil, "").Code)
}

func TestPasswordTooShort422(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	e.do("POST", "/api/auth/password-reset", `{"email":"a@x.test"}`, nil, "")
	raw := e.lastLinkToken("password_reset", "a@x.test")

	// 7 characters but 14 bytes: must be rejected by character count.
	rec := e.do("POST", "/api/auth/password-reset/"+raw, `{"password":"ééééééé"}`, nil, "")
	assert.Equal(t, 422, rec.Code)
	code, msg := errCode(t, rec)
	assert.Equal(t, "password_too_short", code)
	assert.Equal(t, "Password minimal 8 karakter", msg)

	// 8 characters (16 bytes) is accepted.
	assert.Equal(t, 204, e.do("POST", "/api/auth/password-reset/"+raw, `{"password":"éééééééé"}`, nil, "").Code)
}

func TestPasswordResetAlways202AndRevokesSessions(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "member")
	old := e.login("a@x.test", "rahasia123")

	rec := e.do("POST", "/api/auth/password-reset", `{"email":" A@x.test "}`, nil, "")
	assert.Equal(t, 202, rec.Code)
	unknown := e.do("POST", "/api/auth/password-reset", `{"email":"nope@x.test"}`, nil, "")
	assert.Equal(t, 202, unknown.Code)
	assert.Equal(t, rec.Body.String(), unknown.Body.String())
	assert.Equal(t, 1, e.outboxCount("password_reset", "a@x.test"))
	assert.Equal(t, 0, e.outboxCount("password_reset", "nope@x.test"))

	raw := e.lastLinkToken("password_reset", "a@x.test")
	rec = e.do("POST", "/api/auth/password-reset/"+raw, `{"password":"passwordbaru"}`, nil, "")
	require.Equal(t, 204, rec.Code, rec.Body.String())
	assert.Nil(t, cookieOf(rec), "reset does not log in")

	assert.Equal(t, 401, e.do("GET", "/api/me", "", old, "").Code)
	assert.Equal(t, 401, e.do("POST", "/api/auth/login", `{"email":"a@x.test","password":"rahasia123"}`, nil, "").Code)
	e.login("a@x.test", "passwordbaru")

	rec = e.do("POST", "/api/auth/password-reset/"+raw, `{"password":"passwordlain"}`, nil, "")
	assert.Equal(t, 404, rec.Code)
	code, msg := errCode(t, rec)
	assert.Equal(t, "reset_invalid", code)
	assert.Equal(t, "Tautan atur ulang tidak berlaku atau sudah kedaluwarsa", msg)
}

func TestPasswordResetExpiredAndSuperseded(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "member")
	e.do("POST", "/api/auth/password-reset", `{"email":"a@x.test"}`, nil, "")
	first := e.lastLinkToken("password_reset", "a@x.test")
	e.do("POST", "/api/auth/password-reset", `{"email":"a@x.test"}`, nil, "")
	second := e.lastLinkToken("password_reset", "a@x.test")
	require.NotEqual(t, first, second)
	assert.Equal(t, 2, e.outboxCount("password_reset", "a@x.test"))

	assert.Equal(t, 404, e.do("POST", "/api/auth/password-reset/"+first, `{"password":"passwordbaru"}`, nil, "").Code)

	var ok bool
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT expires_at BETWEEN now() + interval '59 minutes' AND now() + interval '1 hour' FROM password_resets WHERE used_at IS NULL`).Scan(&ok))
	assert.True(t, ok)
	_, err := e.pool.Exec(context.Background(), `UPDATE password_resets SET expires_at = now() - interval '1 second'`)
	require.NoError(t, err)
	assert.Equal(t, 404, e.do("POST", "/api/auth/password-reset/"+second, `{"password":"passwordbaru"}`, nil, "").Code)
}

func TestPasswordResetSkipsDeactivatedUser(t *testing.T) {
	e := newEnv(t)
	id := e.user("a@x.test", "Adi", "rahasia123", "member")
	_, err := e.pool.Exec(context.Background(), `UPDATE users SET deactivated_at=now() WHERE id=$1`, id)
	require.NoError(t, err)
	assert.Equal(t, 202, e.do("POST", "/api/auth/password-reset", `{"email":"a@x.test"}`, nil, "").Code)
	assert.Equal(t, 0, e.outboxCount("password_reset", "a@x.test"))
}

func TestPasswordResetThrottledPerAddress(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "member")
	for i := range 4 {
		rec := e.do("POST", "/api/auth/password-reset", `{"email":"a@x.test"}`, nil, "10.0.0.1:1000")
		require.Equal(t, 202, rec.Code, i)
		assert.JSONEq(t, `{"ok":true}`, rec.Body.String())
	}
	assert.Equal(t, 3, e.outboxCount("password_reset", "a@x.test"))
}

func TestPasswordResetThrottleKeepsResponseIdentical(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "member")
	for range 3 {
		require.Equal(t, 202, e.do("POST", "/api/auth/password-reset", `{"email":"a@x.test"}`, nil, "10.0.0.1:1000").Code)
	}
	throttled := e.do("POST", "/api/auth/password-reset", `{"email":"a@x.test"}`, nil, "10.0.0.1:1000")
	unknown := e.do("POST", "/api/auth/password-reset", `{"email":"nope@x.test"}`, nil, "10.0.0.1:1000")
	assert.Equal(t, 202, throttled.Code)
	assert.Equal(t, throttled.Code, unknown.Code)
	assert.Equal(t, unknown.Body.String(), throttled.Body.String())
	assert.Equal(t, 3, e.outboxCount("password_reset", "a@x.test"))
}

func TestPasswordResetRateLimited(t *testing.T) {
	e := newEnv(t)
	for i := range 5 {
		require.Equal(t, 202, e.do("POST", "/api/auth/password-reset", `{"email":"x@x.test"}`, nil, "10.0.0.1:1000").Code, i)
	}
	rec := e.do("POST", "/api/auth/password-reset", `{"email":"x@x.test"}`, nil, "10.0.0.1:1000")
	assert.Equal(t, 429, rec.Code)
	code, _ := errCode(t, rec)
	assert.Equal(t, "rate_limited", code)
	assert.Equal(t, 202, e.do("POST", "/api/auth/password-reset", `{"email":"x@x.test"}`, nil, "10.0.0.2:1000").Code)
}

func TestDeactivateRevokesSessionsAndDisconnects(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	bc := e.login("b@x.test", "rahasia123")

	rec := e.do("DELETE", "/api/users/"+bid.String(), "", ac, "")
	require.Equal(t, 204, rec.Code, rec.Body.String())
	assert.Equal(t, []uuid.UUID{bid}, e.disc.ids)
	assert.Equal(t, 401, e.do("GET", "/api/me", "", bc, "").Code)
	assert.Equal(t, 401, e.do("POST", "/api/auth/login", `{"email":"b@x.test","password":"rahasia123"}`, nil, "").Code)

	rec = e.do("DELETE", "/api/users/"+bid.String(), "", ac, "")
	assert.Equal(t, 404, rec.Code)
	code, _ := errCode(t, rec)
	assert.Equal(t, "user_not_found", code)
	assert.Equal(t, 404, e.do("DELETE", "/api/users/"+uuid.NewString(), "", ac, "").Code)
	assert.Len(t, e.disc.ids, 1)

	list := e.do("GET", "/api/users", "", ac, "")
	require.Equal(t, 200, list.Code)
	assert.NotContains(t, list.Body.String(), "b@x.test")
}

func TestDeactivateSelfAndNonAdmin(t *testing.T) {
	e := newEnv(t)
	aid := e.user("a@x.test", "Adi", "rahasia123", "admin")
	mid := e.user("m@x.test", "Mia", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	mc := e.login("m@x.test", "rahasia123")

	rec := e.do("DELETE", "/api/users/"+aid.String(), "", ac, "")
	assert.Equal(t, 422, rec.Code)
	code, _ := errCode(t, rec)
	assert.Equal(t, "cannot_deactivate_self", code)
	assert.Equal(t, 403, e.do("DELETE", "/api/users/"+mid.String(), "", mc, "").Code)
	assert.Empty(t, e.disc.ids)
}

func TestNilDisconnectorIsNoop(t *testing.T) {
	pool := testutil.NewTestDB(t)
	h := server.New(server.Deps{Pool: pool, BaseURL: baseURL})
	e := &env{t: t, pool: pool, h: h}
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	assert.Equal(t, 204, e.do("DELETE", "/api/users/"+bid.String(), "", ac, "").Code)
}

func TestListUsers(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "member")
	e.user("b@x.test", "Budi", "rahasia123", "admin")
	c := e.login("a@x.test", "rahasia123")
	rec := e.do("GET", "/api/users", "", c, "")
	require.Equal(t, 200, rec.Code)
	var out []map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	require.Len(t, out, 2)
	assert.ElementsMatch(t, []string{"id", "name", "handle", "email", "role", "avatar_color"}, keys(out[0]))
	assert.Equal(t, 401, e.do("GET", "/api/users", "", nil, "").Code)
}

func keys(m map[string]any) []string {
	var k []string
	for x := range m {
		k = append(k, x)
	}
	return k
}

func TestPatchMePreferences(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "member")
	c := e.login("a@x.test", "rahasia123")

	rec := e.do("PATCH", "/api/me", `{"name":"  Adi Baru ","theme":"dark","email_notifications":false}`, c, "")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var out struct {
		User auth.User `json:"user"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	assert.Equal(t, "Adi Baru", out.User.Name)
	assert.Equal(t, "dark", out.User.Theme)
	assert.False(t, out.User.EmailNotifications)

	// Partial update leaves the rest alone.
	rec = e.do("PATCH", "/api/me", `{"theme":"system"}`, c, "")
	require.Equal(t, 200, rec.Code)
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	assert.Equal(t, "Adi Baru", out.User.Name)
	assert.Equal(t, "system", out.User.Theme)
	assert.False(t, out.User.EmailNotifications)

	rec = e.do("PATCH", "/api/me", `{"theme":"neon"}`, c, "")
	assert.Equal(t, 422, rec.Code)
	code, _ := errCode(t, rec)
	assert.Equal(t, "invalid_theme", code)
	for _, body := range []string{`{"name":"   "}`, `{"name":"` + strings.Repeat("x", 101) + `"}`} {
		rec = e.do("PATCH", "/api/me", body, c, "")
		assert.Equal(t, 422, rec.Code, body)
		code, _ = errCode(t, rec)
		assert.Equal(t, "invalid_name", code)
	}
	assert.Equal(t, 401, e.do("PATCH", "/api/me", `{"theme":"dark"}`, nil, "").Code)
}

func TestResetGarbageTokenDoesNotHash(t *testing.T) {
	e := newEnv(t)
	auth.SaturateArgonForTest(t)
	rec := e.do("POST", "/api/auth/password-reset/garbage", `{"password":"rahasia123"}`, nil, "")
	assert.Equal(t, 404, rec.Code)
	code, _ := errCode(t, rec)
	assert.Equal(t, "reset_invalid", code)
}

func TestResetDisconnectsUser(t *testing.T) {
	e := newEnv(t)
	id := e.user("a@x.test", "Adi", "rahasia123", "member")
	e.do("POST", "/api/auth/password-reset", `{"email":"a@x.test"}`, nil, "")
	raw := e.lastLinkToken("password_reset", "a@x.test")
	require.Equal(t, 204, e.do("POST", "/api/auth/password-reset/"+raw, `{"password":"passwordbaru"}`, nil, "").Code)
	assert.Equal(t, []uuid.UUID{id}, e.disc.ids)
	// A failed consume must not disconnect.
	e.do("POST", "/api/auth/password-reset/"+raw, `{"password":"passwordlain"}`, nil, "")
	assert.Len(t, e.disc.ids, 1)
}

func TestDeactivatedAdminInvitesExpire(t *testing.T) {
	e := newEnv(t)
	aid := e.user("a@x.test", "Adi", "rahasia123", "admin")
	e.user("b@x.test", "Budi", "rahasia123", "admin")
	ac := e.login("a@x.test", "rahasia123")
	bc := e.login("b@x.test", "rahasia123")
	raw := e.invite(ac, "n@x.test", "admin")
	require.Equal(t, 204, e.do("DELETE", "/api/users/"+aid.String(), "", bc, "").Code)
	rec := e.do("POST", "/api/invites/"+raw+"/accept", `{"name":"N","password":"rahasia123"}`, nil, "")
	assert.Equal(t, 404, rec.Code)
	code, _ := errCode(t, rec)
	assert.Equal(t, "invite_invalid", code)
}

// Demoting an admin expires the invites they created, like deactivation: a
// pending admin invite would otherwise hand the admin role straight back.
func TestDemoteExpiresPendingInvites(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "admin")
	ac := e.login("a@x.test", "rahasia123")
	bc := e.login("b@x.test", "rahasia123")
	rawAdmin := e.invite(bc, "n@x.test", "admin")
	rawMember := e.invite(bc, "m@x.test", "member")
	rawByA := e.invite(ac, "o@x.test", "member")
	require.Equal(t, 200, e.do("PATCH", "/api/users/"+bid.String(), `{"role":"member"}`, ac, "").Code)
	for _, raw := range []string{rawAdmin, rawMember} {
		rec := e.do("POST", "/api/invites/"+raw+"/accept", `{"name":"N","password":"rahasia123"}`, nil, "")
		assert.Equal(t, 404, rec.Code, rec.Body.String())
		code, _ := errCode(t, rec)
		assert.Equal(t, "invite_invalid", code)
	}
	// Invites from admins who keep the role stay usable.
	rec := e.do("POST", "/api/invites/"+rawByA+"/accept", `{"name":"O","password":"rahasia123"}`, nil, "")
	assert.Equal(t, 201, rec.Code, rec.Body.String())
}

// A promotion (member -> admin) touches no invites.
func TestPromoteKeepsInvites(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	mid := e.user("m@x.test", "Mia", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	raw := e.invite(ac, "n@x.test", "member")
	require.Equal(t, 200, e.do("PATCH", "/api/users/"+mid.String(), `{"role":"admin"}`, ac, "").Code)
	rec := e.do("POST", "/api/invites/"+raw+"/accept", `{"name":"N","password":"rahasia123"}`, nil, "")
	assert.Equal(t, 201, rec.Code, rec.Body.String())
}

// Deactivating the only active member of a private project would leave it
// unreachable for everyone (no admin bypass): 409 last_private_member.
func TestDeactivateSoleActiveMemberOfPrivateProject409(t *testing.T) {
	e := newEnv(t)
	aid := e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "member")
	cid := e.user("c@x.test", "Cici", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	project := func(key, name string) string {
		rec := e.do("POST", "/api/projects", `{"name":"`+name+`","key":"`+key+`","is_private":true}`, ac, "")
		require.Equal(t, 201, rec.Code, rec.Body.String())
		var p struct{ ID string }
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &p))
		return p.ID
	}
	p1, p2 := project("SEC", "Rahasia"), project("HR", "Gaji")
	for _, p := range []string{p1, p2} {
		require.Equal(t, 204, e.do("POST", "/api/projects/"+p+"/members", `{"user_id":"`+bid.String()+`"}`, ac, "").Code)
		require.Equal(t, 204, e.do("DELETE", "/api/projects/"+p+"/members/"+aid.String(), "", ac, "").Code)
	}
	// c is a member of p2 but deactivated: it does not count.
	_, err := e.pool.Exec(context.Background(), `INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, p2, cid)
	require.NoError(t, err)
	_, err = e.pool.Exec(context.Background(), `UPDATE users SET deactivated_at = now() WHERE id = $1`, cid)
	require.NoError(t, err)

	rec := e.do("DELETE", "/api/users/"+bid.String(), "", ac, "")
	require.Equal(t, 409, rec.Code, rec.Body.String())
	code, msg := errCode(t, rec)
	assert.Equal(t, "last_private_member", code)
	// The admin is not a member of either project, so their names stay
	// hidden (private projects never leak, no admin bypass): a count only.
	assert.Equal(t, "Pengguna ini satu-satunya anggota aktif di 2 proyek privat. Tambahkan anggota lain dulu.", msg)
	assert.NotContains(t, rec.Body.String(), "Rahasia")
	assert.NotContains(t, rec.Body.String(), "Gaji")
	assert.Empty(t, e.disc.ids)
	var deactivated bool
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT deactivated_at IS NOT NULL FROM users WHERE id=$1`, bid).Scan(&deactivated))
	assert.False(t, deactivated)

	// Once each project has another active member, deactivation goes through.
	did := e.user("d@x.test", "Dewi", "rahasia123", "member")
	for _, p := range []string{p1, p2} {
		_, err := e.pool.Exec(context.Background(), `INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, p, did)
		require.NoError(t, err)
	}
	rec = e.do("DELETE", "/api/users/"+bid.String(), "", ac, "")
	require.Equal(t, 204, rec.Code, rec.Body.String())
}

func (f *fakeDisc) DisconnectSession(uuid.UUID) {}

// Whatever ends all sessions of a user ends all their collab grants in the
// same transaction, before anybody is told, and nobody else's. The CLI has
// nobody to tell: collab's 60 s re-check closes the connections.
func TestDeactivateAndResetDeleteGrants(t *testing.T) {
	e := newEnv(t)
	hub, notifier := &fakeDisc{}, &fakeDisc{}
	e.h = server.New(server.Deps{Pool: e.pool, BaseURL: baseURL, Mail: mail.NewRenderer("pm-app", baseURL), Disconnector: collab.Fanout{hub, notifier},
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}})
	ctx := context.Background()
	aid := e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	var pages []uuid.UUID
	project := uuid.Must(uuid.NewV7())
	exec := func(q string, args ...any) {
		t.Helper()
		_, err := e.pool.Exec(ctx, q, args...)
		require.NoError(t, err)
	}
	exec(`INSERT INTO projects (id, key, name, created_by) VALUES ($1, 'HAL', 'P', $2)`, project, aid)
	for i := 0; i < 2; i++ {
		pages = append(pages, uuid.Must(uuid.NewV7()))
		exec(`INSERT INTO pages (id, project_id, sort_key) VALUES ($1, $2, 'a')`, pages[i], project)
	}
	count := func(user uuid.UUID) (n int) {
		require.NoError(t, e.pool.QueryRow(ctx, `SELECT count(*) FROM collab_grants WHERE user_id = $1`, user).Scan(&n))
		return n
	}
	left := -1
	notifier.then = func() { left = count(bid) }
	grants := func(password string) {
		t.Helper()
		exec(`DELETE FROM collab_grants`)
		for _, l := range [][2]string{{"b@x.test", password}, {"b@x.test", password}, {"a@x.test", "rahasia123"}} {
			e.login(l[0], l[1])
		}
		for _, p := range pages {
			exec(`INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at)
				SELECT gen_random_uuid(), $1, $2, user_id, id, 'write', now() + interval '12 hours' FROM sessions`, p, project)
		}
		require.GreaterOrEqual(t, count(bid), 4)
		left = -1
	}

	grants("rahasia123")
	mine := count(aid)
	e.do("POST", "/api/auth/password-reset", `{"email":"b@x.test"}`, nil, "")
	require.Equal(t, 204, e.do("POST", "/api/auth/password-reset/"+e.lastLinkToken("password_reset", "b@x.test"), `{"password":"passwordbaru"}`, nil, "").Code)
	assert.Equal(t, 0, left, "reset link: gone before collab is told")
	assert.Equal(t, mine, count(aid), "other users keep theirs")

	grants("passwordbaru")
	require.NoError(t, members.AdminResetPassword(ctx, e.pool, "b@x.test", "lebih-baru"))
	assert.Equal(t, 0, count(bid), "admin reset")
	assert.Equal(t, -1, left)

	grants("lebih-baru")
	require.Equal(t, 204, e.do("DELETE", "/api/users/"+bid.String(), "", ac, "").Code)
	assert.Equal(t, 0, left, "deactivated")
	assert.Positive(t, count(aid))
	assert.Equal(t, []uuid.UUID{bid, bid}, hub.ids)
	assert.Equal(t, []uuid.UUID{bid, bid}, notifier.ids)
}

// `api admin reset-password`: sets the password and revokes every session.
func TestAdminResetPassword(t *testing.T) {
	e := newEnv(t)
	e.user("b@x.test", "Budi", "rahasia123", "member")
	bc := e.login("b@x.test", "rahasia123")
	ctx := context.Background()

	require.NoError(t, members.AdminResetPassword(ctx, e.pool, " B@X.test ", "baru-rahasia"))
	assert.Equal(t, 401, e.do("GET", "/api/me", "", bc, "").Code, "old sessions are revoked")
	assert.Equal(t, 401, e.do("POST", "/api/auth/login", `{"email":"b@x.test","password":"rahasia123"}`, nil, "").Code)
	e.login("b@x.test", "baru-rahasia")

	assert.ErrorIs(t, members.AdminResetPassword(ctx, e.pool, "b@x.test", "pendek"), members.ErrPasswordTooShort)
	assert.ErrorIs(t, members.AdminResetPassword(ctx, e.pool, "nobody@x.test", "rahasia123"), members.ErrUserNotFound)
	_, err := e.pool.Exec(ctx, `UPDATE users SET deactivated_at = now() WHERE email = 'b@x.test'`)
	require.NoError(t, err)
	assert.ErrorIs(t, members.AdminResetPassword(ctx, e.pool, "b@x.test", "rahasia123"), members.ErrUserDeactivated)
}

// `api admin reactivate`: a deactivated user can log in again.
func TestAdminReactivate(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	require.Equal(t, 204, e.do("DELETE", "/api/users/"+bid.String(), "", ac, "").Code)
	assert.Equal(t, 401, e.do("POST", "/api/auth/login", `{"email":"b@x.test","password":"rahasia123"}`, nil, "").Code)
	ctx := context.Background()

	changed, err := members.Reactivate(ctx, e.pool, "B@x.test")
	require.NoError(t, err)
	assert.True(t, changed)
	e.login("b@x.test", "rahasia123")
	list := e.do("GET", "/api/users", "", ac, "")
	assert.Contains(t, list.Body.String(), "b@x.test")

	changed, err = members.Reactivate(ctx, e.pool, "b@x.test")
	require.NoError(t, err)
	assert.False(t, changed, "already active")
	_, err = members.Reactivate(ctx, e.pool, "nobody@x.test")
	assert.ErrorIs(t, err, members.ErrUserNotFound)
}

// ---- Task 10a: role change and the last-admin guard ----

func (e *env) roleOf(id uuid.UUID) string {
	var r string
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT role FROM users WHERE id=$1`, id).Scan(&r))
	return r
}

func TestChangeRoleOnlyAdmin(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	mid := e.user("m@x.test", "Mia", "rahasia123", "member")
	mc := e.login("m@x.test", "rahasia123")
	rec := e.do("PATCH", "/api/users/"+mid.String(), `{"role":"admin"}`, mc, "")
	require.Equal(t, 403, rec.Code, rec.Body.String())
	code, _ := errCode(t, rec)
	assert.Equal(t, "forbidden", code)
	assert.Equal(t, "member", e.roleOf(mid))
}

func TestChangeRolePromoteAndDemote(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	roleInList := func() string {
		rec := e.do("GET", "/api/users", "", ac, "")
		require.Equal(t, 200, rec.Code)
		var us []struct{ ID, Role string }
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &us))
		for _, u := range us {
			if u.ID == bid.String() {
				return u.Role
			}
		}
		return ""
	}
	rec := e.do("PATCH", "/api/users/"+bid.String(), `{"role":"admin"}`, ac, "")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var got map[string]any
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &got))
	assert.ElementsMatch(t, []string{"id", "name", "handle", "email", "role", "avatar_color"}, keys(got))
	assert.Equal(t, "admin", got["role"])
	assert.Equal(t, "admin", roleInList())

	rec = e.do("PATCH", "/api/users/"+bid.String(), `{"role":"member"}`, ac, "")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "member", roleInList())

	// Unchanged role: 200, nothing written.
	rec = e.do("PATCH", "/api/users/"+bid.String(), `{"role":"member"}`, ac, "")
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "member", roleInList())
}

func TestChangeRoleTakesEffectAtOnce(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "admin")
	ac := e.login("a@x.test", "rahasia123")
	bc := e.login("b@x.test", "rahasia123")
	require.Equal(t, 201, e.do("POST", "/api/invites", `{"email":"n1@x.test","role":"member"}`, bc, "").Code)
	require.Equal(t, 200, e.do("PATCH", "/api/users/"+bid.String(), `{"role":"member"}`, ac, "").Code)
	rec := e.do("POST", "/api/invites", `{"email":"n2@x.test","role":"member"}`, bc, "")
	assert.Equal(t, 403, rec.Code, rec.Body.String())
}

func TestChangeRoleDeactivatedUser404(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	require.Equal(t, 204, e.do("DELETE", "/api/users/"+bid.String(), "", ac, "").Code)
	rec := e.do("PATCH", "/api/users/"+bid.String(), `{"role":"admin"}`, ac, "")
	require.Equal(t, 404, rec.Code, rec.Body.String())
	code, msg := errCode(t, rec)
	assert.Equal(t, "user_not_found", code)
	assert.Equal(t, "Pengguna tidak ditemukan", msg)
	assert.Equal(t, "member", e.roleOf(bid))
	assert.Equal(t, 404, e.do("PATCH", "/api/users/"+uuid.NewString(), `{"role":"admin"}`, ac, "").Code)
	assert.Equal(t, 404, e.do("PATCH", "/api/users/not-a-uuid", `{"role":"admin"}`, ac, "").Code)
}

func TestChangeRoleInvalid422(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	for _, body := range []string{`{"role":"owner"}`, `{"role":""}`, `{}`} {
		rec := e.do("PATCH", "/api/users/"+bid.String(), body, ac, "")
		require.Equal(t, 422, rec.Code, body+" "+rec.Body.String())
		code, msg := errCode(t, rec)
		assert.Equal(t, "invalid_role", code)
		assert.Equal(t, "Peran harus admin atau member", msg)
	}
	assert.Equal(t, "member", e.roleOf(bid))
}

func TestDemoteLastAdmin409(t *testing.T) {
	e := newEnv(t)
	aid := e.user("a@x.test", "Adi", "rahasia123", "admin")
	e.user("m@x.test", "Mia", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	rec := e.do("PATCH", "/api/users/"+aid.String(), `{"role":"member"}`, ac, "")
	require.Equal(t, 409, rec.Code, rec.Body.String())
	code, msg := errCode(t, rec)
	assert.Equal(t, "last_admin", code)
	assert.Equal(t, "Harus ada minimal satu admin aktif.", msg)
	assert.Equal(t, "admin", e.roleOf(aid))
}

func TestDeactivateOtherAdminWhileOneRemains(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "admin")
	ac := e.login("a@x.test", "rahasia123")
	assert.Equal(t, 204, e.do("DELETE", "/api/users/"+bid.String(), "", ac, "").Code)
}

// Deterministic race harness (R10): a test transaction holds the admin-set
// lock; the requests under test are started and observed blocked on it
// (pg_locks, advisory, not granted) before the lock is released.

// holdAdminLock takes the admin-set lock in its own transaction and returns the release func.
func (e *env) holdAdminLock() (release func()) {
	e.t.Helper()
	ctx := context.Background()
	tx, err := e.pool.Begin(ctx)
	require.NoError(e.t, err)
	_, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, members.LockAdminSetKey)
	require.NoError(e.t, err)
	released := false
	release = func() {
		if !released {
			released = true
			require.NoError(e.t, tx.Rollback(ctx))
		}
	}
	e.t.Cleanup(release)
	return release
}

// waitBlocked blocks until exactly n sessions wait for the admin-set lock.
func (e *env) waitBlocked(n int) {
	e.t.Helper()
	require.Eventually(e.t, func() bool {
		var c int
		require.NoError(e.t, e.pool.QueryRow(context.Background(),
			`SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted AND classid=0 AND objid=$1::oid AND objsubid=1
			   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
			members.LockAdminSetKey).Scan(&c))
		return c == n
	}, 10*time.Second, 5*time.Millisecond)
}

type call struct {
	method, path, body string
	cookie             *http.Cookie
}

// race fires both calls while the lock is held, waits until both are blocked
// on it, releases it, and returns the responses (each within 5 s: no deadlock).
func (e *env) race(c1, c2 call) [2]*httptest.ResponseRecorder {
	e.t.Helper()
	release := e.holdAdminLock()
	var out [2]*httptest.ResponseRecorder
	done := make(chan int, 2)
	for i, c := range []call{c1, c2} {
		go func() { out[i] = e.do(c.method, c.path, c.body, c.cookie, ""); done <- i }()
	}
	e.waitBlocked(2)
	release()
	for range 2 {
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			e.t.Fatal("request did not finish within 5s: deadlock?")
		}
	}
	return out
}

func codesOf(t *testing.T, recs [2]*httptest.ResponseRecorder) (okN, lastAdminN int) {
	t.Helper()
	for _, r := range recs {
		switch {
		case r.Code == 200 || r.Code == 204:
			okN++
		case r.Code == 409:
			code, _ := errCode(t, r)
			if code == "last_admin" {
				lastAdminN++
			}
		}
	}
	return
}

func (e *env) activeAdmins() int {
	var n int
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM users WHERE role='admin' AND deactivated_at IS NULL`).Scan(&n))
	return n
}

func TestConcurrentMutualDemotionKeepsOneAdmin(t *testing.T) {
	e := newEnv(t)
	aid := e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "admin")
	ac := e.login("a@x.test", "rahasia123")
	bc := e.login("b@x.test", "rahasia123")
	for round := 0; round < 20; round++ {
		_, err := e.pool.Exec(context.Background(), `UPDATE users SET role='admin' WHERE id = ANY($1)`, []uuid.UUID{aid, bid})
		require.NoError(t, err)
		recs := e.race(
			call{"PATCH", "/api/users/" + bid.String(), `{"role":"member"}`, ac},
			call{"PATCH", "/api/users/" + aid.String(), `{"role":"member"}`, bc},
		)
		okN, la := codesOf(t, recs)
		require.Equal(t, 1, okN, "round %d: %s | %s", round, recs[0].Body.String(), recs[1].Body.String())
		require.Equal(t, 1, la, "round %d", round)
		require.Equal(t, 1, e.activeAdmins(), "round %d", round)
	}
}

func TestConcurrentMutualDeactivationKeepsOneAdmin(t *testing.T) {
	e := newEnv(t)
	aid := e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "admin")
	ac := e.login("a@x.test", "rahasia123")
	bc := e.login("b@x.test", "rahasia123")
	recs := e.race(
		call{"DELETE", "/api/users/" + bid.String(), "", ac},
		call{"DELETE", "/api/users/" + aid.String(), "", bc},
	)
	okN, la := codesOf(t, recs)
	assert.Equal(t, 1, okN, "%s | %s", recs[0].Body.String(), recs[1].Body.String())
	assert.Equal(t, 1, la)
	assert.Equal(t, 1, e.activeAdmins())
}

func TestConcurrentDeactivateAndDemoteKeepsOneAdmin(t *testing.T) {
	e := newEnv(t)
	aid := e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "admin")
	ac := e.login("a@x.test", "rahasia123")
	bc := e.login("b@x.test", "rahasia123")
	recs := e.race(
		call{"DELETE", "/api/users/" + bid.String(), "", ac},
		call{"PATCH", "/api/users/" + aid.String(), `{"role":"member"}`, bc},
	)
	okN, la := codesOf(t, recs)
	assert.Equal(t, 1, okN, "%s | %s", recs[0].Body.String(), recs[1].Body.String())
	assert.Equal(t, 1, la)
	assert.Equal(t, 1, e.activeAdmins())
}

func TestChangeRoleInvalidRoleByMemberStill403(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	mid := e.user("m@x.test", "Mia", "rahasia123", "member")
	mc := e.login("m@x.test", "rahasia123")
	rec := e.do("PATCH", "/api/users/"+mid.String(), `{"role":"owner"}`, mc, "")
	require.Equal(t, 403, rec.Code, rec.Body.String())
}

// raceOrdered starts c1, waits until it is queued on the admin-set lock, then
// starts c2 and waits for it too (waiters are granted in queue order), so the
// outcome order is observed, not assumed.
func (e *env) raceOrdered(c1, c2 call) [2]*httptest.ResponseRecorder {
	e.t.Helper()
	release := e.holdAdminLock()
	var out [2]*httptest.ResponseRecorder
	done := make(chan int, 2)
	for i, c := range []call{c1, c2} {
		go func() { out[i] = e.do(c.method, c.path, c.body, c.cookie, ""); done <- i }()
		e.waitBlocked(i + 1)
	}
	release()
	for range 2 {
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			e.t.Fatal("request did not finish within 5s: deadlock?")
		}
	}
	return out
}

// A demoted admin's in-flight requests (authorised before the demotion
// committed) must not re-promote anyone.
func TestDemotedActorCannotRepromoteInFlight(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "admin")
	cid := e.user("c@x.test", "Cici", "rahasia123", "member")
	ac := e.login("a@x.test", "rahasia123")
	bc := e.login("b@x.test", "rahasia123")
	recs := e.raceOrdered(
		call{"PATCH", "/api/users/" + bid.String(), `{"role":"member"}`, ac},
		call{"PATCH", "/api/users/" + bid.String(), `{"role":"admin"}`, bc},
	)
	assert.Equal(t, 200, recs[0].Code, recs[0].Body.String())
	assert.Equal(t, 403, recs[1].Code, recs[1].Body.String())
	assert.Equal(t, "member", e.roleOf(bid))

	// Same for promoting an accomplice, and for deactivating.
	_, err := e.pool.Exec(context.Background(), `UPDATE users SET role='admin' WHERE id=$1`, bid)
	require.NoError(t, err)
	recs = e.raceOrdered(
		call{"PATCH", "/api/users/" + bid.String(), `{"role":"member"}`, ac},
		call{"PATCH", "/api/users/" + cid.String(), `{"role":"admin"}`, bc},
	)
	assert.Equal(t, 200, recs[0].Code)
	assert.Equal(t, 403, recs[1].Code, recs[1].Body.String())
	assert.Equal(t, "member", e.roleOf(cid))

	_, err = e.pool.Exec(context.Background(), `UPDATE users SET role='admin' WHERE id=$1`, bid)
	require.NoError(t, err)
	recs = e.raceOrdered(
		call{"PATCH", "/api/users/" + bid.String(), `{"role":"member"}`, ac},
		call{"DELETE", "/api/users/" + cid.String(), "", bc},
	)
	assert.Equal(t, 200, recs[0].Code)
	assert.Equal(t, 403, recs[1].Code, recs[1].Body.String())
	var deactivated int
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM users WHERE id=$1 AND deactivated_at IS NOT NULL`, cid).Scan(&deactivated))
	assert.Equal(t, 0, deactivated)
}

// An invite authorised before the inviter's demotion committed must not be
// created afterwards: createInvite re-checks the actor under the admin-set lock.
func TestDemotedActorCannotInviteInFlight(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "admin")
	bid := e.user("b@x.test", "Budi", "rahasia123", "admin")
	ac := e.login("a@x.test", "rahasia123")
	bc := e.login("b@x.test", "rahasia123")
	recs := e.raceOrdered(
		call{"PATCH", "/api/users/" + bid.String(), `{"role":"member"}`, ac},
		call{"POST", "/api/invites", `{"email":"m2@luar.test","role":"admin"}`, bc},
	)
	assert.Equal(t, 200, recs[0].Code, recs[0].Body.String())
	require.Equal(t, 403, recs[1].Code, recs[1].Body.String())
	code, _ := errCode(t, recs[1])
	assert.Equal(t, "forbidden", code)
	var n int
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT count(*) FROM invites WHERE email='m2@luar.test'`).Scan(&n))
	assert.Equal(t, 0, n)
	assert.Equal(t, 0, e.outboxCount("invite", "m2@luar.test"))
}

func (e *env) patchMe(c *http.Cookie, body string) (int, auth.User) {
	e.t.Helper()
	rec := e.do("PATCH", "/api/me", body, c, "")
	var out struct {
		User auth.User `json:"user"`
	}
	if rec.Code == 200 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out))
	}
	return rec.Code, out.User
}

// storedPrefs returns the stored email_notify_kinds and the legacy
// email_notifications value a fresh GET /api/me derives from them (the
// column itself is dropped in 0024; the JSON key stays, R27).
func (e *env) storedPrefs(id uuid.UUID, c *http.Cookie) ([]string, bool) {
	e.t.Helper()
	var kinds []string
	require.NoError(e.t, e.pool.QueryRow(context.Background(),
		`SELECT email_notify_kinds FROM users WHERE id=$1`, id).Scan(&kinds))
	rec := e.do("GET", "/api/me", "", c, "")
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var out struct {
		User struct {
			EmailNotifications *bool `json:"email_notifications"`
		} `json:"user"`
	}
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out))
	require.NotNil(e.t, out.User.EmailNotifications, "GET /api/me keeps the email_notifications key")
	return kinds, *out.User.EmailNotifications
}

func TestPatchMeEmailNotifyKinds(t *testing.T) {
	e := newEnv(t)
	id := e.user("a@x.test", "Adi", "rahasia123", "member")
	c := e.login("a@x.test", "rahasia123")

	code, u := e.patchMe(c, `{"email_notify_kinds":["status_changed","assigned","assigned"]}`)
	require.Equal(t, 200, code)
	assert.Equal(t, []string{"assigned", "status_changed"}, u.EmailNotifyKinds)
	assert.True(t, u.EmailNotifications)
	kinds, legacy := e.storedPrefs(id, c)
	assert.Equal(t, []string{"assigned", "status_changed"}, kinds)
	assert.True(t, legacy)

	// A patch without the field leaves the kinds alone.
	code, u = e.patchMe(c, `{"theme":"dark"}`)
	require.Equal(t, 200, code)
	assert.Equal(t, []string{"assigned", "status_changed"}, u.EmailNotifyKinds)
}

func TestPatchMeEmptyKindsTurnsLegacyFlagOff(t *testing.T) {
	e := newEnv(t)
	id := e.user("a@x.test", "Adi", "rahasia123", "member")
	c := e.login("a@x.test", "rahasia123")

	code, u := e.patchMe(c, `{"email_notify_kinds":[]}`)
	require.Equal(t, 200, code)
	assert.NotNil(t, u.EmailNotifyKinds)
	assert.Empty(t, u.EmailNotifyKinds)
	assert.False(t, u.EmailNotifications)
	kinds, legacy := e.storedPrefs(id, c)
	assert.Empty(t, kinds)
	assert.False(t, legacy)
}

func TestPatchMeLegacyAlias(t *testing.T) {
	e := newEnv(t)
	id := e.user("a@x.test", "Adi", "rahasia123", "member")
	c := e.login("a@x.test", "rahasia123")

	code, u := e.patchMe(c, `{"email_notifications":false}`)
	require.Equal(t, 200, code)
	assert.Empty(t, u.EmailNotifyKinds)
	assert.NotNil(t, u.EmailNotifyKinds)
	assert.False(t, u.EmailNotifications)

	code, u = e.patchMe(c, `{"email_notifications":true}`)
	require.Equal(t, 200, code)
	assert.Equal(t, members.DefaultEmailKinds, u.EmailNotifyKinds)
	assert.True(t, u.EmailNotifications)
	kinds, legacy := e.storedPrefs(id, c)
	assert.Equal(t, members.DefaultEmailKinds, kinds)
	assert.True(t, legacy)

	// When both are present the kinds win.
	code, u = e.patchMe(c, `{"email_notifications":false,"email_notify_kinds":["commented"]}`)
	require.Equal(t, 200, code)
	assert.Equal(t, []string{"commented"}, u.EmailNotifyKinds)
	assert.True(t, u.EmailNotifications)
}

func TestPatchMeUnknownKind422(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "member")
	c := e.login("a@x.test", "rahasia123")
	rec := e.do("PATCH", "/api/me", `{"email_notify_kinds":["assigned","sms"]}`, c, "")
	require.Equal(t, 422, rec.Code)
	code, msg := errCode(t, rec)
	assert.Equal(t, "invalid_email_notify_kinds", code)
	assert.Equal(t, "Jenis notifikasi email tidak dikenal", msg)
}

func TestGetMeReturnsBothFields(t *testing.T) {
	e := newEnv(t)
	e.user("a@x.test", "Adi", "rahasia123", "member")
	c := e.login("a@x.test", "rahasia123")
	rec := e.do("GET", "/api/me", "", c, "")
	require.Equal(t, 200, rec.Code)
	var raw struct {
		User map[string]any `json:"user"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	assert.Equal(t, true, raw.User["email_notifications"])
	assert.Equal(t, []any{"assigned", "mentioned", "requester_replied"}, raw.User["email_notify_kinds"])

	// Login returns them too.
	rec = e.do("POST", "/api/auth/login", `{"email":"a@x.test","password":"rahasia123"}`, nil, "")
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	assert.Equal(t, []any{"assigned", "mentioned", "requester_replied"}, raw.User["email_notify_kinds"])
}

func TestMeEmailNotificationsDerivedFromKinds(t *testing.T) {
	e := newEnv(t)
	id := e.user("a@x.test", "Adi", "rahasia123", "member")
	c := e.login("a@x.test", "rahasia123")

	code, u := e.patchMe(c, `{"email_notify_kinds":[]}`)
	require.Equal(t, 200, code)
	assert.False(t, u.EmailNotifications)
	kinds, legacy := e.storedPrefs(id, c)
	assert.Empty(t, kinds)
	assert.False(t, legacy)

	code, u = e.patchMe(c, `{"email_notifications":true}`)
	require.Equal(t, 200, code)
	assert.True(t, u.EmailNotifications)
	assert.Equal(t, []string{"assigned", "mentioned", "requester_replied"}, u.EmailNotifyKinds)
	kinds, legacy = e.storedPrefs(id, c)
	assert.Equal(t, []string{"assigned", "mentioned", "requester_replied"}, kinds)
	assert.True(t, legacy)
}

// Every event that ends a user's sessions ends their API tokens too (G33, G72).
func TestRevokeOnDeactivateResetReactivate(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	e.user("adm@x.test", "Admin", "rahasia123", "admin")
	admin := e.login("adm@x.test", "rahasia123")
	reason := func(raw string) string {
		t.Helper()
		var r *string
		require.NoError(t, e.pool.QueryRow(ctx, `SELECT revoke_reason FROM api_tokens WHERE token_hash = $1 AND (revoked_at IS NULL) = (revoke_reason IS NULL)`,
			token.Hash(raw)).Scan(&r))
		if r == nil {
			return ""
		}
		return *r
	}
	insert := func(id uuid.UUID) string { return testutil.InsertAPIToken(t, e.pool, id, testutil.TokenOpts{}) }

	a := e.user("a@x.test", "A", "rahasia123", "member")
	other := insert(e.user("lain@x.test", "Lain", "rahasia123", "member"))
	tok := insert(a)
	require.Equal(t, 204, e.do("DELETE", "/api/users/"+a.String(), "", admin, "").Code)
	assert.Equal(t, "deactivated", reason(tok))

	// A token the Fase 2 image left active on a deactivated account.
	leftover := insert(a)
	changed, err := members.Reactivate(ctx, e.pool, "a@x.test")
	require.NoError(t, err)
	require.True(t, changed)
	assert.Equal(t, "deactivated", reason(leftover))

	tok = insert(a)
	changed, err = members.Reactivate(ctx, e.pool, "a@x.test")
	require.NoError(t, err)
	require.False(t, changed)
	assert.Empty(t, reason(tok), "reactivating an active user changes nothing")

	require.Equal(t, 202, e.do("POST", "/api/auth/password-reset", `{"email":"a@x.test"}`, nil, "").Code)
	link := e.lastLinkToken("password_reset", "a@x.test")
	require.Equal(t, 204, e.do("POST", "/api/auth/password-reset/"+link, `{"password":"rahasia456"}`, nil, "").Code)
	assert.Equal(t, "password", reason(tok))

	tok = insert(a)
	require.NoError(t, members.AdminResetPassword(ctx, e.pool, "a@x.test", "rahasia789"))
	assert.Equal(t, "password", reason(tok))
	assert.Equal(t, "deactivated", reason(leftover), "an earlier reason is kept")
	assert.Empty(t, reason(other), "other users keep their tokens")
}
