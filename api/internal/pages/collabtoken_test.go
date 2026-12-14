package pages_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"flag"
	"net/http"
	"net/http/httptest"
	"os"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/pages"
	"pmapp/internal/server"
	"pmapp/internal/token"
)

var updateVector = flag.Bool("update", false, "rewrite testdata/collab-token-vector.json")

// Distinct test secrets, one per direction (≥ 32 bytes each).
var (
	testTokenSecret    = []byte("collab-token-secret-for-tests-0123456789")
	testCollabToAPI    = []byte("collab-to-api-secret-for-tests-0123456789")
	testAPIToCollab    = []byte("api-to-collab-secret-for-tests-0123456789")
	vectorPath         = "testdata/collab-token-vector.json"
	collabEnabledDepsF = func(d *server.Deps) {
		d.Collab = pages.CollabConfig{TokenSecret: testTokenSecret, Enabled: true}
	}
)

func newCollabEnv(t *testing.T) *env { return newEnvWith(t, collabEnabledDepsF) }

type tokenResp struct {
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expires_at"`
	URL       string    `json:"url"`
	Document  string    `json:"document"`
	Mode      string    `json:"mode"`
}

func (e *env) collabToken(id uuid.UUID, c *http.Cookie) (*httptest.ResponseRecorder, tokenResp) {
	e.t.Helper()
	rec := e.do("POST", "/api/pages/"+id.String()+"/collab-token", "", c)
	var r tokenResp
	if rec.Code == 200 {
		require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &r))
	}
	return rec, r
}

// sessionOf is the id of the session behind a login cookie.
func (e *env) sessionOf(c *http.Cookie) uuid.UUID {
	e.t.Helper()
	var id uuid.UUID
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT id FROM sessions WHERE token_hash = $1`, token.Hash(c.Value)).Scan(&id))
	return id
}

// splitToken checks the v1.<payload>.<mac> shape and the MAC, and returns the
// decoded payload.
func splitToken(t *testing.T, tok string, secret []byte) []byte {
	t.Helper()
	parts := strings.Split(tok, ".")
	require.Len(t, parts, 3)
	assert.Equal(t, "v1", parts[0])
	for _, p := range parts[1:] {
		assert.NotContains(t, p, "=", "base64url without padding")
		assert.NotContains(t, p, "+")
		assert.NotContains(t, p, "/")
	}
	m := hmac.New(sha256.New, secret)
	m.Write([]byte("v1." + parts[1]))
	assert.Equal(t, base64.RawURLEncoding.EncodeToString(m.Sum(nil)), parts[2], "MAC = HMAC-SHA256(secret, \"v1.<payload>\")")
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	require.NoError(t, err)
	return payload
}

func TestCollabTokenFormat(t *testing.T) {
	e := newCollabEnv(t)
	p := e.create(`{"title":"Kolaborasi"}`)
	before := time.Now()
	rec, r := e.collabToken(p.ID, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	payload := splitToken(t, r.Token, testTokenSecret)

	var raw map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(payload, &raw))
	var keys []string
	for k := range raw {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	assert.Equal(t, []string{"exp", "jti", "m", "pid", "prj", "sid", "uid"}, keys)
	assert.True(t, strings.HasPrefix(string(payload), `{"pid":`), "Go's field order: pid, prj, uid, sid, m, exp, jti")

	var c pages.CollabClaims
	require.NoError(t, json.Unmarshal(payload, &c))
	assert.Equal(t, p.ID, c.PageID)
	assert.Equal(t, e.pid, c.ProjectID)
	assert.Equal(t, e.admin, c.UserID)
	assert.Equal(t, e.sessionOf(e.c), c.SessionID)
	assert.Equal(t, "w", c.Mode)
	assert.InDelta(t, before.Add(pages.CollabTokenTTL).Unix(), c.Exp, 2)
	assert.Equal(t, c.Exp, r.ExpiresAt.Unix())
	jti, err := base64.RawURLEncoding.DecodeString(c.JTI)
	require.NoError(t, err)
	assert.Len(t, jti, 16)
	for _, id := range []string{`"pid"`, `"prj"`, `"uid"`, `"sid"`} {
		v := string(raw[strings.Trim(id, `"`)])
		assert.Equal(t, strings.ToLower(v), v, "lowercase UUIDs: collab compares them case-sensitively")
	}

	// Every token has its own jti.
	_, r2 := e.collabToken(p.ID, e.c)
	var c2 pages.CollabClaims
	require.NoError(t, json.Unmarshal(splitToken(t, r2.Token, testTokenSecret), &c2))
	assert.NotEqual(t, c.JTI, c2.JTI)
}

type tokenVector struct {
	Secret string          `json:"secret"`
	Claims json.RawMessage `json:"claims"`
	Token  string          `json:"token"`
}

// TestCollabTokenVector pins the token bytes (P7). collab's token test checks
// the same file (3b T17). go test ./internal/pages/ -run TestCollabTokenVector -update
// rewrites it.
func TestCollabTokenVector(t *testing.T) {
	if *updateVector {
		c := pages.CollabClaims{
			PageID:    uuid.MustParse("01937a2c-1b2c-7d3e-8f40-123456789abc"),
			ProjectID: uuid.MustParse("01937a2c-0000-7000-8000-00000000beef"),
			UserID:    uuid.MustParse("01937a2c-1111-7111-9111-111111111111"),
			SessionID: uuid.MustParse("01937a2c-2222-7222-a222-222222222222"),
			Mode:      "w",
			Exp:       1800000060,
			JTI:       "AAECAwQFBgcICQoLDA0ODw",
		}
		secret := "pm-app collab token test vector secret (not a real secret)"
		cj, err := json.Marshal(c)
		require.NoError(t, err)
		b, err := json.MarshalIndent(tokenVector{Secret: secret, Claims: cj, Token: pages.SignCollabToken([]byte(secret), c)}, "", "  ")
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(vectorPath, append(b, '\n'), 0o644))
	}
	b, err := os.ReadFile(vectorPath)
	require.NoError(t, err)
	var v tokenVector
	require.NoError(t, json.Unmarshal(b, &v))
	var c pages.CollabClaims
	require.NoError(t, json.Unmarshal(v.Claims, &c))
	assert.Equal(t, v.Token, pages.SignCollabToken([]byte(v.Secret), c))
	payload := splitToken(t, v.Token, []byte(v.Secret))
	assert.JSONEq(t, string(v.Claims), string(payload))
}

func (e *env) grants(page uuid.UUID) []struct {
	user, session uuid.UUID
	mode          string
	expires       time.Time
} {
	e.t.Helper()
	rows, err := e.pool.Query(context.Background(), `SELECT user_id, session_id, mode, expires_at FROM collab_grants WHERE page_id = $1`, page)
	require.NoError(e.t, err)
	defer rows.Close()
	var out []struct {
		user, session uuid.UUID
		mode          string
		expires       time.Time
	}
	for rows.Next() {
		var g struct {
			user, session uuid.UUID
			mode          string
			expires       time.Time
		}
		require.NoError(e.t, rows.Scan(&g.user, &g.session, &g.mode, &g.expires))
		out = append(out, g)
	}
	return out
}

func TestCollabTokenEndpoint(t *testing.T) {
	e := newCollabEnv(t)
	e.user("m@x.test", "Mia", "member")
	mia := e.login("m@x.test")
	p := e.create(`{"title":"Bersama"}`)
	rec, r := e.collabToken(p.ID, mia)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "/collab", r.URL)
	assert.Equal(t, "page:"+p.ID.String(), r.Document)
	assert.Equal(t, "write", r.Mode)
	gs := e.grants(p.ID)
	require.Len(t, gs, 1)
	assert.Equal(t, e.sessionOf(mia), gs[0].session)
	assert.Equal(t, "write", gs[0].mode)
	assert.WithinDuration(t, time.Now().Add(pages.GrantTTL), gs[0].expires, 5*time.Second)

	rec, _ = e.collabToken(p.ID, mia)
	require.Equal(t, 200, rec.Code)
	assert.Len(t, e.grants(p.ID), 1, "one grant per (page, user, session): upserted")
	_, _ = e.collabToken(p.ID, e.c)
	assert.Len(t, e.grants(p.ID), 2, "another user, another grant")
}

func TestCollabTokenModesAndRefusals(t *testing.T) {
	e := newCollabEnv(t)
	e.user("b@x.test", "Bob", "member")
	bob := e.login("b@x.test")
	p := e.create(`{"title":"Arsip"}`)

	// Hidden (private project, bob not a member) and unknown: the same 404 bytes.
	priv := e.project(e.c, "PRV", true)
	rec := e.createRaw(priv, e.c, `{"title":"Rahasia"}`)
	var hp struct{ Page meta }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &hp))
	strip := func(rec *httptest.ResponseRecorder) []any {
		h := rec.Header().Clone()
		h.Del("Date")
		return []any{rec.Code, rec.Body.String(), h}
	}
	hidden, _ := e.collabToken(hp.Page.ID, bob)
	unknown, _ := e.collabToken(uuid.Must(uuid.NewV7()), bob)
	assert.Equal(t, 404, hidden.Code)
	assert.Equal(t, strip(unknown), strip(hidden))
	assert.JSONEq(t, `{"error":{"code":"page_not_found","message":"Halaman tidak ditemukan."}}`, hidden.Body.String())
	assert.Empty(t, e.grants(hp.Page.ID))

	// Deleted: 404, no grant.
	gone := e.create(`{"title":"Dihapus"}`)
	require.Equal(t, 204, e.del(gone.ID).Code)
	rec, _ = e.collabToken(gone.ID, e.c)
	assert.Equal(t, 404, rec.Code)
	assert.Empty(t, e.grants(gone.ID))

	// Archived: read.
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, e.pid)
	rec, r := e.collabToken(p.ID, e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "read", r.Mode)
	var c pages.CollabClaims
	require.NoError(t, json.Unmarshal(splitToken(t, r.Token, testTokenSecret), &c))
	assert.Equal(t, "r", c.Mode)
	assert.Equal(t, "read", e.grants(p.ID)[0].mode)

	// 60 per minute per user, then 429. The admin has made two calls (the
	// deleted page and the archived one): every call counts.
	for i := 3; i <= pages.CollabTokensPerMinute; i++ {
		rec, _ = e.collabToken(p.ID, e.c)
		require.Equal(t, 200, rec.Code, "call %d", i)
	}
	rec, _ = e.collabToken(p.ID, e.c)
	require.Equal(t, 429, rec.Code)
	assert.Equal(t, "rate_limited", errOf(t, rec).Code)
	rec, _ = e.collabToken(p.ID, bob)
	assert.NotEqual(t, 429, rec.Code, "the limit is per user")

	// Collab disabled (the five variables empty): 503 collab_disabled.
	d := newEnv(t)
	q := d.create(`{"title":"Baca saja"}`)
	rec, _ = d.collabToken(q.ID, d.c)
	require.Equal(t, 503, rec.Code)
	assert.Equal(t, apiErr{"collab_disabled", "Edit bersama belum diaktifkan di server ini."}, errOf(t, rec))
	assert.Empty(t, d.grants(q.ID))
}

// A logout that commits while the token is being issued wins: the token tx
// locks the session row first, so it waits for the logout, sees no session
// and answers 401 without a grant.
func TestCollabTokenLosesToConcurrentLogout(t *testing.T) {
	e := newCollabEnv(t)
	e.user("m@x.test", "Mia", "member")
	mia := e.login("m@x.test")
	p := e.create(`{"title":"Balapan"}`)
	ctx := context.Background()
	tx, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(ctx) //nolint:errcheck
	_, err = tx.Exec(ctx, `DELETE FROM sessions WHERE id = $1`, e.sessionOf(mia))
	require.NoError(t, err)

	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec, _ := e.collabToken(p.ID, mia)
		done <- rec
	}()
	e.waitBlocked(1)
	require.NoError(t, tx.Commit(ctx))
	rec := <-done
	require.Equal(t, 401, rec.Code, rec.Body.String())
	assert.Equal(t, "unauthenticated", errOf(t, rec).Code)
	assert.Empty(t, e.grants(p.ID))
}

// waitBlocked waits until n backends of this test's database wait on a lock.
func (e *env) waitBlocked(n int) {
	e.t.Helper()
	require.Eventually(e.t, func() bool {
		var got int
		err := e.pool.QueryRow(context.Background(), `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&got)
		return err == nil && got >= n
	}, 10*time.Second, 10*time.Millisecond)
}
