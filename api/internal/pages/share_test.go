package pages_test

// "Bagikan ke publik": who may switch it, what the link serves and, above all,
// what it never serves.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/pages"
	"pmapp/internal/richtext"
)

type shareState struct {
	Public bool    `json:"is_public"`
	URL    *string `json:"url"`
}

var shareURL = regexp.MustCompile(`^http://localhost:8780/s/([A-Za-z0-9_-]{43})$`)

func (e *env) newPage(c *http.Cookie, pid uuid.UUID, title string, parent *uuid.UUID) uuid.UUID {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"title": title, "parent_id": parent})
	rec := e.do("POST", "/api/projects/"+pid.String()+"/pages", string(b), c)
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var out struct{ Page struct{ ID uuid.UUID } }
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out.Page.ID
}

func sharePath(id uuid.UUID) string { return "/api/pages/" + id.String() + "/share" }

func decodeShare(t *testing.T, rec *httptest.ResponseRecorder) shareState {
	t.Helper()
	require.Equal(t, 200, rec.Code, rec.Body.String())
	var out shareState
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	return out
}

// share switches the page on as the admin and returns the link token.
func (e *env) share(id uuid.UUID) string {
	e.t.Helper()
	s := decodeShare(e.t, e.do("POST", sharePath(id), "", e.c))
	require.True(e.t, s.Public)
	require.NotNil(e.t, s.URL)
	m := shareURL.FindStringSubmatch(*s.URL)
	require.NotNil(e.t, m, *s.URL)
	return m[1]
}

// public reads a public path the way a stranger does: no cookie, no Origin.
func (e *env) public(path string) *httptest.ResponseRecorder {
	return e.publicFrom(path, "198.51.100.7")
}

func (e *env) publicFrom(path, ip string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("GET", path, nil)
	req.RemoteAddr = ip + ":40000"
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	return rec
}

func assertPublicHeaders(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
	assert.Equal(t, "no-referrer", rec.Header().Get("Referrer-Policy"))
	assert.Equal(t, "noindex, nofollow", rec.Header().Get("X-Robots-Tag"))
}

const unavailable = `{"error":{"code":"share_not_found","message":"Halaman tidak tersedia."}}`

func assertUnavailable(t *testing.T, rec *httptest.ResponseRecorder, what string) {
	t.Helper()
	assert.Equal(t, 404, rec.Code, what)
	assert.Equal(t, unavailable, strings.TrimSpace(rec.Body.String()), what)
	assertPublicHeaders(t, rec)
}

func TestSharePermissionMatrix(t *testing.T) {
	e := newEnv(t)
	private := e.project(e.c, "RHS", true)
	creator := e.user("c@x.test", "Creator", "member")
	other := e.user("o@x.test", "Other", "member")
	e.user("out@x.test", "Outsider", "member")
	for _, id := range []uuid.UUID{creator, other} {
		e.exec(`INSERT INTO project_members (project_id, user_id) VALUES ($1, $2)`, private, id)
	}
	cc, oc, out := e.login("c@x.test"), e.login("o@x.test"), e.login("out@x.test")
	page := e.newPage(cc, private, "Rahasia", nil)

	// Nobody without a session, and a page hidden from the user looks missing.
	for _, m := range []string{"GET", "POST", "DELETE"} {
		assert.Equal(t, 401, e.do(m, sharePath(page), "", nil).Code, m)
		hidden := e.do(m, sharePath(page), "", out)
		missing := e.do(m, sharePath(uuid.Must(uuid.NewV7())), "", out)
		assert.Equal(t, 404, hidden.Code, m)
		assert.Equal(t, missing.Body.String(), hidden.Body.String(), m)
	}

	// A member who is neither creator nor admin may look, not switch.
	s := decodeShare(t, e.do("GET", sharePath(page), "", oc))
	assert.False(t, s.Public)
	assert.Nil(t, s.URL)
	for _, m := range []string{"POST", "DELETE"} {
		rec := e.do(m, sharePath(page), "", oc)
		assert.Equal(t, 403, rec.Code, m)
		assert.Contains(t, rec.Body.String(), "Hanya pembuat halaman atau admin yang bisa membagikannya.")
	}

	// The creator may, on and off; so may an admin who did not create it.
	for _, c := range []*http.Cookie{cc, e.c} {
		on := decodeShare(t, e.do("POST", sharePath(page), "", c))
		assert.True(t, on.Public)
		seen := decodeShare(t, e.do("GET", sharePath(page), "", oc))
		assert.Equal(t, on.URL, seen.URL, "a member sees the link")
		assert.Equal(t, 403, e.do("DELETE", sharePath(page), "", oc).Code)
		off := decodeShare(t, e.do("DELETE", sharePath(page), "", c))
		assert.False(t, off.Public)
		assert.Nil(t, off.URL)
	}

	// Cross-origin writes are refused like every other mutation.
	req := httptest.NewRequest("POST", sharePath(page), nil)
	req.Header.Set("Origin", "https://evil.example")
	req.AddCookie(e.c)
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	assert.Equal(t, 403, rec.Code)

	// A creator who was removed from the project loses the switch.
	e.exec(`DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`, private, creator)
	assert.Equal(t, 404, e.do("POST", sharePath(page), "", cc).Code)
}

func TestShareOffKillsTheLinkAndOnMakesANewOne(t *testing.T) {
	e := newEnv(t)
	page := e.newPage(e.c, e.pid, "Panduan", nil)
	first := e.share(page)
	assert.Equal(t, first, e.share(page), "on while on keeps the link")
	rec := e.public("/api/share/" + first)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assertPublicHeaders(t, rec)

	decodeShare(t, e.do("DELETE", sharePath(page), "", e.c))
	assertUnavailable(t, e.public("/api/share/"+first), "switched off")
	decodeShare(t, e.do("DELETE", sharePath(page), "", e.c)) // idempotent

	second := e.share(page)
	assert.NotEqual(t, first, second)
	assertUnavailable(t, e.public("/api/share/"+first), "the old link stays dead")
	assert.Equal(t, 200, e.public("/api/share/"+second).Code)
}

func TestShareInArchivedProject(t *testing.T) {
	e := newEnv(t)
	page := e.newPage(e.c, e.pid, "Panduan", nil)
	sub := e.newPage(e.c, e.pid, "Lampiran", &page)
	other := e.newPage(e.c, e.pid, "Lain", nil)
	tok := e.share(page)
	require.Equal(t, 200, e.do("POST", "/api/projects/"+e.pid.String()+"/archive", "", e.c).Code)

	assertUnavailable(t, e.public("/api/share/"+tok), "archived")
	assertUnavailable(t, e.public("/api/share/"+tok+"/pages/"+sub.String()), "archived sub-page")
	rec := e.do("POST", sharePath(other), "", e.c)
	assert.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), "project_archived")

	require.Equal(t, 200, e.do("POST", "/api/projects/"+e.pid.String()+"/unarchive", "", e.c).Code)
	assert.Equal(t, 200, e.public("/api/share/"+tok).Code, "works again")

	// Revoking is always possible, archived too.
	require.Equal(t, 200, e.do("POST", "/api/projects/"+e.pid.String()+"/archive", "", e.c).Code)
	assert.False(t, decodeShare(t, e.do("DELETE", sharePath(page), "", e.c)).Public)
	require.Equal(t, 200, e.do("POST", "/api/projects/"+e.pid.String()+"/unarchive", "", e.c).Code)
	assertUnavailable(t, e.public("/api/share/"+tok), "revoked while archived")
}

func TestShareEndsWithDeletionAndDoesNotComeBack(t *testing.T) {
	e := newEnv(t)
	parent := e.newPage(e.c, e.pid, "Induk", nil)
	sub := e.newPage(e.c, e.pid, "Anak", &parent)
	pTok, sTok := e.share(parent), e.share(sub)

	require.Equal(t, 204, e.do("DELETE", "/api/pages/"+parent.String(), "", e.c).Code)
	assertUnavailable(t, e.public("/api/share/"+pTok), "deleted page")
	assertUnavailable(t, e.public("/api/share/"+sTok), "deleted parent")
	assert.Equal(t, 404, e.do("POST", sharePath(parent), "", e.c).Code)

	rec := e.do("POST", "/api/pages/"+parent.String()+"/restore", "", e.c)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), `"is_public":false`)
	assertUnavailable(t, e.public("/api/share/"+pTok), "restored")
	assertUnavailable(t, e.public("/api/share/"+sTok), "restored sub-page")

	// A share that outlived a deletion (made by an older image) dies at restore.
	require.Equal(t, 204, e.do("DELETE", "/api/pages/"+sub.String(), "", e.c).Code)
	e.exec(`UPDATE pages SET share_token = 'x', share_token_hash = sha256('x'::bytea) WHERE id = $1`, sub)
	require.Equal(t, 200, e.do("POST", "/api/pages/"+sub.String()+"/restore", "", e.c).Code)
	assert.False(t, decodeShare(t, e.do("GET", sharePath(sub), "", e.c)).Public)
}

func TestSharePublicBodyCarriesNothingElse(t *testing.T) {
	e := newEnv(t)
	pid := e.project(e.c, "ZQXKEY", false)
	budi := e.user("budi.santoso@x.test", "Budi Santoso", "member")
	root := e.newPage(e.c, pid, "Panduan publik", nil)
	a := e.newPage(e.c, pid, "Sub satu", &root)
	b := e.newPage(e.c, pid, "Sub dua", &root)
	gone := e.newPage(e.c, pid, "Sub terhapus", &root)
	require.Equal(t, 204, e.do("DELETE", "/api/pages/"+gone.String(), "", e.c).Code)
	secret := e.newPage(e.c, pid, "Halaman rahasia lain", nil)
	secretSub := e.newPage(e.c, pid, "Sub rahasia lain", &secret)

	// Stored directly: the public body must not trust what is in the column.
	doc := fmt.Sprintf(`{"type":"doc","secretRoot":"s3cr3t-root","content":[
	 {"type":"paragraph","attrs":{"data-user":"s3cr3t-attr"},"content":[
	   {"type":"text","text":"Halo "},
	   {"type":"mention","attrs":{"id":"%s","label":"Budi Santoso"},"marks":[{"type":"bold"}]},
	   {"type":"text","text":"tautan","marks":[{"type":"link","attrs":{"href":"javascript:alert(1)"}},{"type":"comment","attrs":{"by":"%s"}}]},
	   {"type":"text","text":" baik","marks":[{"type":"link","attrs":{"href":"https://example.com/a","data-x":"s3cr3t-mark"}}]}]},
	 {"type":"image","attrs":{"src":"/api/attachments/s3cr3t-file"}},
	 {"type":"fileCard","attrs":{"owner":"budi.santoso@x.test"},"content":[{"type":"mention","attrs":{"id":"%s"}}]}]}`, budi, budi, budi)
	e.exec(`UPDATE pages SET content = $2::jsonb, content_text = 's3cr3t-text' WHERE id IN ($1, $3)`, root, doc, a)

	tok := e.share(root)
	rec := e.public("/api/share/" + tok)
	require.Equal(t, 200, rec.Code, rec.Body.String())
	assert.Equal(t, []string{"content", "subpages", "title"}, keysOf(t, rec.Body.Bytes()))
	var body struct {
		Title    string            `json:"title"`
		Content  json.RawMessage   `json:"content"`
		Subpages []json.RawMessage `json:"subpages"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &body))
	assert.Equal(t, "Panduan publik", body.Title)
	require.Len(t, body.Subpages, 2)
	for i, want := range []uuid.UUID{a, b} {
		assert.Equal(t, []string{"id", "title"}, keysOf(t, body.Subpages[i]))
		assert.Contains(t, string(body.Subpages[i]), want.String())
	}
	assert.JSONEq(t, `{"type":"doc","content":[{"type":"paragraph","content":[
		{"type":"text","text":"Halo "},
		{"type":"text","text":"Anggota","marks":[{"type":"bold"}]},
		{"type":"text","text":"tautan"},
		{"type":"text","text":" baik","marks":[{"type":"link","attrs":{"href":"https://example.com/a"}}]}]}]}`, string(body.Content))

	sub := e.public("/api/share/" + tok + "/pages/" + a.String())
	require.Equal(t, 200, sub.Code, sub.Body.String())
	assertPublicHeaders(t, sub)
	assert.Equal(t, []string{"content", "title"}, keysOf(t, sub.Body.Bytes()))

	forbidden := []string{budi.String(), e.admin.String(), "Budi", "Santoso", "@x.test", "ZQXKEY", "Proyek", pid.String(),
		root.String(), secret.String(), secretSub.String(), gone.String(), "rahasia lain", "terhapus", "s3cr3t", "javascript:"}
	for _, raw := range []string{rec.Body.String(), sub.Body.String()} {
		for _, f := range forbidden {
			assert.NotContains(t, raw, f)
		}
	}

	// Only the shared page's live sub-pages can be asked for.
	for name, id := range map[string]string{"another page": secret.String(), "another sub-page": secretSub.String(),
		"deleted sub-page": gone.String(), "the root itself": root.String(), "unknown": uuid.Must(uuid.NewV7()).String(), "not an id": "x"} {
		assertUnavailable(t, e.public("/api/share/"+tok+"/pages/"+id), name)
	}
	// A shared sub-page serves itself only: no parent, no siblings.
	subTok := e.share(a)
	own := e.public("/api/share/" + subTok)
	require.Equal(t, 200, own.Code)
	assert.Contains(t, own.Body.String(), `"subpages":[]`)
	assert.NotContains(t, own.Body.String(), "Panduan publik")
	assertUnavailable(t, e.public("/api/share/"+subTok+"/pages/"+b.String()), "sibling")
	assertUnavailable(t, e.public("/api/share/"+subTok+"/pages/"+root.String()), "parent")

	// Never edited: content is null.
	empty := e.public("/api/share/" + tok + "/pages/" + b.String())
	assert.JSONEq(t, `{"title":"Sub dua","content":null}`, empty.Body.String())

	// The public link opens nothing else: not the member API, with or without it.
	for _, p := range []string{"/api/pages/" + root.String(), "/api/pages/" + root.String() + "/share", "/api/projects/" + pid.String() + "/pages"} {
		assert.Equal(t, 401, e.public(p).Code, p)
	}
}

func TestShareUnknownAndMalformedTokensLookAlike(t *testing.T) {
	e := newEnv(t)
	page := e.newPage(e.c, e.pid, "Panduan", nil)
	tok := e.share(page)
	last := "A"
	if strings.HasSuffix(tok, "A") {
		last = "E"
	}
	for name, bad := range map[string]string{
		"unknown": strings.Repeat("A", 43), "one character off": tok[:42] + last, "short": tok[:20], "long": tok + "A",
		"not base64": strings.Repeat("*", 43), "page id": page.String(),
	} {
		assertUnavailable(t, e.public("/api/share/"+bad), name)
		assertUnavailable(t, e.public("/api/share/"+bad+"/pages/"+page.String()), name+" sub-page")
	}
}

func TestShareRateLimitPerIP(t *testing.T) {
	e := newEnv(t)
	tok := e.share(e.newPage(e.c, e.pid, "Panduan", nil))
	for i := range 60 {
		require.Equal(t, 200, e.publicFrom("/api/share/"+tok, "198.51.100.1").Code, "request %d", i+1)
	}
	for _, p := range []string{"/api/share/" + tok, "/api/share/" + strings.Repeat("A", 43)} {
		rec := e.publicFrom(p, "198.51.100.1")
		assert.Equal(t, 429, rec.Code, p)
		assertPublicHeaders(t, rec)
	}
	assert.Equal(t, 200, e.publicFrom("/api/share/"+tok, "198.51.100.2").Code, "another address")
}

func TestShareStateReachesMembersButNeverTheToken(t *testing.T) {
	var logs bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(old) })

	e := newEnv(t)
	page := e.newPage(e.c, e.pid, "Panduan", nil)
	var before string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT updated_at::text FROM pages WHERE id = $1`, page).Scan(&before))
	tok := e.share(page)

	list := e.do("GET", "/api/projects/"+e.pid.String()+"/pages", "", e.c).Body.String()
	assert.Contains(t, list, `"is_public":true`)
	snap := e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", "", e.c)
	require.Equal(t, 200, snap.Code, snap.Body.String())
	assert.Contains(t, snap.Body.String(), `"is_public":true`)
	decodeShare(t, e.do("DELETE", sharePath(page), "", e.c))

	rows, err := e.pool.Query(context.Background(),
		`SELECT type, version, payload::text FROM project_events WHERE entity_id = $1 ORDER BY seq`, page)
	require.NoError(t, err)
	defer rows.Close()
	var got []string
	for rows.Next() {
		var typ, payload string
		var version int64
		require.NoError(t, rows.Scan(&typ, &version, &payload))
		assert.NotContains(t, payload, tok)
		var p struct {
			Fields []string `json:"fields"`
			Public bool     `json:"is_public"`
		}
		require.NoError(t, json.Unmarshal([]byte(payload), &p))
		got = append(got, fmt.Sprintf("%s v%d %v %t", typ, version, p.Fields, p.Public))
	}
	require.NoError(t, rows.Err())
	assert.Equal(t, []string{"page.created v1 [] false", "page.updated v2 [share] true", "page.updated v3 [share] false"}, got)

	var after string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT updated_at::text FROM pages WHERE id = $1`, page).Scan(&after))
	assert.Equal(t, before, after, `sharing is not a change of the page ("Diubah …")`)

	// An internal failure on the public route is logged without the token.
	tok = e.share(page)
	e.exec(`ALTER TABLE pages RENAME COLUMN content TO content_gone`)
	rec := e.public("/api/share/" + tok)
	assert.Equal(t, 500, rec.Code)
	assert.Contains(t, logs.String(), "share")
	assert.NotContains(t, logs.String(), tok)
}

// The 2 MiB limit is on the compact document; Postgres hands jsonb back with
// spaces, which must not make a page that was saved fine unreadable.
func TestShareServesAPageAtTheSizeLimit(t *testing.T) {
	e := newEnv(t)
	page := e.newPage(e.c, e.pid, "Besar", nil)
	para := `{"type":"paragraph","content":[{"type":"text","text":"a"}]}`
	n := (richtext.MaxPageDocBytes - 100) / (len(para) + 1)
	doc := `{"type":"doc","content":[` + strings.Repeat(para+",", n-1) + para + `]}`
	require.LessOrEqual(t, len(doc), richtext.MaxPageDocBytes)
	e.exec(`UPDATE pages SET content = $2::jsonb WHERE id = $1`, page, doc)
	var stored int
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT octet_length(content::text) FROM pages WHERE id = $1`, page).Scan(&stored))
	require.Greater(t, stored, richtext.MaxPageDocBytes, "the case under test")
	rec := e.public("/api/share/" + e.share(page))
	require.Equal(t, 200, rec.Code, rec.Body.String())
}

// A restored database brings back links that were switched off since the
// backup, so `api admin after-restore` ends them all.
func TestEndAllSharesAfterARestore(t *testing.T) {
	e := newEnv(t)
	a := e.newPage(e.c, e.pid, "Satu", nil)
	b := e.newPage(e.c, e.pid, "Dua", nil)
	e.newPage(e.c, e.pid, "Privat", nil)
	tokA, tokB := e.share(a), e.share(b)
	n, err := pages.EndAllShares(context.Background(), e.pool)
	require.NoError(t, err)
	assert.EqualValues(t, 2, n)
	for _, tok := range []string{tokA, tokB} {
		assertUnavailable(t, e.public("/api/share/"+tok), "after restore")
	}
	n, err = pages.EndAllShares(context.Background(), e.pool)
	require.NoError(t, err)
	assert.Zero(t, n)
}
