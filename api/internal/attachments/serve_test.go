package attachments_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/attachments"
	"pmapp/internal/auth"
	"pmapp/internal/events"
	"pmapp/internal/storage"
	"pmapp/internal/testutil"
)

func (e *env) get(path string, c *http.Cookie, hdr ...string) *httptest.ResponseRecorder {
	return e.do("GET", path, nil, c, hdr...)
}

func TestServeHeaders(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Serve")
	cases := map[string]struct {
		name string
		body []byte
	}{
		"png":          {"gambar.png", fixture(t, "image-1200x800.png")},
		"svg":          {"gambar.svg", fixture(t, "drawing.svg")},
		"html as .png": {"nakal.png", fixture(t, "page.html")},
	}
	for label, c := range cases {
		d := created(t, e.upload(it.ID, c.name, bytes.NewReader(c.body)))
		if label == "png" {
			require.True(t, d.HasPreview, "the png case exercises the thumb path")
		}
		check := func(rec *httptest.ResponseRecorder, wantType string) {
			t.Helper()
			require.Equal(t, http.StatusOK, rec.Code, label)
			h := rec.Header()
			assert.True(t, strings.HasPrefix(h.Get("Content-Disposition"), "attachment;"), label+": "+h.Get("Content-Disposition"))
			assert.Equal(t, "nosniff", h.Get("X-Content-Type-Options"), label)
			assert.Equal(t, "sandbox; default-src 'none'", h.Get("Content-Security-Policy"), label)
			assert.Equal(t, "same-origin", h.Get("Cross-Origin-Resource-Policy"), label)
			assert.Equal(t, "private, no-cache", h.Get("Cache-Control"), label)
			assert.NotEmpty(t, h.Get("ETag"), label)
			assert.Equal(t, wantType, h.Get("Content-Type"), label)
		}
		rec := e.get("/api/attachments/"+d.ID.String(), e.c)
		check(rec, d.ContentType)
		assert.Equal(t, c.body, rec.Body.Bytes(), label+": the bytes come back unchanged")
		if d.HasPreview {
			th := e.get("/api/attachments/"+d.ID.String()+"/thumb", e.c)
			check(th, "image/jpeg")
			assert.NotEqual(t, rec.Header().Get("ETag"), th.Header().Get("ETag"))
			assert.True(t, strings.HasSuffix(th.Header().Get("ETag"), `-t"`))
		} else {
			assert.Equal(t, http.StatusNotFound, e.get("/api/attachments/"+d.ID.String()+"/thumb", e.c).Code, label+": no preview, no thumb")
		}
	}
	// Only raster images are ever rendered inline by the web; SVG and HTML are not previews.
	svg := created(t, e.upload(it.ID, "b.svg", bytes.NewReader(fixture(t, "drawing.svg"))))
	assert.False(t, svg.HasPreview)
}

func TestContentDispositionUnicode(t *testing.T) {
	assert.Equal(t, `attachment; filename="Laporan Q1 _ final.pdf"; filename*=UTF-8''Laporan%20Q1%20%E2%80%93%20final.pdf`,
		attachments.ContentDisposition("Laporan Q1 – final.pdf"))
	got := attachments.ContentDisposition(`a"b\c;d.txt`)
	assert.Equal(t, `attachment; filename="a_b_c;d.txt"; filename*=UTF-8''a%22b%5Cc%3Bd.txt`, got, "quote and backslash can never close the quoted string")
	assert.Equal(t, `attachment; filename="_"; filename*=UTF-8''%F0%9F%98%80`, attachments.ContentDisposition("😀"))
	assert.NotContains(t, attachments.ContentDisposition("x\r\nSet-Cookie: a=b"), "\n")
}

func TestServeRangeAndConditional(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Range")
	d := created(t, e.upload(it.ID, "angka.txt", strings.NewReader("0123456789abcdefghij")))
	rec := e.get("/api/attachments/"+d.ID.String(), e.c, "Range", "bytes=0-9")
	assert.Equal(t, http.StatusPartialContent, rec.Code)
	assert.Equal(t, "0123456789", rec.Body.String())
	assert.Equal(t, "bytes 0-9/20", rec.Header().Get("Content-Range"))
	assert.Equal(t, "private, no-cache", rec.Header().Get("Cache-Control"))
	assert.Equal(t, "nosniff", rec.Header().Get("X-Content-Type-Options"))

	full := e.get("/api/attachments/"+d.ID.String(), e.c)
	etag := full.Header().Get("ETag")
	require.NotEmpty(t, etag)
	rec = e.get("/api/attachments/"+d.ID.String(), e.c, "If-None-Match", etag)
	assert.Equal(t, http.StatusNotModified, rec.Code)
	assert.Empty(t, rec.Body.String())
	rec = e.get("/api/attachments/"+d.ID.String(), e.c, "If-None-Match", `"lain"`)
	assert.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, http.StatusUnauthorized, e.get("/api/attachments/"+d.ID.String(), nil).Code, "a session is required (also for 304s)")
}

// seedBlobAttachment writes a real blob and thumb for a new attachment row
// on item in project pid.
func (e *env) seedBlobAttachment(pid, itemID, by uuid.UUID) uuid.UUID {
	e.t.Helper()
	ctx := context.Background()
	put := func(body string) string {
		k, err := storage.NewKey()
		require.NoError(e.t, err)
		_, _, err = e.disk.Put(ctx, k, strings.NewReader(body))
		require.NoError(e.t, err)
		return k
	}
	id := uuid.Must(uuid.NewV7())
	e.exec(`INSERT INTO attachments (id, project_id, item_id, uploader_user_id, file_name, content_type, size_bytes, sha256, storage_key, thumb_key, width, height)
		VALUES ($1,$2,$3,$4,'x.png','image/png',4,sha256('x'),$5,$6,10,10)`, id, pid, itemID, by, put("blob"), put("thmb"))
	return id
}

func TestServeHidesFromNonViewers(t *testing.T) {
	e := newEnv(t, nil)
	f := testutil.NewVisFixture(t, e.pool)
	sess := auth.NewSessions(e.pool)
	cookie := map[uuid.UUID]*http.Cookie{}
	for _, u := range f.Users() {
		raw, err := sess.Create(context.Background(), u)
		require.NoError(t, err)
		cookie[u] = &http.Cookie{Name: "pm_session", Value: raw}
	}
	att := map[uuid.UUID]uuid.UUID{}
	for i, p := range f.Projects() {
		st, it := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
		e.exec(`INSERT INTO statuses (id, project_id, name, category, position, color) VALUES ($1,$2,'To Do','unstarted',1,'#000')`, st, p)
		e.exec(`INSERT INTO work_items (id, project_id, number, type, title, status_id, sort_key, created_by) VALUES ($1,$2,$3,'task','t',$4,'a',$5)`, it, p, i+1, st, f.AdminMember)
		att[p] = e.seedBlobAttachment(p, it, f.AdminMember)
	}
	for _, u := range f.Users() {
		for _, p := range f.Projects() {
			for _, suffix := range []string{"", "/thumb"} {
				rec := e.get("/api/attachments/"+att[p].String()+suffix, cookie[u])
				if f.Expect(u, p) {
					assert.Equal(t, http.StatusOK, rec.Code, "user %s project %s%s", u, p, suffix)
				} else {
					require.Equal(t, http.StatusNotFound, rec.Code, "user %s project %s%s", u, p, suffix)
					assert.Equal(t, apiErr{"attachment_not_found", "Lampiran tidak ditemukan."}, errOf(t, rec))
				}
			}
		}
	}
	// A hidden user's matching If-None-Match gets 404, never a 304.
	etag := e.get("/api/attachments/"+att[f.Private].String(), cookie[f.Member]).Header().Get("ETag")
	require.NotEmpty(t, etag)
	rec := e.get("/api/attachments/"+att[f.Private].String(), cookie[f.NonMember], "If-None-Match", etag)
	assert.Equal(t, http.StatusNotFound, rec.Code)
	// The same answer for an id that never existed, and for a deleted task.
	rec = e.get("/api/attachments/"+uuid.Must(uuid.NewV7()).String(), cookie[f.Member])
	assert.Equal(t, apiErr{"attachment_not_found", "Lampiran tidak ditemukan."}, errOf(t, rec))
	assert.Equal(t, http.StatusNotFound, e.get("/api/attachments/bukan-uuid", cookie[f.Member]).Code)
	e.exec(`UPDATE work_items SET deleted_at = now() WHERE project_id = $1`, f.Public)
	for _, suffix := range []string{"", "/thumb"} {
		rec = e.get("/api/attachments/"+att[f.Public].String()+suffix, cookie[f.Member])
		assert.Equal(t, http.StatusNotFound, rec.Code, "soft-deleted task"+suffix)
	}
}

func TestListAttachments(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Daftar")
	a := created(t, e.upload(it.ID, "a.txt", strings.NewReader("a")))
	b := created(t, e.upload(it.ID, "b.txt", strings.NewReader("b")))
	rec := e.get("/api/items/"+it.ID.String()+"/attachments", e.c)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var out struct {
		Attachments []json.RawMessage `json:"attachments"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &out))
	require.Len(t, out.Attachments, 2)
	assert.Equal(t, dtoKeys, keys(t, out.Attachments[0]))
	var first, second dto
	require.NoError(t, json.Unmarshal(out.Attachments[0], &first))
	require.NoError(t, json.Unmarshal(out.Attachments[1], &second))
	assert.Equal(t, []uuid.UUID{a.ID, b.ID}, []uuid.UUID{first.ID, second.ID}, "upload order")

	empty := e.item("Kosong")
	rec = e.get("/api/items/"+empty.ID.String()+"/attachments", e.c)
	assert.JSONEq(t, `{"attachments":[]}`, rec.Body.String())

	priv, _ := e.project(e.c, "LST", true)
	hidden := e.itemIn(priv, "Rahasia")
	e.user("m@x.test", "Member", "member")
	rec = e.get("/api/items/"+hidden.ID.String()+"/attachments", e.login("m@x.test"))
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Equal(t, "item_not_found", errOf(t, rec).Code)
	e.exec(`UPDATE work_items SET deleted_at = now() WHERE id=$1`, empty.ID)
	assert.Equal(t, http.StatusNotFound, e.get("/api/items/"+empty.ID.String()+"/attachments", e.c).Code)
}

func TestServeMissingBlob404(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Hilang")
	d := created(t, e.upload(it.ID, "gambar.png", bytes.NewReader(fixture(t, "image-1200x800.png"))))
	for _, f := range e.files("attachments") {
		require.NoError(t, os.Remove(f))
	}
	for _, suffix := range []string{"", "/thumb"} {
		rec := e.get("/api/attachments/"+d.ID.String()+suffix, e.c)
		assert.Equal(t, http.StatusNotFound, rec.Code)
		assert.Equal(t, apiErr{"attachment_not_found", "Lampiran tidak ditemukan."}, errOf(t, rec))
		assert.Empty(t, rec.Header().Get("Content-Disposition"), "an error is not a download")
	}
}

func TestServeStoreDisabled404(t *testing.T) {
	e := newEnv(t, noStore)
	it := e.item("Mati")
	id := e.seedBlobAttachment(e.pid, it.ID, e.uid)
	assert.Equal(t, http.StatusNotFound, e.get("/api/attachments/"+id.String(), e.c).Code)
}

func TestDeleteAttachment(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Hapus")
	d := created(t, e.upload(it.ID, "gambar.png", bytes.NewReader(fixture(t, "image-1200x800.png"))))
	keep := created(t, e.upload(it.ID, "sisa.txt", strings.NewReader("sisa")))
	var sk string
	var tk *string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT storage_key, thumb_key FROM attachments WHERE id=$1`, d.ID).Scan(&sk, &tk))
	require.NotNil(t, tk)
	blobs := len(e.files("attachments"))

	rec := e.do("DELETE", "/api/attachments/"+d.ID.String(), nil, e.c, "X-Client-Mutation-Id", "cm-del")
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	assert.Zero(t, e.count(`SELECT count(*) FROM attachments WHERE id=$1`, d.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM deleted_attachments WHERE storage_key=$1 AND thumb_key=$2 AND deleted_at > now() - interval '1 minute'`, sk, *tk))
	assert.Len(t, e.files("attachments"), blobs, "the blobs stay for the sweep")
	assert.Equal(t, http.StatusNotFound, e.get("/api/attachments/"+d.ID.String(), e.c).Code)

	// An attachment of a soft-deleted task cannot be deleted (404).
	gone := e.item("Terhapus")
	g := created(t, e.upload(gone.ID, "g.txt", strings.NewReader("g")))
	e.exec(`UPDATE work_items SET deleted_at = now() WHERE id=$1`, gone.ID)
	rec = e.do("DELETE", "/api/attachments/"+g.ID.String(), nil, e.c, "X-Client-Mutation-Id", "cm-g")
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Equal(t, "attachment_not_found", errOf(t, rec).Code)

	evs := ofType(e.events(), events.AttachmentDeleted)
	require.Len(t, evs, 1)
	assert.Equal(t, d.ID, evs[0].EntityID)
	assert.Equal(t, "cm-del", evs[0].ClientMutationID)
	assert.Equal(t, []string{"attachment_count", "id", "item_id"}, keys(t, evs[0].Payload))
	assert.JSONEq(t, `{"id":"`+d.ID.String()+`","item_id":"`+it.ID.String()+`","attachment_count":1}`, string(evs[0].Payload))
	var kind string
	var data []byte
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT kind, data FROM activities WHERE item_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1`, it.ID).Scan(&kind, &data))
	assert.Equal(t, "attachment_removed", kind)
	assert.JSONEq(t, `{"id":"`+d.ID.String()+`","file_name":"gambar.png"}`, string(data))
	var ver int64
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT version FROM work_items WHERE id=$1`, it.ID).Scan(&ver))
	assert.Equal(t, it.Version, ver, "item version unchanged")

	// Last one: count 0; a second delete is 404.
	rec = e.do("DELETE", "/api/attachments/"+keep.ID.String(), nil, e.c, "X-Client-Mutation-Id", "cm-del2")
	require.Equal(t, http.StatusNoContent, rec.Code)
	evs = ofType(e.events(), events.AttachmentDeleted)
	require.Len(t, evs, 2)
	assert.JSONEq(t, `{"id":"`+keep.ID.String()+`","item_id":"`+it.ID.String()+`","attachment_count":0}`, string(evs[1].Payload))
	rec = e.do("DELETE", "/api/attachments/"+keep.ID.String(), nil, e.c, "X-Client-Mutation-Id", "cm-del3")
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Equal(t, "attachment_not_found", errOf(t, rec).Code)
}

func TestDeleteAttachmentGates(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Gate")
	d := created(t, e.upload(it.ID, "a.txt", strings.NewReader("a")))
	del := func(c *http.Cookie, id uuid.UUID) *httptest.ResponseRecorder {
		return e.do("DELETE", "/api/attachments/"+id.String(), nil, c, "X-Client-Mutation-Id", "cm-g")
	}
	// Origin and session are enforced.
	req := httptest.NewRequest("DELETE", "/api/attachments/"+d.ID.String(), nil)
	req.AddCookie(e.c)
	req.Header.Set("Origin", "http://evil.test")
	rec := httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusForbidden, rec.Code)
	assert.Equal(t, http.StatusUnauthorized, del(nil, d.ID).Code)
	// An over-long mutation id is refused before anything happens.
	assert.Equal(t, http.StatusUnprocessableEntity, e.do("DELETE", "/api/attachments/"+d.ID.String(), nil, e.c, "X-Client-Mutation-Id", strings.Repeat("x", 65)).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM attachments WHERE id=$1`, d.ID))

	// A user who cannot see the project gets the same 404 as a missing id.
	priv, _ := e.project(e.c, "PRV", true)
	pit := e.itemIn(priv, "Rahasia")
	pd := created(t, e.upload(pit.ID, "r.txt", strings.NewReader("r")))
	e.user("m@x.test", "Member", "member")
	rec = del(e.login("m@x.test"), pd.ID)
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Equal(t, "attachment_not_found", errOf(t, rec).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM attachments WHERE id=$1`, pd.ID))

	// A writer who is not the uploader may delete.
	e.user("w@x.test", "Penulis", "member")
	assert.Equal(t, http.StatusNoContent, del(e.login("w@x.test"), d.ID).Code, "any writer")

	// Archived task (ruling F21): 409, nothing changes.
	d2 := created(t, e.upload(it.ID, "b.txt", strings.NewReader("b")))
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id=$1`, it.ID)
	rec = del(e.c, d2.ID)
	assert.Equal(t, http.StatusConflict, rec.Code)
	assert.Equal(t, "item_archived", errOf(t, rec).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM attachments WHERE id=$1`, d2.ID))
	assert.Equal(t, http.StatusOK, e.get("/api/attachments/"+d2.ID.String(), e.c).Code, "an archived task's files stay readable")
	e.exec(`UPDATE work_items SET archived_at = NULL WHERE id=$1`, it.ID)

	// Archived project: 409 project_archived.
	e.exec(`UPDATE projects SET archived_at = now() WHERE id=$1`, e.pid)
	rec = del(e.c, d2.ID)
	assert.Equal(t, http.StatusConflict, rec.Code)
	assert.Equal(t, "project_archived", errOf(t, rec).Code)
	e.exec(`UPDATE projects SET archived_at = NULL WHERE id=$1`, e.pid)

	// Uploads disabled: deleting still works (the rows are what matter).
	e2 := newEnv(t, noStore)
	it2 := e2.item("Mati")
	id := e2.seedBlobAttachment(e2.pid, it2.ID, e2.uid)
	assert.Equal(t, http.StatusNoContent, e2.do("DELETE", "/api/attachments/"+id.String(), nil, e2.c, "X-Client-Mutation-Id", "cm-x").Code)
}

func TestDeleteItemMovesAttachmentsToDeleted(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Hapus task")
	other := e.item("Tetap")
	d := created(t, e.upload(it.ID, "gambar.png", bytes.NewReader(fixture(t, "image-1200x800.png"))))
	created(t, e.upload(it.ID, "b.txt", strings.NewReader("b")))
	created(t, e.upload(other.ID, "c.txt", strings.NewReader("c")))
	blobs := len(e.files("attachments"))
	var sk string
	var tk *string
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT storage_key, thumb_key FROM attachments WHERE id=$1`, d.ID).Scan(&sk, &tk))

	rec := e.do("DELETE", "/api/items/"+it.ID.String(), nil, e.c, "X-Client-Mutation-Id", "cm-di")
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	assert.Zero(t, e.count(`SELECT count(*) FROM attachments WHERE item_id=$1`, it.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM attachments WHERE item_id=$1`, other.ID), "other tasks keep theirs")
	assert.Equal(t, 2, e.count(`SELECT count(*) FROM deleted_attachments`))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM deleted_attachments WHERE storage_key=$1 AND thumb_key=$2`, sk, *tk))
	assert.Len(t, e.files("attachments"), blobs, "blobs stay for the sweep")
	assert.Equal(t, http.StatusNotFound, e.get("/api/attachments/"+d.ID.String(), e.c).Code)
}

// age sets a blob's write time.
func (e *env) age(key string, ago time.Duration) {
	e.t.Helper()
	var path string
	for _, f := range e.files("attachments") {
		if strings.HasSuffix(f, key) {
			path = f
		}
	}
	require.NotEmpty(e.t, path, key)
	at := time.Now().Add(-ago)
	require.NoError(e.t, os.Chtimes(path, at, at))
}

func (e *env) blob(body string) string {
	e.t.Helper()
	k, err := storage.NewKey()
	require.NoError(e.t, err)
	_, _, err = e.disk.Put(context.Background(), k, strings.NewReader(body))
	require.NoError(e.t, err)
	return k
}

func (e *env) has(key string) bool {
	e.t.Helper()
	f, err := e.disk.Open(context.Background(), key)
	if err != nil {
		return false
	}
	f.Close()
	return true
}

func TestSweep(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Sweep")
	ctx := context.Background()
	h := time.Hour

	// kept: a referenced blob and thumb (both old files), deleted 23 h ago, unrecorded 1 h old.
	refBlob, refThumb := e.blob("ref"), e.blob("thumb")
	e.age(refBlob, 100*h)
	e.age(refThumb, 100*h)
	e.exec(`INSERT INTO attachments (id, project_id, item_id, uploader_user_id, file_name, content_type, size_bytes, sha256, storage_key, thumb_key, width, height)
		VALUES ($1,$2,$3,$4,'x.png','image/png',3,sha256('x'),$5,$6,1,1)`, uuid.Must(uuid.NewV7()), e.pid, it.ID, e.uid, refBlob, refThumb)
	del23, del23t := e.blob("d23"), e.blob("d23t")
	e.exec(`INSERT INTO deleted_attachments (storage_key, thumb_key, deleted_at) VALUES ($1,$2, now() - interval '23 hours')`, del23, del23t)
	fresh := e.blob("fresh")
	e.age(fresh, 1*h)
	// A long-lived file deleted just now: the grace runs from deleted_at, not from the mtime.
	longLived := e.blob("old but just deleted")
	e.age(longLived, 500*h)
	e.exec(`INSERT INTO deleted_attachments (storage_key, deleted_at) VALUES ($1, now() - interval '1 hour')`, longLived)

	// removed: deleted 25 h ago (with its thumb, row too), unrecorded 25 h old.
	del25, del25t := e.blob("d25"), e.blob("d25t")
	e.exec(`INSERT INTO deleted_attachments (storage_key, thumb_key, deleted_at) VALUES ($1,$2, now() - interval '25 hours')`, del25, del25t)
	orphan := e.blob("orphan")
	e.age(orphan, 25*h)
	// A deleted-25h row whose blob is already gone: only the row goes.
	goneKey := e.blob("gone")
	require.NoError(t, e.disk.Delete(ctx, goneKey))
	e.exec(`INSERT INTO deleted_attachments (storage_key, deleted_at) VALUES ($1, now() - interval '30 hours')`, goneKey)

	// tmp: one 25 h old, one fresh.
	oldTmp, newTmp := e.dir+"/tmp/old-upload", e.dir+"/tmp/new-upload"
	require.NoError(t, os.WriteFile(oldTmp, []byte("x"), 0o600))
	require.NoError(t, os.WriteFile(newTmp, []byte("x"), 0o600))
	at := time.Now().Add(-25 * h)
	require.NoError(t, os.Chtimes(oldTmp, at, at))

	// Rows of a soft-deleted task (a deleter that skipped the hook) move.
	gone := e.item("Terhapus")
	gBlob := e.blob("g")
	e.age(gBlob, 100*h)
	e.exec(`INSERT INTO attachments (id, project_id, item_id, uploader_user_id, file_name, content_type, size_bytes, sha256, storage_key)
		VALUES ($1,$2,$3,$4,'g.txt','text/plain',1,sha256('x'),$5)`, uuid.Must(uuid.NewV7()), e.pid, gone.ID, e.uid, gBlob)
	e.exec(`UPDATE work_items SET deleted_at = now() WHERE id=$1`, gone.ID)

	res, err := attachments.Sweep(ctx, e.pool, e.store, time.Now())
	require.NoError(t, err)
	assert.Equal(t, attachments.SweepResult{Blobs: 3, Rows: 2, Tmp: 1}, res)
	for name, k := range map[string]string{"referenced": refBlob, "referenced thumb": refThumb, "deleted 23h": del23, "deleted 23h thumb": del23t,
		"unrecorded 1h": fresh, "old file deleted 1h ago": longLived, "soft-deleted task's blob": gBlob} {
		assert.True(t, e.has(k), name+" is kept")
	}
	for name, k := range map[string]string{"deleted 25h": del25, "deleted 25h thumb": del25t, "unrecorded 25h": orphan} {
		assert.False(t, e.has(k), name+" is removed")
	}
	assert.Zero(t, e.count(`SELECT count(*) FROM deleted_attachments WHERE storage_key = ANY($1)`, []string{del25, goneKey}), "expired rows are gone")
	assert.Equal(t, 3, e.count(`SELECT count(*) FROM deleted_attachments`), "the 23h row, the just-deleted old file and the moved row stay")
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM deleted_attachments WHERE storage_key=$1`, gBlob), "rows of a soft-deleted task moved")
	assert.Zero(t, e.count(`SELECT count(*) FROM attachments WHERE item_id=$1`, gone.ID))
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM attachments WHERE item_id=$1`, it.ID))
	_, err = os.Stat(oldTmp)
	assert.True(t, os.IsNotExist(err), "old tmp file removed")
	_, err = os.Stat(newTmp)
	assert.NoError(t, err, "fresh tmp file kept")

	// A second run (or a second instance) finds nothing more.
	res, err = attachments.Sweep(ctx, e.pool, e.store, time.Now())
	require.NoError(t, err)
	assert.Equal(t, attachments.SweepResult{}, res)

	// Later, the grace of the rest ends: they go too.
	res, err = attachments.Sweep(ctx, e.pool, e.store, time.Now().Add(48*h))
	require.NoError(t, err)
	assert.Equal(t, attachments.SweepResult{Blobs: 5, Rows: 3, Tmp: 1}, res)
	assert.True(t, e.has(refBlob) && e.has(refThumb), "referenced blobs are never removed")
}

func TestSweepConcurrentInstances(t *testing.T) {
	e := newEnv(t, nil)
	for i := range 40 {
		k := e.blob(strings.Repeat("x", i+1))
		e.exec(`INSERT INTO deleted_attachments (storage_key, deleted_at) VALUES ($1, now() - interval '30 hours')`, k)
	}
	errs := make(chan error, 2)
	for range 2 {
		go func() { _, err := attachments.Sweep(context.Background(), e.pool, e.store, time.Now()); errs <- err }()
	}
	assert.NoError(t, <-errs)
	assert.NoError(t, <-errs)
	assert.Empty(t, e.files("attachments"))
	assert.Zero(t, e.count(`SELECT count(*) FROM deleted_attachments`))
}
