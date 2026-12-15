package taskshare_test

// "Bagikan ke publik" of a task: who may switch it, what the link serves and,
// above all, what it never serves.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/projects"
	"pmapp/internal/server"
	"pmapp/internal/storage"
	"pmapp/internal/taskshare"
	"pmapp/internal/testutil"
	"pmapp/internal/testutil/apienv"
)

type env struct{ *apienv.Env }

// newEnv is apienv with attachments switched on.
func newEnv(t *testing.T) *env {
	t.Helper()
	a := apienv.New(t, "ZQX", nil)
	store, err := storage.NewDiskStore(t.TempDir())
	require.NoError(t, err)
	a.H = server.New(server.Deps{Pool: a.Pool, BaseURL: apienv.BaseURL, Workflow: a.WF, Store: store,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")}})
	return &env{a}
}

func (e *env) ok(want int, method, path, body string, c *http.Cookie, hdr ...string) []byte {
	e.T.Helper()
	rec := e.Do(method, path, body, c, hdr...)
	require.Equal(e.T, want, rec.Code, "%s %s: %s", method, path, rec.Body.String())
	return rec.Body.Bytes()
}

func (e *env) exec(q string, args ...any) {
	e.T.Helper()
	_, err := e.Pool.Exec(context.Background(), q, args...)
	require.NoError(e.T, err)
}

func (e *env) item(c *http.Cookie, pid uuid.UUID, body map[string]any) uuid.UUID {
	e.T.Helper()
	b, _ := json.Marshal(body)
	var out struct{ Item struct{ ID uuid.UUID } }
	raw := e.ok(201, "POST", "/api/projects/"+pid.String()+"/items", string(b), c)
	require.NoError(e.T, json.Unmarshal(raw, &out))
	if out.Item.ID == uuid.Nil {
		var flat struct{ ID uuid.UUID }
		require.NoError(e.T, json.Unmarshal(raw, &flat))
		return flat.ID
	}
	return out.Item.ID
}

func (e *env) attach(c *http.Cookie, item uuid.UUID, name string, content []byte) uuid.UUID {
	e.T.Helper()
	var out struct{ Attachment struct{ ID uuid.UUID } }
	raw := e.ok(201, "POST", "/api/items/"+item.String()+"/attachments", string(content), c,
		"Content-Type", "application/octet-stream", "X-File-Name", name)
	require.NoError(e.T, json.Unmarshal(raw, &out))
	return out.Attachment.ID
}

func pngBytes(t *testing.T) []byte {
	t.Helper()
	var b bytes.Buffer
	require.NoError(t, png.Encode(&b, image.NewRGBA(image.Rect(0, 0, 8, 8))))
	return b.Bytes()
}

func sharePath(id uuid.UUID) string { return "/api/items/" + id.String() + "/share" }

type state struct {
	Public bool    `json:"is_public"`
	URL    *string `json:"url"`
}

func (e *env) state(method string, id uuid.UUID, c *http.Cookie) state {
	e.T.Helper()
	var s state
	require.NoError(e.T, json.Unmarshal(e.ok(200, method, sharePath(id), "", c), &s))
	return s
}

var shareURL = regexp.MustCompile(`^http://localhost:8780/s/([A-Za-z0-9_-]{43})$`)

func (e *env) share(id uuid.UUID) string {
	e.T.Helper()
	s := e.state("POST", id, e.C)
	require.True(e.T, s.Public)
	require.NotNil(e.T, s.URL)
	m := shareURL.FindStringSubmatch(*s.URL)
	require.NotNil(e.T, m, *s.URL)
	return m[1]
}

// public reads a path the way a stranger does: no cookie, no Origin.
func (e *env) public(path string, hdr ...string) *httptest.ResponseRecorder {
	return e.publicFrom(path, "198.51.100.7", hdr...)
}

func (e *env) publicFrom(path, ip string, hdr ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("GET", path, nil)
	req.RemoteAddr = ip + ":40000"
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	rec := httptest.NewRecorder()
	e.H.ServeHTTP(rec, req)
	return rec
}

func assertPublicHeaders(t *testing.T, rec *httptest.ResponseRecorder, what string) {
	t.Helper()
	assert.Equal(t, "no-store", rec.Header().Get("Cache-Control"), what)
	assert.Equal(t, "no-referrer", rec.Header().Get("Referrer-Policy"), what)
	assert.Equal(t, "noindex, nofollow", rec.Header().Get("X-Robots-Tag"), what)
}

const unavailable = `{"error":{"code":"share_not_found","message":"Halaman tidak tersedia."}}`

func assertUnavailable(t *testing.T, rec *httptest.ResponseRecorder, what string) {
	t.Helper()
	assert.Equal(t, 404, rec.Code, what)
	assert.Equal(t, unavailable, strings.TrimSpace(rec.Body.String()), what)
	assertPublicHeaders(t, rec, what)
}

// assertDead: the task and its file, preview included, answer like a link
// that never existed.
func (e *env) assertDead(token string, file uuid.UUID, what string) {
	e.T.Helper()
	assertUnavailable(e.T, e.public("/api/share/"+token), what)
	assertUnavailable(e.T, e.public("/api/share/"+token+"/files/"+file.String()), what+": file")
	assertUnavailable(e.T, e.public("/api/share/"+token+"/files/"+file.String()+"/thumb"), what+": thumb")
}

func keys(t *testing.T, raw []byte) []string {
	t.Helper()
	var m map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(raw, &m), string(raw))
	var out []string
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

func TestPermissionMatrix(t *testing.T) {
	e := newEnv(t)
	private := e.Project(e.C, "RHS", true).ID
	creator := e.User("c@x.test", "Creator", "member")
	other := e.User("o@x.test", "Other", "member")
	e.User("out@x.test", "Outsider", "member")
	e.User("f@x.test", "Admin Lain", "admin")
	members := "/api/projects/" + private.String() + "/members"
	for _, id := range []uuid.UUID{creator, other} {
		e.ok(204, "POST", members, `{"user_id":"`+id.String()+`"}`, e.C)
	}
	cc, oc, out, foreign := e.Login("c@x.test"), e.Login("o@x.test"), e.Login("out@x.test"), e.Login("f@x.test")
	item := e.item(cc, private, map[string]any{"title": "Rahasia"})

	// Nobody without a session; a task hidden from the user looks missing, an
	// outside admin included.
	for _, m := range []string{"GET", "POST", "DELETE"} {
		assert.Equal(t, 401, e.Do(m, sharePath(item), "", nil).Code, m)
		for _, c := range []*http.Cookie{out, foreign} {
			hidden := e.Do(m, sharePath(item), "", c)
			missing := e.Do(m, sharePath(uuid.Must(uuid.NewV7())), "", c)
			assert.Equal(t, 404, hidden.Code, m)
			assert.Equal(t, missing.Body.String(), hidden.Body.String(), m)
		}
	}

	// A member who is neither creator nor admin may look, not switch.
	s := e.state("GET", item, oc)
	assert.False(t, s.Public)
	assert.Nil(t, s.URL)
	for _, m := range []string{"POST", "DELETE"} {
		rec := e.Do(m, sharePath(item), "", oc)
		assert.Equal(t, 403, rec.Code, m)
		assert.Contains(t, rec.Body.String(), "Hanya pembuat task atau admin yang bisa mengubahnya.")
	}

	// The creator may, on and off; so may an admin who did not create it.
	for _, c := range []*http.Cookie{cc, e.C} {
		on := e.state("POST", item, c)
		assert.True(t, on.Public)
		assert.Equal(t, on.URL, e.state("GET", item, oc).URL, "a member sees the link")
		assert.Equal(t, 403, e.Do("DELETE", sharePath(item), "", oc).Code)
		off := e.state("DELETE", item, c)
		assert.False(t, off.Public)
		assert.Nil(t, off.URL)
	}

	// Cross-origin and Origin-less writes are refused like every mutation.
	for _, origin := range []string{"https://evil.example", ""} {
		req := httptest.NewRequest("POST", sharePath(item), nil)
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		req.AddCookie(e.C)
		rec := httptest.NewRecorder()
		e.H.ServeHTTP(rec, req)
		assert.Equal(t, 403, rec.Code, origin)
	}
	assert.False(t, e.state("GET", item, e.C).Public)

	// API tokens have no share routes, reading included.
	raw := testutil.InsertAPIToken(t, e.Pool, e.UID, testutil.TokenOpts{})
	for _, m := range []string{"GET", "POST", "DELETE"} {
		rec := e.DoToken(m, sharePath(item), "", raw)
		assert.Equal(t, 403, rec.Code, m)
		assert.Contains(t, rec.Body.String(), "token_not_allowed", m)
	}
	for _, r := range server.MCPRoutes {
		assert.NotContains(t, r.Pattern, "share", "no MCP tool reaches a link")
	}

	// A creator who was removed from the project loses the switch.
	e.ok(204, "DELETE", members+"/"+creator.String(), "", e.C)
	assert.Equal(t, 404, e.Do("POST", sharePath(item), "", cc).Code)
}

func TestOffKillsTheLinkAndOnMakesANewOne(t *testing.T) {
	e := newEnv(t)
	item := e.item(e.C, e.P.ID, map[string]any{"title": "Task"})
	file := e.attach(e.C, item, "a.png", pngBytes(t))
	first := e.share(item)
	assert.Equal(t, first, e.share(item), "on while on keeps the link")
	require.Equal(t, 200, e.public("/api/share/"+first).Code)
	require.Equal(t, 200, e.public("/api/share/"+first+"/files/"+file.String()).Code)

	e.state("DELETE", item, e.C)
	e.assertDead(first, file, "switched off")
	e.state("DELETE", item, e.C) // idempotent

	second := e.share(item)
	assert.NotEqual(t, first, second)
	e.assertDead(first, file, "the old link stays dead")
	assert.Equal(t, 200, e.public("/api/share/"+second).Code)
}

func TestWhatCannotBeShared(t *testing.T) {
	e := newEnv(t)
	item := e.item(e.C, e.P.ID, map[string]any{"title": "Task"})
	other := e.item(e.C, e.P.ID, map[string]any{"title": "Lain"})
	file := e.attach(e.C, item, "a.png", pngBytes(t))
	tok := e.share(item)

	// An archived (done) task keeps its link.
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id = $1`, item)
	assert.Equal(t, 200, e.public("/api/share/"+tok).Code, "archived task")
	assert.Equal(t, 200, e.public("/api/share/"+tok+"/files/"+file.String()).Code, "archived task: file")
	assert.True(t, e.state("GET", item, e.C).Public)

	// An archived project: closed, not to be switched on, off still works.
	e.ok(200, "POST", "/api/projects/"+e.P.ID.String()+"/archive", "", e.C)
	e.assertDead(tok, file, "archived project")
	rec := e.Do("POST", sharePath(other), "", e.C)
	assert.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), "project_archived")
	e.ok(200, "POST", "/api/projects/"+e.P.ID.String()+"/unarchive", "", e.C)
	assert.Equal(t, 200, e.public("/api/share/"+tok).Code, "works again")
	e.ok(200, "POST", "/api/projects/"+e.P.ID.String()+"/archive", "", e.C)
	assert.False(t, e.state("DELETE", item, e.C).Public)
	e.ok(200, "POST", "/api/projects/"+e.P.ID.String()+"/unarchive", "", e.C)
	e.assertDead(tok, file, "revoked while archived")

	// An intake request is not shared, and a link on one is dead.
	req := e.item(e.C, e.P.ID, map[string]any{"title": "Permintaan", "intake": true})
	rec = e.Do("POST", sharePath(req), "", e.C)
	assert.Equal(t, 409, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), "item_in_intake")
	tok = e.share(item)
	for _, st := range []string{"pending", "declined"} {
		e.exec(`UPDATE work_items SET intake_state = $2, intake_declined_at = now() WHERE id = $1`, item, st)
		e.assertDead(tok, file, "intake "+st)
	}
	e.exec(`UPDATE work_items SET intake_state = 'accepted' WHERE id = $1`, item)
	assert.Equal(t, 200, e.public("/api/share/"+tok).Code, "accepted")

	// The hidden system project, whatever is stored there.
	e.exec(`UPDATE work_items SET project_id = $2 WHERE id = $1`, other, projects.SystemID)
	rec = e.Do("POST", sharePath(other), "", e.C)
	assert.Equal(t, 403, rec.Code, rec.Body.String())
	assert.Contains(t, rec.Body.String(), "system_project")
	e.exec(`UPDATE work_items SET share_token = 'x', share_token_hash = sha256('x'::bytea) WHERE id = $1`, other)
	assertUnavailable(t, e.public("/api/share/"+strings.Repeat("A", 43)), "unknown")

	// Deleted: closed for good.
	e.ok(204, "DELETE", "/api/items/"+item.String(), "", e.C)
	e.assertDead(tok, file, "deleted")
	assert.Equal(t, 404, e.Do("POST", sharePath(item), "", e.C).Code)
}

type publicTask struct {
	Kind        string          `json:"kind"`
	Key         string          `json:"key"`
	Title       string          `json:"title"`
	Description json.RawMessage `json:"description"`
	Status      string          `json:"status"`
	DueDate     *string         `json:"due_date"`
	Subtasks    *struct {
		Done  int `json:"done"`
		Total int `json:"total"`
	} `json:"subtasks"`
	Attachments []json.RawMessage `json:"attachments"`
}

func (e *env) view(token string) (publicTask, string) {
	e.T.Helper()
	rec := e.public("/api/share/" + token)
	require.Equal(e.T, 200, rec.Code, rec.Body.String())
	assertPublicHeaders(e.T, rec, "task")
	var out publicTask
	require.NoError(e.T, json.Unmarshal(rec.Body.Bytes(), &out))
	assert.Equal(e.T, []string{"attachments", "description", "due_date", "key", "kind", "status", "subtasks", "title"}, keys(e.T, rec.Body.Bytes()))
	return out, rec.Body.String()
}

func TestPublicViewCarriesNothingElse(t *testing.T) {
	e := newEnv(t)
	pid := e.P.ID
	budi := e.User("budi.santoso@x.test", "Budi Santoso", "member")
	other := e.Project(e.C, "OTH", false).ID

	parent := e.item(e.C, pid, map[string]any{"title": "Induk rahasia"})
	item := e.item(e.C, pid, map[string]any{"title": "Perbaiki laporan", "due_date": "2026-12-31",
		"assignee_ids": []uuid.UUID{budi}, "requester_name": "Pemohon Sari", "requester_email": "sari@klien.test"})
	stranger := e.item(e.C, other, map[string]any{"title": "Task proyek lain"})
	sibling := e.item(e.C, pid, map[string]any{"title": "Task tetangga"})
	mine := e.attach(e.C, item, "layar.png", pngBytes(t))
	plain := e.attach(e.C, item, "catatan.txt", []byte("isi catatan"))
	theirs := e.attach(e.C, sibling, "tetangga.png", pngBytes(t))
	parents := e.attach(e.C, parent, "induk.png", pngBytes(t))
	foreign := e.attach(e.C, stranger, "lain.png", pngBytes(t))
	e.ok(201, "POST", "/api/items/"+item.String()+"/comments",
		`{"body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"komentar-rahasia"}]}]}}`, e.C)

	// Stored directly: the public body must not trust what is in the column.
	doc := fmt.Sprintf(`{"type":"doc","secretRoot":"s3cr3t-root","content":[
	 {"type":"paragraph","attrs":{"data-user":"s3cr3t-attr"},"content":[
	   {"type":"text","text":"Halo "},
	   {"type":"mention","attrs":{"id":"%s","label":"Budi Santoso"}},
	   {"type":"text","text":"tautan","marks":[{"type":"link","attrs":{"href":"javascript:alert(1)"}}]}]},
	 {"type":"image","attrs":{"src":"/api/attachments/%s","alt":"s3cr3t-alt"}},
	 {"type":"image","attrs":{"src":"http://localhost:8780/api/attachments/%s/thumb"}},
	 {"type":"image","attrs":{"src":"/api/attachments/%s"}},
	 {"type":"image","attrs":{"src":"/api/attachments/%s"}},
	 {"type":"image","attrs":{"src":"https://tracker.example/s3cr3t.png"}}]}`, budi, mine, mine, theirs, plain)
	e.exec(`UPDATE work_items SET description = $2::jsonb, description_text = 's3cr3t-text' WHERE id = $1`, item, doc)

	tok := e.share(item)
	got, raw := e.view(tok)
	assert.Equal(t, "task", got.Kind)
	assert.Equal(t, "ZQX-2", got.Key)
	assert.Equal(t, "Perbaiki laporan", got.Title)
	assert.Equal(t, "unstarted", got.Status)
	require.NotNil(t, got.DueDate)
	assert.Equal(t, "2026-12-31", *got.DueDate)
	assert.Nil(t, got.Subtasks, "no sub-tasks: no progress")
	hidden := `{"type":"paragraph","content":[{"type":"text","text":"Gambar tidak ditampilkan di tautan publik."}]}`
	assert.JSONEq(t, fmt.Sprintf(`{"type":"doc","content":[
		{"type":"paragraph","content":[{"type":"text","text":"Halo "},{"type":"text","text":"Anggota"},{"type":"text","text":"tautan"}]},
		{"type":"image","attrs":{"id":"%s"}},
		{"type":"image","attrs":{"id":"%s"}},
		%s,%s,%s]}`, mine, mine, hidden, hidden, hidden), string(got.Description))
	require.Len(t, got.Attachments, 2)
	for _, a := range got.Attachments {
		assert.Equal(t, []string{"file_name", "has_preview", "id", "size_bytes"}, keys(t, a))
	}
	assert.Contains(t, string(got.Attachments[0]), mine.String())
	assert.Contains(t, string(got.Attachments[1]), plain.String())

	forbidden := []string{budi.String(), e.UID.String(), "Budi", "Santoso", "Sari", "sari@klien.test", "@x.test", "Admin",
		"Proyek", pid.String(), item.String(), parent.String(), sibling.String(), theirs.String(), parents.String(), foreign.String(),
		"komentar-rahasia", "Induk rahasia", "tetangga", "s3cr3t", "javascript:", "storage"}
	for _, f := range forbidden {
		assert.NotContains(t, raw, f)
	}

	// The link opens nothing else: no other task's file, no page route, no member api.
	for name, id := range map[string]string{"another task": theirs.String(), "parent's": parents.String(),
		"another project's": foreign.String(), "unknown": uuid.Must(uuid.NewV7()).String(), "not an id": "x", "a task id": item.String()} {
		assertUnavailable(t, e.public("/api/share/"+tok+"/files/"+id), name)
		assertUnavailable(t, e.public("/api/share/"+tok+"/files/"+id+"/thumb"), name+" thumb")
	}
	assertUnavailable(t, e.public("/api/share/"+tok+"/pages/"+uuid.NewString()), "a task has no sub-pages")
	for _, p := range []string{"/api/items/" + item.String(), sharePath(item), "/api/attachments/" + mine.String()} {
		assert.Equal(t, 401, e.public(p).Code, p)
	}

	// A sub-task shows nothing of its parent; a parent only counts its sub-tasks.
	for i, title := range []string{"Anak selesai", "Anak belum", "Anak batal", "Anak arsip", "Anak terhapus"} {
		child := e.item(e.C, pid, map[string]any{"title": title, "parent_id": parent})
		category := map[int]string{0: "done", 2: "cancelled"}[i]
		if category != "" {
			e.exec(`UPDATE work_items SET status_id = (SELECT id FROM statuses WHERE project_id = $2 AND category = $3 LIMIT 1) WHERE id = $1`, child, pid, category)
		}
		switch i {
		case 3:
			e.exec(`UPDATE work_items SET archived_at = now() WHERE id = $1`, child)
		case 4:
			e.ok(204, "DELETE", "/api/items/"+child.String(), "", e.C)
		}
		if i == 1 {
			sub, subRaw := e.view(e.share(child))
			assert.Nil(t, sub.Subtasks)
			assert.Equal(t, "null", string(sub.Description))
			assert.Empty(t, sub.Attachments)
			assert.NotContains(t, subRaw, "Induk")
			assert.NotContains(t, subRaw, parent.String())
		}
	}
	up, upRaw := e.view(e.share(parent))
	require.NotNil(t, up.Subtasks)
	assert.Equal(t, 1, up.Subtasks.Done)
	assert.Equal(t, 2, up.Subtasks.Total, "cancelled, archived and deleted ones count neither way")
	assert.NotContains(t, upRaw, "Anak")
}

func TestFilesAreServedLikeDownloads(t *testing.T) {
	e := newEnv(t)
	item := e.item(e.C, e.P.ID, map[string]any{"title": "Task"})
	img := pngBytes(t)
	a := e.attach(e.C, item, "layar%20utama.png", img)
	h := e.attach(e.C, item, "jahat.html", []byte("<!DOCTYPE html><script>alert(1)</script>"))
	tok := e.share(item)
	base := "/api/share/" + tok + "/files/"

	for name, c := range map[string]struct{ path, ctype, disposition string }{
		"image": {base + a.String(), "image/png", `attachment; filename="layar utama.png"; filename*=UTF-8''layar%20utama.png`},
		"thumb": {base + a.String() + "/thumb", "image/jpeg", `attachment; filename="layar utama.jpg"; filename*=UTF-8''layar%20utama.jpg`},
		"html":  {base + h.String(), "text/html; charset=utf-8", `attachment; filename="jahat.html"; filename*=UTF-8''jahat.html`},
	} {
		rec := e.public(c.path)
		require.Equal(t, 200, rec.Code, "%s: %s", name, rec.Body.String())
		assert.Equal(t, c.ctype, rec.Header().Get("Content-Type"), name)
		assert.Equal(t, c.disposition, rec.Header().Get("Content-Disposition"), name)
		assert.Equal(t, "nosniff", rec.Header().Get("X-Content-Type-Options"), name)
		assert.Equal(t, "sandbox; default-src 'none'", rec.Header().Get("Content-Security-Policy"), name)
		assert.Equal(t, "same-origin", rec.Header().Get("Cross-Origin-Resource-Policy"), name)
		assert.Empty(t, rec.Header().Get("ETag"), name)
		assertPublicHeaders(t, rec, name)
	}
	got, _ := io.ReadAll(e.public(base + a.String()).Body)
	assert.Equal(t, img, got)
	assertUnavailable(t, e.public(base+h.String()+"/thumb"), "no preview")

	// Added after sharing: public too. Removed: gone at once.
	late := e.attach(e.C, item, "susulan.txt", []byte("x"))
	task, _ := e.view(tok)
	assert.Len(t, task.Attachments, 3)
	assert.Equal(t, 200, e.public(base+late.String()).Code)
	e.ok(204, "DELETE", "/api/attachments/"+late.String(), "", e.C)
	assertUnavailable(t, e.public(base+late.String()), "removed")

	// Writes are not routed.
	for _, m := range []string{"POST", "DELETE"} {
		assert.NotEqual(t, 200, e.Do(m, base+a.String(), "", nil).Code, m)
	}
}

func TestFileRateLimitPerIP(t *testing.T) {
	e := newEnv(t)
	item := e.item(e.C, e.P.ID, map[string]any{"title": "Task"})
	a := e.attach(e.C, item, "a.txt", []byte("x"))
	path := "/api/share/" + e.share(item) + "/files/" + a.String()
	for i := range taskshare.FilesPerMinute {
		require.Equal(t, 200, e.publicFrom(path, "198.51.100.1").Code, "request %d", i+1)
	}
	rec := e.publicFrom(path, "198.51.100.1")
	assert.Equal(t, 429, rec.Code)
	assertPublicHeaders(t, rec, "limited")
	assert.Equal(t, 200, e.publicFrom(path, "198.51.100.2").Code, "another address")
}

// The link is a change members see (badge), not the task's own: updated_at
// stays, one item.updated per switch, and the token is in no event.
func TestStateReachesMembersButNeverTheToken(t *testing.T) {
	e := newEnv(t)
	item := e.item(e.C, e.P.ID, map[string]any{"title": "Task"})
	var before, after string
	require.NoError(t, e.Pool.QueryRow(context.Background(), `SELECT updated_at::text FROM work_items WHERE id = $1`, item).Scan(&before))
	tok := e.share(item)
	assert.Contains(t, string(e.ok(200, "GET", "/api/projects/"+e.P.ID.String()+"/snapshot", "", e.C)), `"is_public":true`)
	assert.Contains(t, string(e.ok(200, "GET", "/api/items/"+item.String(), "", e.C)), `"is_public":true`)
	e.state("DELETE", item, e.C)
	assert.NotContains(t, string(e.ok(200, "GET", "/api/items/"+item.String(), "", e.C)), "is_public")

	var events []string
	require.NoError(t, e.Pool.QueryRow(context.Background(), `SELECT array_agg(type || ' v' || version || ' ' ||
		COALESCE(payload->>'is_public', 'false') ORDER BY seq) FROM project_events WHERE entity_id = $1 AND payload::text NOT LIKE '%' || $2 || '%'`,
		item, tok).Scan(&events))
	assert.Equal(t, []string{"item.created v1 false", "item.updated v2 true", "item.updated v3 false"}, events)
	require.NoError(t, e.Pool.QueryRow(context.Background(), `SELECT updated_at::text FROM work_items WHERE id = $1`, item).Scan(&after))
	assert.Equal(t, before, after)
}

func TestEndAllAfterARestore(t *testing.T) {
	e := newEnv(t)
	a := e.item(e.C, e.P.ID, map[string]any{"title": "Satu"})
	b := e.item(e.C, e.P.ID, map[string]any{"title": "Dua"})
	e.item(e.C, e.P.ID, map[string]any{"title": "Privat"})
	tokA, tokB := e.share(a), e.share(b)
	n, err := taskshare.EndAll(context.Background(), e.Pool)
	require.NoError(t, err)
	assert.EqualValues(t, 2, n)
	for _, tok := range []string{tokA, tokB} {
		assertUnavailable(t, e.public("/api/share/"+tok), "after restore")
	}
	n, err = taskshare.EndAll(context.Background(), e.Pool)
	require.NoError(t, err)
	assert.Zero(t, n)
}
