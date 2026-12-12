package auth_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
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
	"pmapp/internal/server"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

func newUser(t *testing.T, pool *pgxpool.Pool, email, name, password string) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	err := db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		id, err = auth.CreateUser(ctx, tx, auth.NewUser{Email: email, Name: name, Password: password, Role: "member"})
		return err
	})
	require.NoError(t, err)
	return id
}

func newServer(t *testing.T, pool *pgxpool.Pool) http.Handler {
	t.Helper()
	return server.New(server.Deps{
		Pool:           pool,
		BaseURL:        baseURL,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
}

func login(h http.Handler, email, password, remote string) *httptest.ResponseRecorder {
	body := `{"email":` + jsonStr(email) + `,"password":` + jsonStr(password) + `}`
	req := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("Content-Type", "application/json")
	if remote != "" {
		req.RemoteAddr = remote
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func jsonStr(s string) string { b, _ := json.Marshal(s); return string(b) }

func sessionCookie(rec *httptest.ResponseRecorder) *http.Cookie {
	for _, c := range rec.Result().Cookies() {
		if c.Name == "pm_session" {
			return c
		}
	}
	return nil
}

func TestSessionCreateLookupRevoke(t *testing.T) {
	pool := testutil.NewTestDB(t)
	uid := newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	s := auth.NewSessions(pool)
	ctx := context.Background()

	raw, err := s.Create(ctx, uid)
	require.NoError(t, err)

	u, _, err := s.Lookup(ctx, raw)
	require.NoError(t, err)
	assert.Equal(t, uid, u.ID)
	assert.Equal(t, "a@x.test", u.Email)
	assert.Equal(t, "member", u.Role)

	// only the hash is stored
	var n int
	require.NoError(t, pool.QueryRow(ctx, `SELECT count(*) FROM sessions WHERE token_hash = $1`, []byte(raw)).Scan(&n))
	assert.Zero(t, n)

	_, err = s.Revoke(ctx, raw)
	require.NoError(t, err)
	_, _, err = s.Lookup(ctx, raw)
	assert.ErrorIs(t, err, auth.ErrUnauthenticated)
}

func TestSessionLookupUnknownToken(t *testing.T) {
	pool := testutil.NewTestDB(t)
	_, _, err := auth.NewSessions(pool).Lookup(context.Background(), "nope")
	assert.ErrorIs(t, err, auth.ErrUnauthenticated)
}

func TestSessionExpired(t *testing.T) {
	pool := testutil.NewTestDB(t)
	uid := newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	s := auth.NewSessions(pool)
	ctx := context.Background()
	raw, err := s.Create(ctx, uid)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `UPDATE sessions SET expires_at = now() - interval '1 second'`)
	require.NoError(t, err)
	_, _, err = s.Lookup(ctx, raw)
	assert.ErrorIs(t, err, auth.ErrUnauthenticated)
}

func TestSessionSlidesOnlyWhenOlderThanADay(t *testing.T) {
	pool := testutil.NewTestDB(t)
	uid := newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	s := auth.NewSessions(pool)
	ctx := context.Background()
	raw, err := s.Create(ctx, uid)
	require.NoError(t, err)

	expiry := func() time.Time {
		var e time.Time
		require.NoError(t, pool.QueryRow(ctx, `SELECT expires_at FROM sessions`).Scan(&e))
		return e
	}
	before := expiry()

	_, _, err = s.Lookup(ctx, raw) // fresh: no write
	require.NoError(t, err)
	assert.Equal(t, before, expiry())

	_, err = pool.Exec(ctx, `UPDATE sessions SET last_seen_at = now() - interval '2 days', expires_at = now() + interval '10 days'`)
	require.NoError(t, err)
	_, _, err = s.Lookup(ctx, raw)
	require.NoError(t, err)
	assert.WithinDuration(t, time.Now().Add(30*24*time.Hour), expiry(), time.Minute)
	var seen time.Time
	require.NoError(t, pool.QueryRow(ctx, `SELECT last_seen_at FROM sessions`).Scan(&seen))
	assert.WithinDuration(t, time.Now(), seen, time.Minute)
}

func TestSessionIgnoresDeactivatedUser(t *testing.T) {
	pool := testutil.NewTestDB(t)
	uid := newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	s := auth.NewSessions(pool)
	ctx := context.Background()
	raw, err := s.Create(ctx, uid)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `UPDATE users SET deactivated_at = now()`)
	require.NoError(t, err)
	_, _, err = s.Lookup(ctx, raw)
	assert.ErrorIs(t, err, auth.ErrUnauthenticated)
}

func TestRevokeAllForUser(t *testing.T) {
	pool := testutil.NewTestDB(t)
	uid := newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	other := newUser(t, pool, "b@x.test", "Budi", "rahasia123")
	s := auth.NewSessions(pool)
	ctx := context.Background()
	r1, _ := s.Create(ctx, uid)
	r2, _ := s.Create(ctx, uid)
	r3, _ := s.Create(ctx, other)
	require.NoError(t, db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		return s.RevokeAllForUser(ctx, tx, uid)
	}))
	for _, r := range []string{r1, r2} {
		_, _, err := s.Lookup(ctx, r)
		assert.ErrorIs(t, err, auth.ErrUnauthenticated)
	}
	_, _, err := s.Lookup(ctx, r3)
	assert.NoError(t, err)
}

func TestLoginSetsHttpOnlyCookie(t *testing.T) {
	pool := testutil.NewTestDB(t)
	newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	h := newServer(t, pool)

	rec := login(h, "  A@X.test ", "rahasia123", "")
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	c := sessionCookie(rec)
	require.NotNil(t, c)
	assert.True(t, c.HttpOnly)
	assert.Equal(t, http.SameSiteLaxMode, c.SameSite)
	assert.Equal(t, "/", c.Path)
	assert.False(t, c.Secure)
	assert.Equal(t, 30*24*3600, c.MaxAge)
	assert.NotEmpty(t, c.Value)
	assert.NotContains(t, rec.Body.String(), "password")
	var body struct {
		User struct {
			Email, Name, Handle, Role string
		} `json:"user"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, "a@x.test", body.User.Email)
	assert.Equal(t, "ani", body.User.Handle)

	// the cookie opens /api/me
	req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	req.AddCookie(c)
	me := httptest.NewRecorder()
	h.ServeHTTP(me, req)
	require.Equal(t, http.StatusOK, me.Code)
	assert.Contains(t, me.Body.String(), `"email":"a@x.test"`)
}

func TestLoginCookieSecureWhenConfigured(t *testing.T) {
	pool := testutil.NewTestDB(t)
	newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	h := server.New(server.Deps{Pool: pool, BaseURL: baseURL, CookieSecure: true})
	c := sessionCookie(login(h, "a@x.test", "rahasia123", ""))
	require.NotNil(t, c)
	assert.True(t, c.Secure)
}

func TestLoginWrongPassword401(t *testing.T) {
	pool := testutil.NewTestDB(t)
	newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	h := newServer(t, pool)
	want := `{"error":{"code":"invalid_credentials","message":"Email atau password salah"}}`

	rec := login(h, "a@x.test", "salah", "")
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.JSONEq(t, want, rec.Body.String())
	assert.Nil(t, sessionCookie(rec))

	// unknown email gives the identical response
	rec = login(h, "tidak@ada.test", "salah", "")
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.JSONEq(t, want, rec.Body.String())
}

func TestLoginRateLimited(t *testing.T) {
	pool := testutil.NewTestDB(t)
	newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	h := newServer(t, pool)
	for i := 0; i < 10; i++ {
		rec := login(h, "a@x.test", "salah", "")
		require.Equal(t, http.StatusUnauthorized, rec.Code, "attempt %d", i+1)
	}
	rec := login(h, "a@x.test", "rahasia123", "")
	assert.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.JSONEq(t, `{"error":{"code":"rate_limited","message":"Terlalu banyak percobaan. Coba lagi sebentar lagi."}}`, rec.Body.String())

	// key is IP+email: another email from the same IP and the same email from another IP still work
	assert.Equal(t, http.StatusUnauthorized, login(h, "lain@x.test", "salah", "").Code)
	assert.Equal(t, http.StatusOK, login(h, "a@x.test", "rahasia123", "10.9.9.9:1234").Code)
}

func TestLoginRateLimitCannotBeEvadedWithSpoofedXFF(t *testing.T) {
	pool := testutil.NewTestDB(t)
	h := newServer(t, pool)
	for i := 0; i < 10; i++ {
		login(h, "a@x.test", "salah", "203.0.113.5:1000")
	}
	body := `{"email":"a@x.test","password":"salah"}`
	req := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(body))
	req.Header.Set("Origin", baseURL)
	req.Header.Set("X-Forwarded-For", "1.2.3.4")
	req.RemoteAddr = "203.0.113.5:1000" // untrusted peer: XFF ignored
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusTooManyRequests, rec.Code)
}

func TestDeactivatedUserCannotLogin(t *testing.T) {
	pool := testutil.NewTestDB(t)
	newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	_, err := pool.Exec(context.Background(), `UPDATE users SET deactivated_at = now()`)
	require.NoError(t, err)
	rec := login(newServer(t, pool), "a@x.test", "rahasia123", "")
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Contains(t, rec.Body.String(), "invalid_credentials")
	assert.Nil(t, sessionCookie(rec))
}

func TestLoginRejectsBadInput(t *testing.T) {
	pool := testutil.NewTestDB(t)
	h := newServer(t, pool)
	req := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(`{bad`))
	req.Header.Set("Origin", baseURL)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusBadRequest, rec.Code)
}

func TestLogoutRevokesAndClearsCookie(t *testing.T) {
	pool := testutil.NewTestDB(t)
	newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	h := newServer(t, pool)
	c := sessionCookie(login(h, "a@x.test", "rahasia123", ""))
	require.NotNil(t, c)

	logout := func(cookie *http.Cookie) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
		req.Header.Set("Origin", baseURL)
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	rec := logout(c)
	assert.Equal(t, http.StatusNoContent, rec.Code)
	cleared := sessionCookie(rec)
	require.NotNil(t, cleared)
	assert.Equal(t, -1, cleared.MaxAge)

	req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
	req.AddCookie(c)
	me := httptest.NewRecorder()
	h.ServeHTTP(me, req)
	assert.Equal(t, http.StatusUnauthorized, me.Code)

	// already-invalid session (and no cookie at all) still clear the cookie
	for _, ck := range []*http.Cookie{c, nil} {
		rec = logout(ck)
		assert.Equal(t, http.StatusNoContent, rec.Code)
		require.NotNil(t, sessionCookie(rec))
		assert.Equal(t, -1, sessionCookie(rec).MaxAge)
	}
}

type fakeSessionDisc struct {
	mu   sync.Mutex
	ids  []uuid.UUID
	then func() // may be nil
}

func (f *fakeSessionDisc) DisconnectSession(id uuid.UUID) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ids = append(f.ids, id)
	if f.then != nil {
		f.then()
	}
}

func TestLogoutCallsSessionDisconnector(t *testing.T) {
	pool := testutil.NewTestDB(t)
	uid := newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	disc := &fakeSessionDisc{}
	h := server.New(server.Deps{
		Pool: pool, BaseURL: baseURL, SessionDisconnector: disc,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	sessions := auth.NewSessions(pool)
	raw, err := sessions.Create(context.Background(), uid)
	require.NoError(t, err)
	_, id, _, err := sessions.LookupSession(context.Background(), raw)
	require.NoError(t, err)

	logout := func(cookie *http.Cookie) {
		req := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
		req.Header.Set("Origin", baseURL)
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		require.Equal(t, http.StatusNoContent, rec.Code)
	}
	logout(nil) // no cookie: nothing to disconnect
	assert.Empty(t, disc.ids)
	logout(&http.Cookie{Name: auth.CookieName, Value: raw})
	assert.Equal(t, []uuid.UUID{id}, disc.ids)
	logout(&http.Cookie{Name: auth.CookieName, Value: raw}) // already revoked: no row, no call
	assert.Len(t, disc.ids, 1)
}

func (f *fakeSessionDisc) DisconnectUser(uuid.UUID) {}

// addGrant gives a session a live collab grant on a new page.
func addGrant(t *testing.T, pool *pgxpool.Pool, user, session uuid.UUID) {
	t.Helper()
	ctx := context.Background()
	project, page := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	_, err := pool.Exec(ctx, `INSERT INTO projects (id, key, name, created_by) VALUES ($1, $2, 'P', $3)`, project, "K"+strings.ToUpper(project.String()[28:]), user)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO pages (id, project_id, sort_key) VALUES ($1, $2, 'a')`, page, project)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at)
		VALUES ($1, $2, $3, $4, $5, 'write', now() + interval '12 hours')`, uuid.Must(uuid.NewV7()), page, project, user, session)
	require.NoError(t, err)
}

func grantSessions(t *testing.T, pool *pgxpool.Pool) []uuid.UUID {
	t.Helper()
	rows, err := pool.Query(context.Background(), `SELECT session_id FROM collab_grants ORDER BY id`)
	require.NoError(t, err)
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	require.NoError(t, err)
	return ids
}

// Logout takes the session's collab grants with it, in one transaction and
// before anybody is told; the user's other sessions keep theirs.
func TestLogoutDeletesSessionGrants(t *testing.T) {
	pool := testutil.NewTestDB(t)
	uid := newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	hub, notifier := &fakeSessionDisc{}, &fakeSessionDisc{}
	var left []uuid.UUID
	notifier.then = func() { left = grantSessions(t, pool) }
	h := server.New(server.Deps{Pool: pool, BaseURL: baseURL, SessionDisconnector: collab.Fanout{hub, notifier}})
	sessions, ctx := auth.NewSessions(pool), context.Background()
	open := func() (string, uuid.UUID) {
		raw, err := sessions.Create(ctx, uid)
		require.NoError(t, err)
		id, err := sessions.SessionID(ctx, raw)
		require.NoError(t, err)
		return raw, id
	}
	raw, id := open()
	_, other := open()
	addGrant(t, pool, uid, id)
	addGrant(t, pool, uid, other)
	addGrant(t, pool, uid, id)

	req := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
	req.Header.Set("Origin", baseURL)
	req.AddCookie(&http.Cookie{Name: auth.CookieName, Value: raw})
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	require.Equal(t, http.StatusNoContent, rec.Code)
	assert.Equal(t, []uuid.UUID{other}, left, "gone before collab is told")
	assert.Equal(t, []uuid.UUID{id}, hub.ids)
	assert.Equal(t, []uuid.UUID{id}, notifier.ids)
}

// Closing the tab right after "Keluar" ends the request, not the logout.
func TestLogoutSurvivesClientHangup(t *testing.T) {
	pool := testutil.NewTestDB(t)
	uid := newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	disc := &fakeSessionDisc{}
	h := server.New(server.Deps{Pool: pool, BaseURL: baseURL, SessionDisconnector: disc})
	sessions, ctx := auth.NewSessions(pool), context.Background()
	raw, err := sessions.Create(ctx, uid)
	require.NoError(t, err)
	gone, cancel := context.WithCancel(ctx)
	cancel()
	req := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil).WithContext(gone)
	req.Header.Set("Origin", baseURL)
	req.AddCookie(&http.Cookie{Name: auth.CookieName, Value: raw})
	h.ServeHTTP(httptest.NewRecorder(), req)
	_, err = sessions.SessionID(ctx, raw)
	assert.ErrorIs(t, err, auth.ErrUnauthenticated)
	assert.Len(t, disc.ids, 1)
}

// If the grants cannot be deleted the session stays too: never a revoked
// session whose grants live on.
func TestRevokeIsAtomic(t *testing.T) {
	pool := testutil.NewTestDB(t)
	uid := newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	sessions, ctx := auth.NewSessions(pool), context.Background()
	raw, err := sessions.Create(ctx, uid)
	require.NoError(t, err)
	id, err := sessions.SessionID(ctx, raw)
	require.NoError(t, err)
	addGrant(t, pool, uid, id)
	_, err = pool.Exec(ctx, `CREATE FUNCTION test_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`)
	require.NoError(t, err)
	_, err = pool.Exec(ctx, `CREATE TRIGGER test_boom BEFORE DELETE ON collab_grants FOR EACH ROW EXECUTE FUNCTION test_boom()`)
	require.NoError(t, err)
	got, err := sessions.Revoke(ctx, raw)
	assert.Error(t, err)
	assert.Equal(t, uuid.Nil, got)
	_, err = sessions.SessionID(ctx, raw)
	assert.NoError(t, err)
}

func TestMeUnauthenticated(t *testing.T) {
	pool := testutil.NewTestDB(t)
	rec := httptest.NewRecorder()
	newServer(t, pool).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/me", nil))
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.JSONEq(t, `{"error":{"code":"unauthenticated","message":"Silakan masuk terlebih dahulu"}}`, rec.Body.String())
}

func TestRequireAdmin(t *testing.T) {
	pool := testutil.NewTestDB(t)
	uid := newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	s := auth.NewSessions(pool)
	raw, err := s.Create(context.Background(), uid)
	require.NoError(t, err)

	h := auth.RequireUser(s)(auth.RequireAdmin(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})))
	call := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.AddCookie(&http.Cookie{Name: "pm_session", Value: raw})
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	rec := call()
	assert.Equal(t, http.StatusForbidden, rec.Code)
	assert.JSONEq(t, `{"error":{"code":"forbidden","message":"Anda tidak punya akses"}}`, rec.Body.String())

	_, err = pool.Exec(context.Background(), `UPDATE users SET role = 'admin'`)
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, call().Code)
}

func TestDeriveHandleAndUniqueness(t *testing.T) {
	assert.Equal(t, "budi_santoso", auth.DeriveHandle("Budi Santoso"))
	assert.Equal(t, "a_b_c", auth.DeriveHandle("A.B-C"))
	assert.Equal(t, "user", auth.DeriveHandle(""))

	pool := testutil.NewTestDB(t)
	newUser(t, pool, "a@x.test", "Budi Santoso", "rahasia123")
	newUser(t, pool, "b@x.test", "Budi  Santoso", "rahasia123") // different base
	newUser(t, pool, "c@x.test", "budi santoso", "rahasia123")  // same base -> suffix
	rows, err := pool.Query(context.Background(), `SELECT handle FROM users ORDER BY created_at, handle`)
	require.NoError(t, err)
	defer rows.Close()
	var got []string
	for rows.Next() {
		var h string
		require.NoError(t, rows.Scan(&h))
		got = append(got, h)
	}
	assert.ElementsMatch(t, []string{"budi_santoso", "budi__santoso", "budi_santoso2"}, got)
}

func TestCreateUserRejectsDuplicateEmail(t *testing.T) {
	pool := testutil.NewTestDB(t)
	newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	err := db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
		_, err := auth.CreateUser(ctx, tx, auth.NewUser{Email: "A@X.test", Name: "Lain", Password: "rahasia123", Role: "member"})
		return err
	})
	assert.ErrorIs(t, err, auth.ErrEmailTaken)
}

func TestCreateUserValidates(t *testing.T) {
	pool := testutil.NewTestDB(t)
	for _, nu := range []auth.NewUser{
		{Email: "bukan-email", Name: "A", Password: "rahasia123", Role: "member"},
		{Email: "a@x.test", Name: "A", Password: "pendek", Role: "member"},
		{Email: "a@x.test", Name: " ", Password: "rahasia123", Role: "member"},
		{Email: "a@x.test", Name: "A", Password: "rahasia123", Role: "root"},
	} {
		err := db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
			_, err := auth.CreateUser(ctx, tx, nu)
			return err
		})
		assert.Error(t, err, "%+v", nu)
	}
}

func TestCookieReissuedOnlyWhenSessionSlides(t *testing.T) {
	pool := testutil.NewTestDB(t)
	newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	h := newServer(t, pool)
	c := sessionCookie(login(h, "a@x.test", "rahasia123", ""))
	require.NotNil(t, c)
	me := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/me", nil)
		req.AddCookie(c)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		require.Equal(t, http.StatusOK, rec.Code)
		return rec
	}
	assert.Nil(t, sessionCookie(me()), "fresh session: no Set-Cookie")

	_, err := pool.Exec(context.Background(), `UPDATE sessions SET last_seen_at = now() - interval '2 days'`)
	require.NoError(t, err)
	re := sessionCookie(me())
	require.NotNil(t, re)
	assert.Equal(t, 2592000, re.MaxAge)
	assert.Equal(t, c.Value, re.Value)
	assert.True(t, re.HttpOnly)
	assert.Equal(t, http.SameSiteLaxMode, re.SameSite)
	assert.Equal(t, "/", re.Path)
	assert.Nil(t, sessionCookie(me()), "slid once, not again")
}

func TestLoginPerIPLimitAcrossEmails(t *testing.T) {
	pool := testutil.NewTestDB(t)
	h := newServer(t, pool)
	for i := 0; i < 30; i++ {
		rec := login(h, fmt.Sprintf("u%d@x.test", i), "salah", "")
		require.Equal(t, http.StatusUnauthorized, rec.Code, "attempt %d", i+1)
	}
	rec := login(h, "u99@x.test", "salah", "")
	assert.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Contains(t, rec.Body.String(), "rate_limited")
	assert.Equal(t, http.StatusUnauthorized, login(h, "u1@x.test", "salah", "10.9.9.9:1").Code, "other IP unaffected")
}

func TestLoginRejectsOverlongEmail(t *testing.T) {
	pool := testutil.NewTestDB(t)
	h := newServer(t, pool)
	long := strings.Repeat("a", 250) + "@x.test"
	rec := login(h, long, "salah", "")
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Contains(t, rec.Body.String(), "invalid_credentials")
}

func TestLoginServerBusyWhenArgonSaturated(t *testing.T) {
	pool := testutil.NewTestDB(t)
	newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	h := newServer(t, pool)
	defer auth.SaturateArgon()()

	body := `{"email":"a@x.test","password":"rahasia123"}`
	for _, email := range []string{"a@x.test", "tidak@ada.test"} { // real user and dummy-hash path
		req := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(strings.Replace(body, "a@x.test", email, 1)))
		req.Header.Set("Origin", baseURL)
		ctx, cancel := context.WithTimeout(req.Context(), 50*time.Millisecond)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req.WithContext(ctx))
		cancel()
		assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
		assert.JSONEq(t, `{"error":{"code":"server_busy","message":"Server sedang sibuk, coba lagi"}}`, rec.Body.String())
	}
}

func TestCreateUserHandleRaceRetries(t *testing.T) {
	pool := testutil.NewTestDB(t)
	const n = 16
	ids := make([]uuid.UUID, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[i] = db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
				var err error
				ids[i], err = auth.CreateUser(ctx, tx, auth.NewUser{
					Email: fmt.Sprintf("u%d@x.test", i), Name: "Budi Santoso", Password: "rahasia123", Role: "member"})
				return err
			})
		}()
	}
	wg.Wait()
	for i, err := range errs {
		require.NoError(t, err, "user %d", i)
	}
	var distinct int
	require.NoError(t, pool.QueryRow(context.Background(), `SELECT count(DISTINCT handle) FROM users`).Scan(&distinct))
	assert.Equal(t, n, distinct)
}

func TestCreateUserAvatarColorFromPalette(t *testing.T) {
	pool := testutil.NewTestDB(t)
	id := newUser(t, pool, "a@x.test", "Ani", "rahasia123")
	var c string
	require.NoError(t, pool.QueryRow(context.Background(), `SELECT avatar_color FROM users WHERE id=$1`, id).Scan(&c))
	assert.Contains(t, []string{"#5b4cf0", "#047857", "#b42318", "#1760b8", "#9a5506", "#7a2e98", "#0e7490", "#334155"}, c)
}

func TestCreateUserPasswordLengthCountsCharacters(t *testing.T) {
	pool := testutil.NewTestDB(t)
	create := func(email, pw string) error {
		return db.WithTx(context.Background(), pool, func(ctx context.Context, tx pgx.Tx) error {
			_, err := auth.CreateUser(ctx, tx, auth.NewUser{Email: email, Name: "A", Password: pw, Role: "member"})
			return err
		})
	}
	assert.ErrorIs(t, create("a@x.test", "ééééééé"), auth.ErrPasswordTooShort)
	assert.NoError(t, create("b@x.test", "éééééééé"))
}
