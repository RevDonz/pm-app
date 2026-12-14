package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/apitokens"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/mutation"
	"pmapp/internal/realtime"
	"pmapp/internal/server"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
	"pmapp/internal/token"
)

// commentBody is a valid POST /api/items/{id}/comments body.
const commentBody = `{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"lewat token"}]}]}}`

// tokenEnv is an api with an admin (e.UID, a member of every project it
// created), a public project P, a private project and one item of P.
type tokenEnv struct {
	*apienv.Env
	Private apienv.Project
	Item    uuid.UUID
}

func newTokenEnv(t *testing.T) *tokenEnv {
	t.Helper()
	e := apienv.New(t, "TOK", nil)
	te := &tokenEnv{Env: e}
	te.Private = e.Project(e.C, "PRV", true)
	te.Item = e.Create("Satu").ID
	return te
}

func (e *tokenEnv) token(user uuid.UUID, o testutil.TokenOpts) string {
	e.T.Helper()
	return testutil.InsertAPIToken(e.T, e.Pool, user, o)
}

func (e *tokenEnv) cookie() string { return e.C.Name + "=" + e.C.Value }

type route struct{ method, pattern string }

func walk(t *testing.T, h http.Handler) []route {
	t.Helper()
	rs, ok := h.(chi.Routes)
	require.True(t, ok, "server.New returns a chi router")
	var out []route
	require.NoError(t, chi.Walk(rs, func(method, pattern string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		out = append(out, route{method, pattern})
		return nil
	}))
	require.Greater(t, len(out), 50, "chi.Walk found the api routes")
	return out
}

func inTable(rt route) bool {
	return slices.ContainsFunc(server.TokenRoutes, func(tr auth.TokenRoute) bool {
		return tr.Method == rt.method && tr.Pattern == rt.pattern
	})
}

// fill turns a route pattern into a request path with ids of seeded rows.
func (e *tokenEnv) fill(pattern string) string {
	id := uuid.Must(uuid.NewV7()).String()
	switch {
	case strings.HasPrefix(pattern, "/api/projects/"):
		id = e.P.ID.String()
	case strings.HasPrefix(pattern, "/api/items/"):
		id = e.Item.String()
	case strings.HasPrefix(pattern, "/api/users/"):
		id = e.UID.String()
	}
	p := strings.ReplaceAll(pattern, "{id}", id)
	p = strings.ReplaceAll(p, "{userId}", e.UID.String())
	p = strings.ReplaceAll(p, "{token}", "abcdef")
	return strings.TrimSuffix(strings.ReplaceAll(p, "/*", "/"), "*")
}

func code(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	if rec.Body.Len() == 0 {
		return ""
	}
	return apienv.ErrOf(t, rec).Code
}

func TestEveryRouteOutsideTableRejectsToken(t *testing.T) {
	e := newTokenEnv(t)
	for _, scope := range []string{auth.ScopeWrite, auth.ScopeRead} {
		raw := e.token(e.UID, testutil.TokenOpts{Scope: scope})
		checked := 0
		for _, rt := range walk(t, e.H) {
			if inTable(rt) || rt.pattern == "/mcp" { // the token door of its own: internal/mcpserver
				continue
			}
			checked++
			rec := e.DoToken(rt.method, e.fill(rt.pattern), "{}", raw)
			c := code(t, rec)
			ok := rec.Code == http.StatusUnauthorized ||
				(rec.Code == http.StatusForbidden && (c == "token_not_allowed" || (scope == auth.ScopeRead && c == "token_read_only")))
			assert.True(t, ok, "%s token, %s %s: %d %s", scope, rt.method, rt.pattern, rec.Code, rec.Body.String())
		}
		assert.Greater(t, checked, 40)
	}
}

func TestTableEntriesAreRegisteredRoutes(t *testing.T) {
	e := newTokenEnv(t)
	routes := walk(t, e.H)
	seen := map[string]bool{}
	for _, tr := range server.TokenRoutes {
		key := tr.Method + " " + tr.Pattern
		assert.False(t, seen[key], "duplicate table entry %s", key)
		seen[key] = true
		assert.True(t, slices.Contains(routes, route{tr.Method, tr.Pattern}), "table entry %s is not a registered route", key)
		want := auth.ScopeWrite
		if tr.Method == http.MethodGet {
			want = auth.ScopeRead
		}
		assert.Equal(t, want, tr.Scope, "scope of %s", key)
	}
}

func TestReadTokenCannotWrite(t *testing.T) {
	e := newTokenEnv(t)
	raw := e.token(e.UID, testutil.TokenOpts{Scope: auth.ScopeRead})
	writes := 0
	for _, tr := range server.TokenRoutes {
		if tr.Scope != auth.ScopeWrite {
			continue
		}
		writes++
		rec := e.DoToken(tr.Method, e.fill(tr.Pattern), "{}", raw)
		require.Equal(t, http.StatusForbidden, rec.Code, "%s %s: %s", tr.Method, tr.Pattern, rec.Body.String())
		assert.Equal(t, apienv.APIErr{Code: "token_read_only", Message: "Token ini hanya boleh membaca."}, apienv.ErrOf(t, rec))
	}
	assert.Equal(t, 6, writes)
	// the same token reads
	rec := e.DoToken("GET", "/api/projects", "", raw)
	assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
}

func projectIDs(t *testing.T, rec *httptest.ResponseRecorder) []uuid.UUID {
	t.Helper()
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var ps []struct {
		ID uuid.UUID `json:"id"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &ps), rec.Body.String())
	ids := make([]uuid.UUID, 0, len(ps))
	for _, p := range ps {
		ids = append(ids, p.ID)
	}
	return ids
}

func TestBearerIgnoresSessionCookie(t *testing.T) {
	e := newTokenEnv(t)
	admin := e.token(e.UID, testutil.TokenOpts{})
	rec := e.DoToken("GET", "/api/users", "", admin, "Cookie", e.cookie())
	require.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())
	assert.Equal(t, apienv.APIErr{Code: "token_not_allowed", Message: "Endpoint ini tidak tersedia lewat token API."}, apienv.ErrOf(t, rec))

	// The admin's cookie sees P and the private project; the member's token sees only P.
	assert.ElementsMatch(t, []uuid.UUID{e.P.ID, e.Private.ID}, projectIDs(t, e.Do("GET", "/api/projects", "", e.C)))
	m := e.User("m@x.test", "Anggota", "member")
	pub := e.token(m, testutil.TokenOpts{ProjectIDs: []uuid.UUID{e.P.ID}})
	assert.Equal(t, []uuid.UUID{e.P.ID}, projectIDs(t, e.DoToken("GET", "/api/projects", "", pub, "Cookie", e.cookie(), "Origin", apienv.BaseURL)))
}

func TestBrokenBearerDoesNotFallBackToCookie(t *testing.T) {
	e := newTokenEnv(t)
	for _, method := range []string{"GET", "POST"} {
		path := "/api/me"
		if method == "POST" {
			path = "/api/items/" + e.Item.String() + "/comments"
		}
		rec := e.DoToken(method, path, commentBody, "pm_garbage", "Cookie", e.cookie(), "Origin", apienv.BaseURL)
		require.Equal(t, http.StatusUnauthorized, rec.Code, rec.Body.String())
		assert.Equal(t, apienv.APIErr{Code: "invalid_token", Message: "Token tidak valid atau sudah dicabut."}, apienv.ErrOf(t, rec))
	}
	assert.Zero(t, e.Count(`SELECT count(*) FROM comments`))
}

func TestBasicAuthIsServedAsSession(t *testing.T) {
	e := newTokenEnv(t)
	basic := []string{"Authorization", "Basic dXNlcjpwYXNz"}
	rec := e.Do("GET", "/api/me", "", e.C, basic...)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), e.UID.String())

	path := "/api/items/" + e.Item.String() + "/comments"
	rec = e.Do("POST", path, commentBody, e.C, basic...)
	assert.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())

	rec = e.DoToken("POST", path, commentBody, "", "Authorization", "Basic dXNlcjpwYXNz", "Cookie", e.cookie())
	require.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())
	assert.Equal(t, "bad_origin", code(t, rec))
}

func TestCookieWithoutOriginStillRejected(t *testing.T) {
	e := newTokenEnv(t)
	rec := e.DoToken("POST", "/api/items/"+e.Item.String()+"/comments", commentBody, "", "Cookie", e.cookie())
	require.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())
	assert.Equal(t, "bad_origin", code(t, rec))
	assert.Zero(t, e.Count(`SELECT count(*) FROM comments`))
}

func TestPublicRoutesRejectToken(t *testing.T) {
	e := newTokenEnv(t)
	raw := e.token(e.UID, testutil.TokenOpts{})
	for _, rt := range []route{
		{"POST", "/api/auth/login"},
		{"POST", "/api/auth/logout"},
		{"GET", "/api/invites/abcdef"},
		{"POST", "/api/invites/abcdef/accept"},
		{"POST", "/api/auth/password-reset"},
		{"POST", "/api/auth/password-reset/abcdef"},
		{"GET", "/api/r/abcdef/"},
		{"POST", "/api/r/abcdef/reply"},
		{"GET", "/api/healthz"},
	} {
		body := `{"email":"a@x.test","password":"rahasia123"}`
		rec := e.DoToken(rt.method, rt.pattern, body, raw, "Origin", apienv.BaseURL)
		require.Equal(t, http.StatusForbidden, rec.Code, "%s %s: %s", rt.method, rt.pattern, rec.Body.String())
		assert.Equal(t, "token_not_allowed", code(t, rec), "%s %s", rt.method, rt.pattern)
		assert.Empty(t, rec.Result().Cookies(), "%s %s sets no cookie", rt.method, rt.pattern)
	}
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM sessions`), "login through a token made no session")
}

func TestTokenSkipsOriginOnlyWhenValid(t *testing.T) {
	e := newTokenEnv(t)
	raw := e.token(e.UID, testutil.TokenOpts{})
	path := "/api/items/" + e.Item.String() + "/comments"
	rec := e.DoToken("POST", path, commentBody, raw)
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())

	bad, _ := token.NewAPI() // well-formed, never issued
	rec = e.DoToken("POST", path, commentBody, bad)
	require.Equal(t, http.StatusUnauthorized, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_token", code(t, rec))
	assert.Equal(t, 1, e.Count(`SELECT count(*) FROM comments`))
}

func TestTokenRequestHasNoCookieDownstream(t *testing.T) {
	e := newTokenEnv(t)
	raw := e.token(e.UID, testutil.TokenOpts{})
	var gotCookie string
	var gotUser auth.User
	r := chi.NewRouter()
	r.Use(auth.Principal(apitokens.NewStore(e.Pool), apienv.BaseURL, nil))
	r.HandleFunc("/probe", func(w http.ResponseWriter, r *http.Request) {
		gotCookie = r.Header.Get("Cookie")
		gotUser, _ = auth.UserFrom(r.Context())
		w.WriteHeader(http.StatusNoContent)
	})
	for _, method := range []string{"GET", "POST"} {
		req := httptest.NewRequest(method, "/probe", nil)
		req.Header.Set("Authorization", "Bearer "+raw)
		req.Header.Set("Cookie", e.cookie()+"; other=1")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
		assert.Empty(t, gotCookie, method)
		require.NotNil(t, gotUser.Token, method)
		assert.Equal(t, e.UID, gotUser.ID)
		assert.Equal(t, "member", gotUser.Role)
	}
	// Without a Bearer header the cookie passes through untouched.
	req := httptest.NewRequest("GET", "/probe", nil)
	req.Header.Set("Cookie", e.cookie())
	rec := httptest.NewRecorder()
	gotUser = auth.User{}
	r.ServeHTTP(rec, req)
	assert.Equal(t, e.cookie(), gotCookie)
	assert.Nil(t, gotUser.Token)
}

func requestFrom(h http.Handler, ip, method, path, authz string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, nil)
	req.RemoteAddr = ip + ":4000"
	if authz != "" {
		req.Header.Set("Authorization", authz)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestInvalidTokenRateLimitedPerIP(t *testing.T) {
	e := newTokenEnv(t)
	for i := range auth.InvalidTokenPerMinutePerIP {
		bad, _ := token.NewAPI()
		rec := requestFrom(e.H, "198.51.100.7", "GET", "/api/projects", "Bearer "+bad)
		require.Equal(t, http.StatusUnauthorized, rec.Code, "attempt %d", i+1)
	}
	bad, _ := token.NewAPI()
	rec := requestFrom(e.H, "198.51.100.7", "GET", "/api/projects", "Bearer "+bad)
	require.Equal(t, http.StatusTooManyRequests, rec.Code, rec.Body.String())
	assert.Equal(t, "rate_limited", code(t, rec))
	secs, err := strconv.Atoi(rec.Header().Get("Retry-After"))
	require.NoError(t, err)
	assert.Positive(t, secs)
	// a malformed value costs no lookup and is neither limited nor counted
	rec = requestFrom(e.H, "198.51.100.7", "GET", "/api/projects", "Bearer pm_x")
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Equal(t, `Bearer error="invalid_token"`, rec.Header().Get("WWW-Authenticate"))
	// another IP is not
	rec = requestFrom(e.H, "198.51.100.8", "GET", "/api/projects", "Bearer "+bad)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
	// session requests from the limited IP are not affected
	req := httptest.NewRequest("GET", "/api/me", nil)
	req.RemoteAddr = "198.51.100.7:4000"
	req.AddCookie(e.C)
	rec = httptest.NewRecorder()
	e.H.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusOK, rec.Code)
}

// AppSec M-1: behind one NAT, a cron that keeps using a revoked token fills
// the IP's invalid_token budget; a valid token used recently from that IP
// keeps working (it still gets its lookup, so a revocation would apply).
func TestRevokedTokenCronDoesNotLockOutValidToken(t *testing.T) {
	e := newTokenEnv(t)
	const nat = "198.51.100.30"
	valid := e.token(e.UID, testutil.TokenOpts{})
	require.Equal(t, http.StatusOK, requestFrom(e.H, nat, "GET", "/api/projects", "Bearer "+valid).Code)

	revoked := e.token(e.UID, testutil.TokenOpts{})
	e.Exec(`UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user' WHERE token_hash = $1`, token.Hash(revoked))
	for i := range auth.InvalidTokenPerMinutePerIP {
		rec := requestFrom(e.H, nat, "GET", "/api/projects", "Bearer "+revoked)
		require.Equal(t, http.StatusUnauthorized, rec.Code, "cron run %d", i+1)
	}
	require.Equal(t, http.StatusTooManyRequests, requestFrom(e.H, nat, "GET", "/api/projects", "Bearer "+revoked).Code)

	rec := requestFrom(e.H, nat, "GET", "/api/projects", "Bearer "+valid)
	assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	rec = requestFrom(e.H, nat, "POST", "/api/items/"+e.Item.String()+"/comments", "Bearer "+valid)
	assert.NotEqual(t, http.StatusTooManyRequests, rec.Code)

	// Revoking the valid token applies at once, from the limited IP too.
	e.Exec(`UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user' WHERE token_hash = $1`, token.Hash(valid))
	rec = requestFrom(e.H, nat, "GET", "/api/projects", "Bearer "+valid)
	assert.Equal(t, http.StatusUnauthorized, rec.Code, rec.Body.String())
	assert.Equal(t, "invalid_token", code(t, rec))
}

func TestTokenRateLimits(t *testing.T) {
	e := newTokenEnv(t)
	// One token: 600 requests a minute, then 429 with Retry-After.
	one := e.token(e.UID, testutil.TokenOpts{})
	for i := range auth.TokenRequestsPerMinute {
		rec := e.DoToken("GET", "/api/users", "", one) // 403 token_not_allowed, but counted
		require.NotEqual(t, http.StatusTooManyRequests, rec.Code, "request %d", i+1)
	}
	rec := e.DoToken("GET", "/api/users", "", one)
	require.Equal(t, http.StatusTooManyRequests, rec.Code, rec.Body.String())
	assert.Equal(t, "rate_limited", code(t, rec))
	secs, err := strconv.Atoi(rec.Header().Get("Retry-After"))
	require.NoError(t, err)
	assert.True(t, secs >= 1 && secs <= 60, "Retry-After %d", secs)

	// One user: 1200 requests a minute over all tokens. Two tokens use up
	// their own 600 each; the 1201st request overall (a third token, under
	// its own limit) is refused by the per-user limit.
	u := e.User("tokens@x.test", "Banyak Token", "member")
	toks := []string{
		e.token(u, testutil.TokenOpts{}), e.token(u, testutil.TokenOpts{}), e.token(u, testutil.TokenOpts{}),
	}
	for _, raw := range toks[:2] {
		for i := range auth.TokenRequestsPerMinute {
			rec := e.DoToken("GET", "/api/users", "", raw)
			require.NotEqual(t, http.StatusTooManyRequests, rec.Code, "request %d", i+1)
		}
	}
	require.Equal(t, auth.UserTokenRequestsPerMinute, 2*auth.TokenRequestsPerMinute)
	rec = e.DoToken("GET", "/api/users", "", toks[2])
	require.Equal(t, http.StatusTooManyRequests, rec.Code, rec.Body.String())
	assert.Equal(t, "rate_limited", code(t, rec))
	assert.NotEmpty(t, rec.Header().Get("Retry-After"))
}

func TestTokenErrorCodes(t *testing.T) {
	e := newTokenEnv(t)
	expired := e.token(e.UID, testutil.TokenOpts{})
	e.Exec(`UPDATE api_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1`, token.Hash(expired))
	rec := e.DoToken("GET", "/api/projects", "", expired)
	require.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "token_expired", Message: "Token sudah kedaluwarsa. Buat token baru di Pengaturan."}, apienv.ErrOf(t, rec))
	assert.Equal(t, `Bearer error="invalid_token"`, rec.Header().Get("WWW-Authenticate"))

	revoked := e.token(e.UID, testutil.TokenOpts{})
	e.Exec(`UPDATE api_tokens SET revoked_at = now(), revoke_reason = 'user' WHERE token_hash = $1`, token.Hash(revoked))
	rec = e.DoToken("GET", "/api/projects", "", revoked)
	require.Equal(t, http.StatusUnauthorized, rec.Code)
	assert.Equal(t, apienv.APIErr{Code: "invalid_token", Message: "Token tidak valid atau sudah dicabut."}, apienv.ErrOf(t, rec))

	// The scheme is case-insensitive; the token itself is not.
	live := e.token(e.UID, testutil.TokenOpts{})
	for _, scheme := range []string{"bearer", "BEARER", "Bearer"} {
		rec = e.DoToken("GET", "/api/projects", "", "", "Authorization", scheme+" "+live)
		assert.Equal(t, http.StatusOK, rec.Code, scheme)
	}
	rec = e.DoToken("GET", "/api/projects", "", "", "Authorization", "Bearer "+strings.ToUpper(live))
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
}

func TestWebsocketRejectsBearer(t *testing.T) {
	e := newTokenEnv(t)
	h := server.New(server.Deps{Pool: e.Pool, BaseURL: apienv.BaseURL, Hub: realtime.NewHub(e.Pool)})
	raw := e.token(e.UID, testutil.TokenOpts{})
	for _, authz := range []string{"Bearer " + raw, "bearer pm_garbage", "Bearer\t" + raw} {
		req := httptest.NewRequest("GET", "/ws", nil)
		req.Header.Set("Origin", apienv.BaseURL)
		req.Header.Set("Authorization", authz)
		req.AddCookie(e.C)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		require.Equal(t, http.StatusUnauthorized, rec.Code, rec.Body.String())
		assert.Equal(t, "unauthenticated", code(t, rec))
	}
}

func TestAdminRoutesRejectAdminsToken(t *testing.T) {
	e := newTokenEnv(t)
	raw := e.token(e.UID, testutil.TokenOpts{}) // the owner is an admin
	for _, rt := range []route{
		{"POST", "/api/invites"},                                  // auth.RequireAdmin
		{"PATCH", "/api/users/" + e.UID.String()},                 // auth.RequireAdmin
		{"POST", "/api/projects/" + e.P.ID.String() + "/archive"}, // mutation.RequireAdminProject
		{"PATCH", "/api/projects/" + e.P.ID.String()},
	} {
		rec := e.DoToken(rt.method, rt.pattern, `{"email":"n@x.test","role":"member"}`, raw)
		require.Equal(t, http.StatusForbidden, rec.Code, "%s %s: %s", rt.method, rt.pattern, rec.Body.String())
		assert.Equal(t, "token_not_allowed", code(t, rec), "%s %s", rt.method, rt.pattern)
	}
	assert.Zero(t, e.Count(`SELECT count(*) FROM invites`))
	assert.Zero(t, e.Count(`SELECT count(*) FROM projects WHERE archived_at IS NOT NULL`))

	// Second layer: RequireAdminProject itself refuses a token principal,
	// before it locks or reads the project.
	u, err := apitokens.NewStore(e.Pool).LookupToken(context.Background(), raw)
	require.NoError(t, err)
	u.Role = "admin" // even if a caller ever forgot the member downgrade
	require.NoError(t, db.WithTx(context.Background(), e.Pool, func(ctx context.Context, tx pgx.Tx) error {
		herr := mutation.RequireAdminProject(ctx, tx, u, e.P.ID)
		require.NotNil(t, herr)
		assert.Equal(t, http.StatusForbidden, herr.Status)
		assert.Equal(t, "token_not_allowed", herr.Code)
		return nil
	}))
}

func TestLogsNeverContainToken(t *testing.T) {
	e := newTokenEnv(t)
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })

	raw := e.token(e.UID, testutil.TokenOpts{})
	bad, _ := token.NewAPI()
	e.DoToken("GET", "/api/projects", "", bad)
	e.DoToken("GET", "/api/projects", "", raw)
	e.DoToken("GET", "/api/users", "", raw)
	e.DoToken("POST", "/api/items/"+e.Item.String()+"/comments", commentBody, raw)
	// a lookup that fails on the database side is logged, without the token
	failing := server.New(server.Deps{Pool: e.Pool, BaseURL: apienv.BaseURL, Tokens: failingLookup{}})
	req := httptest.NewRequest("GET", "/api/projects", nil)
	req.Header.Set("Authorization", "Bearer "+raw)
	rec := httptest.NewRecorder()
	failing.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusInternalServerError, rec.Code)

	logs := buf.String()
	require.NotEmpty(t, logs, "the failing lookup was logged")
	assert.NotContains(t, logs, "pm_")
	assert.NotContains(t, logs, raw[3:12])
	assert.NotContains(t, strings.ToLower(logs), "authorization")
	assert.NotContains(t, strings.ToLower(logs), "bearer")
}

type failingLookup struct{}

func (failingLookup) LookupToken(context.Context, string) (auth.User, error) {
	return auth.User{}, fmt.Errorf("db down")
}
func (failingLookup) RecordUse(uuid.UUID, string) {}

func TestLastUsedRecordedAsync(t *testing.T) {
	e := newTokenEnv(t)
	store := apitokens.NewStore(e.Pool)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { store.RunUsage(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	h := server.New(server.Deps{Pool: e.Pool, BaseURL: apienv.BaseURL, Tokens: store})

	raw := e.token(e.UID, testutil.TokenOpts{})
	rec := requestFrom(h, "203.0.113.9", "GET", "/api/projects", "Bearer "+raw)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var ip *string
	require.Eventually(t, func() bool {
		var used *time.Time
		require.NoError(t, e.Pool.QueryRow(context.Background(),
			`SELECT last_used_at, host(last_used_ip) FROM api_tokens WHERE token_hash = $1`, token.Hash(raw)).Scan(&used, &ip))
		return used != nil
	}, 2*time.Second, 20*time.Millisecond)
	require.NotNil(t, ip)
	assert.Equal(t, "203.0.113.9", *ip)

	// At most one write per token per minute.
	e.Exec(`UPDATE api_tokens SET last_used_at = NULL WHERE token_hash = $1`, token.Hash(raw))
	rec = requestFrom(h, "203.0.113.9", "GET", "/api/projects", "Bearer "+raw)
	require.Equal(t, http.StatusOK, rec.Code)
	time.Sleep(300 * time.Millisecond)
	assert.Zero(t, e.Count(`SELECT count(*) FROM api_tokens WHERE token_hash = $1 AND last_used_at IS NOT NULL`, token.Hash(raw)))
}

// TestTokenAuthOverheadP95 is the §8 budget: token authentication adds at
// most 5 ms at p95 over a session request. Opt-in (PM_TOKEN_BENCH=1).
func TestTokenAuthOverheadP95(t *testing.T) {
	if os.Getenv("PM_TOKEN_BENCH") != "1" {
		t.Skip("set PM_TOKEN_BENCH=1")
	}
	e := newTokenEnv(t)
	// Distinct users per token, so the per-user limit is never reached.
	const n = 1000
	toks := make([]string, 0, n/500+1)
	for i := 0; i <= n/500; i++ {
		toks = append(toks, e.token(e.User(fmt.Sprintf("bench%d@x.test", i), "Bench", "member"), testutil.TokenOpts{}))
	}
	p95 := func(do func(i int) *httptest.ResponseRecorder) time.Duration {
		d := make([]time.Duration, n)
		for i := range n {
			start := time.Now()
			rec := do(i)
			d[i] = time.Since(start)
			require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
		}
		slices.Sort(d)
		return d[n*95/100]
	}
	for i := range 50 { // warm up both paths
		e.Do("GET", "/api/projects", "", e.C)
		e.DoToken("GET", "/api/projects", "", toks[i%len(toks)])
	}
	cookie := p95(func(int) *httptest.ResponseRecorder { return e.Do("GET", "/api/projects", "", e.C) })
	tok := p95(func(i int) *httptest.ResponseRecorder { return e.DoToken("GET", "/api/projects", "", toks[i/500]) })
	t.Logf("p95 GET /api/projects: cookie %v, token %v", cookie, tok)
	assert.LessOrEqual(t, tok-cookie, 5*time.Millisecond)
}
