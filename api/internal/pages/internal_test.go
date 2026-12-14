package pages_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/server"
)

func (e *env) internal() http.Handler {
	return server.NewInternal(server.InternalDeps{Pool: e.pool, Secret: testCollabToAPI})
}

func (e *env) doInternal(path, body, authz string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("POST", path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if authz != "" {
		req.Header.Set("Authorization", authz)
	}
	rec := httptest.NewRecorder()
	e.internal().ServeHTTP(rec, req)
	return rec
}

func (e *env) callInternal(path, body string) *httptest.ResponseRecorder {
	return e.doInternal(path, body, "Bearer "+string(testCollabToAPI))
}

func (e *env) load(page uuid.UUID) *httptest.ResponseRecorder {
	return e.callInternal("/internal/collab/load", `{"page_id":"`+page.String()+`"}`)
}

// grantFor writes a grant row directly.
func (e *env) grantFor(page, user, session uuid.UUID, mode string, expires time.Time) {
	e.t.Helper()
	var pid uuid.UUID
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT project_id FROM pages WHERE id = $1`, page).Scan(&pid))
	e.exec(`INSERT INTO collab_grants (id, page_id, project_id, user_id, session_id, mode, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
		uuid.Must(uuid.NewV7()), page, pid, user, session, mode, expires)
}

// captureLog sends slog's default logger to a buffer for the test.
func captureLog(t *testing.T) *syncBuffer {
	t.Helper()
	buf := &syncBuffer{}
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(buf, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })
	return buf
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func TestInternalRequiresCollabToAPISecret(t *testing.T) {
	e := newEnv(t)
	body := `{"checks":[]}`
	for name, authz := range map[string]string{
		"none":                 "",
		"wrong":                "Bearer " + strings.Repeat("x", 40),
		"API_TO_COLLAB_SECRET": "Bearer " + string(testAPIToCollab),
		"COLLAB_TOKEN_SECRET":  "Bearer " + string(testTokenSecret),
		"no scheme":            string(testCollabToAPI),
		"basic":                "Basic " + string(testCollabToAPI),
		"prefix":               "Bearer " + string(testCollabToAPI[:len(testCollabToAPI)-1]),
		"suffix":               "Bearer " + string(testCollabToAPI) + "x",
	} {
		rec := e.doInternal("/internal/collab/check", body, authz)
		require.Equal(t, 401, rec.Code, name)
		assert.Equal(t, "unauthenticated", errOf(t, rec).Code, name)
	}
	rec := e.callInternal("/internal/collab/check", body)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.JSONEq(t, `{"results":[]}`, rec.Body.String())
}

func TestLoadNeedsLiveGrant(t *testing.T) {
	e := newEnv(t)
	logs := captureLog(t)
	p := e.create(`{"title":"Muat"}`)
	sess := e.sessionOf(e.c)

	rec := e.load(p.ID)
	require.Equal(t, 403, rec.Code, rec.Body.String())
	assert.Equal(t, "no_grant", errOf(t, rec).Code)
	assert.Contains(t, logs.String(), "collab: request without grant")
	assert.Contains(t, logs.String(), "endpoint=load")
	assert.Contains(t, logs.String(), "page_id="+p.ID.String())

	e.grantFor(p.ID, e.admin, sess, "write", time.Now().Add(-time.Second))
	rec = e.load(p.ID)
	require.Equal(t, 403, rec.Code, "an expired grant is no grant")

	e.exec(`UPDATE collab_grants SET expires_at = now() + interval '1 hour' WHERE page_id = $1`, p.ID)
	rec = e.load(p.ID)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, "application/octet-stream", rec.Header().Get("Content-Type"))
	assert.Equal(t, e.pid.String(), rec.Header().Get("X-Page-Project"), "lowercase uuid")
	assert.Equal(t, "0", rec.Header().Get("X-Content-Rev"))
	assert.Empty(t, rec.Body.Bytes(), "never edited: empty state")

	state := []byte{0x01, 0x02, 0x00, 0xff}
	e.exec(`UPDATE pages SET ydoc_state = $2, content_rev = 7 WHERE id = $1`, p.ID, state)
	rec = e.load(p.ID)
	require.Equal(t, 200, rec.Code)
	assert.Equal(t, state, rec.Body.Bytes())
	assert.Equal(t, "7", rec.Header().Get("X-Content-Rev"))
}

func TestLoadDeletedAndMissing(t *testing.T) {
	e := newEnv(t)
	p := e.create(`{"title":"Hapus"}`)
	e.grantFor(p.ID, e.admin, e.sessionOf(e.c), "write", time.Now().Add(time.Hour))
	e.exec(`UPDATE pages SET deleted_at = now() WHERE id = $1`, p.ID)
	rec := e.load(p.ID)
	require.Equal(t, 410, rec.Code, rec.Body.String())
	assert.Equal(t, "page_deleted", errOf(t, rec).Code)
	e.exec(`DELETE FROM collab_grants WHERE page_id = $1`, p.ID)
	rec = e.load(p.ID)
	require.Equal(t, 410, rec.Code, "deletion is reported before the grant (P5)")

	for _, body := range []string{`{"page_id":"` + uuid.Must(uuid.NewV7()).String() + `"}`, `{"page_id":"bukan"}`} {
		rec = e.callInternal("/internal/collab/load", body)
		require.Equal(t, 404, rec.Code, body)
		assert.Equal(t, "page_not_found", errOf(t, rec).Code)
	}
	rec = e.callInternal("/internal/collab/load", `{bukan json`)
	assert.Equal(t, 400, rec.Code)
}

type checkUser struct {
	UserID    string `json:"user_id"`
	SessionID string `json:"session_id"`
	Mode      string `json:"mode,omitempty"`
}

type checkPage struct {
	PageID string      `json:"page_id"`
	Users  []checkUser `json:"users"`
}

func (e *env) check(pages ...checkPage) []checkPage {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"checks": pages})
	rec := e.callInternal("/internal/collab/check", string(b))
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	var out struct{ Results []checkPage }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.Results
}

func TestCheckModes(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	hour := time.Now().Add(time.Hour)
	newUser := func(name string) (uuid.UUID, *http.Cookie, uuid.UUID) {
		id := e.user(name+"@x.test", name, "member")
		c := e.login(name + "@x.test")
		return id, c, e.sessionOf(c)
	}
	pub := e.create(`{"title":"Publik"}`)
	adminSess := e.sessionOf(e.c)

	archivedPID := e.project(e.c, "ARS", false)
	rec := e.createRaw(archivedPID, e.c, `{"title":"Arsip"}`)
	var ap struct{ Page meta }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &ap))
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, archivedPID)

	privPID := e.project(e.c, "PRV", true)
	rec = e.createRaw(privPID, e.c, `{"title":"Privat"}`)
	var pp struct{ Page meta }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &pp))

	flipPID := e.project(e.c, "FLP", false)
	rec = e.createRaw(flipPID, e.c, `{"title":"Dibalik"}`)
	var fp struct{ Page meta }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &fp))

	gone := e.create(`{"title":"Dihapus"}`)

	out, outC, outSess := newUser("keluar")
	expd, _, expdSess := newUser("kedaluwarsa")
	deact, _, deactSess := newUser("nonaktif")
	rem, _, remSess := newUser("dikeluarkan")
	flip, _, flipSess := newUser("dibalik")
	nog, _, nogSess := newUser("tanpahibah")

	// Grants: the write pair starts as read with an hour left, to see both
	// the mode and the extension change.
	e.grantFor(pub.ID, e.admin, adminSess, "read", hour)
	e.grantFor(ap.Page.ID, e.admin, adminSess, "write", hour)
	e.grantFor(pub.ID, out, outSess, "write", hour)
	e.grantFor(pub.ID, expd, expdSess, "write", hour)
	e.grantFor(pub.ID, deact, deactSess, "write", hour)
	e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, privPID, rem)
	e.grantFor(pp.Page.ID, rem, remSess, "write", hour)
	e.grantFor(fp.Page.ID, flip, flipSess, "write", hour)
	e.grantFor(gone.ID, e.admin, adminSess, "write", hour)
	e.grantFor(pub.ID, nog, nogSess, "write", time.Now().Add(-time.Minute))

	require.Equal(t, 204, e.do("POST", "/api/auth/logout", "", outC).Code)
	e.exec(`UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE id = $1`, expdSess)
	e.exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, deact)
	e.exec(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, privPID, rem)
	e.exec(`UPDATE projects SET is_private = true WHERE id = $1`, flipPID)
	e.exec(`UPDATE pages SET deleted_at = now() WHERE id = $1`, gone.ID)

	u := func(user, sess uuid.UUID) checkUser {
		return checkUser{UserID: user.String(), SessionID: sess.String()}
	}
	req := []checkPage{
		{PageID: pub.ID.String(), Users: []checkUser{u(e.admin, adminSess), u(out, outSess), u(expd, expdSess), u(deact, deactSess), u(nog, nogSess),
			u(e.admin, outSess)}},
		{PageID: ap.Page.ID.String(), Users: []checkUser{u(e.admin, adminSess)}},
		{PageID: pp.Page.ID.String(), Users: []checkUser{u(rem, remSess)}},
		{PageID: fp.Page.ID.String(), Users: []checkUser{u(flip, flipSess)}},
		{PageID: gone.ID.String(), Users: []checkUser{u(e.admin, adminSess)}},
		{PageID: uuid.Must(uuid.NewV7()).String(), Users: []checkUser{u(e.admin, adminSess)}},
		{PageID: "bukan-uuid", Users: []checkUser{{UserID: "x", SessionID: "y"}}},
	}
	res := e.check(req...)
	require.Len(t, res, len(req))
	want := [][]string{
		{"write", "none", "none", "none", "none", "none"},
		{"read"}, {"none"}, {"none"}, {"none"}, {"none"}, {"none"},
	}
	for i, page := range res {
		assert.Equal(t, req[i].PageID, page.PageID)
		require.Len(t, page.Users, len(want[i]), page.PageID)
		for j, got := range page.Users {
			assert.Equal(t, req[i].Users[j].UserID, got.UserID)
			assert.Equal(t, req[i].Users[j].SessionID, got.SessionID)
			assert.Equal(t, want[i][j], got.Mode, "page %d user %d", i, j)
		}
	}

	// write/read: extended to ≈ now + 12 h with the mode set; none: deleted.
	var mode string
	var exp time.Time
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT mode, expires_at FROM collab_grants WHERE page_id = $1 AND session_id = $2`, pub.ID, adminSess).Scan(&mode, &exp))
	assert.Equal(t, "write", mode)
	assert.WithinDuration(t, time.Now().Add(12*time.Hour), exp, 5*time.Second)
	require.NoError(t, e.pool.QueryRow(ctx, `SELECT mode, expires_at FROM collab_grants WHERE page_id = $1`, ap.Page.ID).Scan(&mode, &exp))
	assert.Equal(t, "write", mode, "archived: answered read, but the write grant stays for the last save (G24)")
	assert.WithinDuration(t, hour, exp, time.Millisecond, "and is not extended")
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM collab_grants`), "every none pair's grant is gone")
}

func TestCheckLimit(t *testing.T) {
	e := newEnv(t)
	pairs := func(n int) string {
		var users []string
		for i := 0; i < n; i++ {
			users = append(users, fmt.Sprintf(`{"user_id":"%s","session_id":"%s"}`, uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())))
		}
		return `{"checks":[{"page_id":"` + uuid.Must(uuid.NewV7()).String() + `","users":[` + strings.Join(users, ",") + `]}]}`
	}
	rec := e.callInternal("/internal/collab/check", pairs(501))
	require.Equal(t, 422, rec.Code, rec.Body.String())
	assert.Equal(t, "too_many_pairs", errOf(t, rec).Code)
	rec = e.callInternal("/internal/collab/check", pairs(500))
	require.Equal(t, 200, rec.Code)
}

// A grant alone is not enough: load answers no_grant (and no content) once
// the grant's session, user or view access is gone, even before the next
// check deletes the grant.
func TestLoadNeedsAuthorisedGrant(t *testing.T) {
	e := newEnv(t)
	mia := e.user("m@x.test", "Mia", "member")
	c := e.login("m@x.test")
	sess := e.sessionOf(c)
	priv := e.project(e.c, "PRV", true)
	e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, priv, mia)
	rec := e.createRaw(priv, e.c, `{"title":"Rahasia"}`)
	var hp struct{ Page meta }
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &hp))
	pub := e.create(`{"title":"Publik"}`)
	for _, id := range []uuid.UUID{hp.Page.ID, pub.ID} {
		e.exec(`UPDATE pages SET ydoc_state = 'RAHASIA'::bytea WHERE id = $1`, id)
		e.grantFor(id, mia, sess, "write", time.Now().Add(time.Hour))
	}
	require.Equal(t, 200, e.load(hp.Page.ID).Code)
	refused := func(id uuid.UUID, why string) {
		t.Helper()
		rec := e.load(id)
		require.Equal(t, 403, rec.Code, why)
		assert.Equal(t, "no_grant", errOf(t, rec).Code, why)
		assert.NotContains(t, rec.Body.String(), "RAHASIA", why)
		assert.Empty(t, rec.Header().Get("X-Page-Project"), why)
	}
	e.exec(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, priv, mia)
	refused(hp.Page.ID, "member removed")

	require.Equal(t, 200, e.load(pub.ID).Code)
	e.exec(`UPDATE projects SET is_private = true WHERE id = $1`, e.pid)
	e.exec(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, e.pid, mia)
	refused(pub.ID, "project made private")
	e.exec(`UPDATE projects SET is_private = false WHERE id = $1`, e.pid)
	require.Equal(t, 200, e.load(pub.ID).Code)
	e.exec(`UPDATE users SET deactivated_at = now() WHERE id = $1`, mia)
	refused(pub.ID, "user deactivated")
	e.exec(`UPDATE users SET deactivated_at = NULL WHERE id = $1`, mia)
	e.exec(`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, sess)
	refused(pub.ID, "session expired")
	e.exec(`DELETE FROM sessions WHERE id = $1`, sess)
	refused(pub.ID, "session gone")
}

// Refusals are logged for the operator, but a probe loop cannot flood the log.
func TestLoadRefusalsLoggedRateLimited(t *testing.T) {
	e := newEnv(t)
	logs := captureLog(t)
	h := e.internal()
	for i := 0; i < 40; i++ {
		req := httptest.NewRequest("POST", "/internal/collab/load", strings.NewReader(`{"page_id":"`+uuid.Must(uuid.NewV7()).String()+`"}`))
		req.Header.Set("Authorization", "Bearer "+string(testCollabToAPI))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		require.Equal(t, 404, rec.Code)
	}
	n := strings.Count(logs.String(), "collab: load refused")
	assert.Greater(t, n, 0)
	assert.LessOrEqual(t, n, 10)
	assert.Contains(t, logs.String(), "code=page_not_found")
}

func TestInternalRouteBodyLimits(t *testing.T) {
	e := newEnv(t)
	for path, limit := range map[string]int{"/internal/collab/load": 1 << 10, "/internal/collab/check": 256 << 10} {
		rec := e.callInternal(path, strings.Repeat(" ", limit+1))
		assert.Equal(t, 413, rec.Code, path)
		assert.Contains(t, rec.Body.String(), "body_too_large", path)
		rec = e.callInternal(path, strings.Repeat(" ", limit))
		assert.Equal(t, 400, rec.Code, "%s: at the limit the body is read (and is not JSON)", path)
	}
	// The cap counts the pages too, so pages without users cannot multiply.
	var pages []string
	for i := 0; i < 501; i++ {
		pages = append(pages, `{"page_id":"p","users":[]}`)
	}
	rec := e.callInternal("/internal/collab/check", `{"checks":[`+strings.Join(pages, ",")+`]}`)
	require.Equal(t, 422, rec.Code)
	assert.Equal(t, "too_many_pairs", errOf(t, rec).Code)
	rec = e.callInternal("/internal/collab/check", `{"checks":[`+strings.Join(pages[:500], ",")+`]}`)
	assert.Equal(t, 200, rec.Code)
}

// A token re-issued while a check runs keeps its grant: the check locks the
// grants first and evaluates after, and deletes only rows it locked.
func TestCheckKeepsReissuedGrant(t *testing.T) {
	e := newEnv(t)
	p := e.create(`{"title":"Terbit ulang"}`)
	sess := e.sessionOf(e.c)
	e.grantFor(p.ID, e.admin, sess, "read", time.Now().Add(-time.Minute)) // expired: would be none
	ctx := context.Background()
	tx, err := e.pool.Begin(ctx)
	require.NoError(t, err)
	defer tx.Rollback(ctx) //nolint:errcheck
	_, err = tx.Exec(ctx, `UPDATE collab_grants SET mode = 'write', issued_at = now(), expires_at = now() + interval '12 hours' WHERE page_id = $1`, p.ID)
	require.NoError(t, err)

	done := make(chan []checkPage, 1)
	go func() {
		done <- e.check(checkPage{PageID: p.ID.String(), Users: []checkUser{{UserID: e.admin.String(), SessionID: sess.String()}}})
	}()
	e.waitBlocked(1)
	require.NoError(t, tx.Commit(ctx))
	res := <-done
	assert.Equal(t, "write", res[0].Users[0].Mode)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM collab_grants WHERE page_id = $1 AND expires_at > now()`, p.ID))
}
