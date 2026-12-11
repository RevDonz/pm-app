package attachments_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/draw"
	_ "image/jpeg"
	stdpng "image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/attachments"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/events"
	"pmapp/internal/server"
	"pmapp/internal/storage"
	"pmapp/internal/testutil"
)

const baseURL = "http://localhost:8780"

// dtoKeys is the exact key set of attachments.DTO.
var dtoKeys = []string{"content_type", "created_at", "file_name", "has_preview", "height", "id", "item_id", "size_bytes", "uploader_user_id", "width"}

type env struct {
	t     *testing.T
	pool  *pgxpool.Pool
	h     http.Handler
	dir   string // the DiskStore root ("" when uploads are disabled)
	disk  *storage.DiskStore
	c     *http.Cookie
	uid   uuid.UUID
	pid   uuid.UUID
	pkey  string
	store storage.Store
}

// newEnv starts a server whose store is wrap(DiskStore in a temp dir), or
// none when wrap returns nil; logs in an admin and creates a public project.
func newEnv(t *testing.T, wrap func(*storage.DiskStore) storage.Store) *env {
	t.Helper()
	pool := testutil.NewTestDB(t)
	e := &env{t: t, pool: pool, dir: t.TempDir()}
	disk, err := storage.NewDiskStore(e.dir)
	require.NoError(t, err)
	e.disk = disk
	e.store = disk
	if wrap != nil {
		e.store = wrap(disk)
	}
	e.h = server.New(server.Deps{
		Pool: pool, BaseURL: baseURL, Store: e.store,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.1/32")},
	})
	e.uid = e.user("a@x.test", "Admin", "admin")
	e.c = e.login("a@x.test")
	e.pid, e.pkey = e.project(e.c, "ATT", false)
	return e
}

// noStore is a wrap that disables uploads (Deps.Store nil).
func noStore(*storage.DiskStore) storage.Store { return nil }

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

func (e *env) do(method, path string, body io.Reader, c *http.Cookie, hdr ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, body)
	req.Header.Set("Origin", baseURL)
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
	rec := e.do("POST", "/api/auth/login", strings.NewReader(`{"email":"`+email+`","password":"rahasia123"}`), nil,
		"Content-Type", "application/json")
	require.Equal(e.t, 200, rec.Code, rec.Body.String())
	for _, c := range rec.Result().Cookies() {
		if c.Name == "pm_session" {
			return c
		}
	}
	e.t.Fatal("no cookie")
	return nil
}

func (e *env) project(c *http.Cookie, key string, private bool) (uuid.UUID, string) {
	e.t.Helper()
	b, _ := json.Marshal(map[string]any{"name": "Proyek " + key, "key": key, "is_private": private})
	rec := e.do("POST", "/api/projects", bytes.NewReader(b), c, "Content-Type", "application/json")
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var p struct {
		ID  uuid.UUID `json:"id"`
		Key string    `json:"key"`
	}
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &p))
	return p.ID, p.Key
}

type item struct {
	ID      uuid.UUID `json:"id"`
	Version int64     `json:"version"`
}

func (e *env) item(title string) item {
	e.t.Helper()
	return e.itemIn(e.pid, title)
}

func (e *env) itemIn(pid uuid.UUID, title string) item {
	e.t.Helper()
	b, _ := json.Marshal(map[string]string{"title": title})
	rec := e.do("POST", "/api/projects/"+pid.String()+"/items", bytes.NewReader(b), e.c, "Content-Type", "application/json")
	require.Equal(e.t, 201, rec.Code, rec.Body.String())
	var it item
	require.NoError(e.t, json.Unmarshal(rec.Body.Bytes(), &it))
	return it
}

// upload posts body as a file of the item. name is put in X-File-Name
// as is (callers percent-encode). extra are header pairs.
func (e *env) upload(itemID uuid.UUID, name string, body io.Reader, extra ...string) *httptest.ResponseRecorder {
	hdr := append([]string{"X-File-Name", name, "Content-Type", "application/octet-stream", "X-Client-Mutation-Id", "cm-up"}, extra...)
	return e.do("POST", "/api/items/"+itemID.String()+"/attachments", body, e.c, hdr...)
}

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	require.NoError(t, err)
	return b
}

type dto struct {
	ID             uuid.UUID `json:"id"`
	ItemID         uuid.UUID `json:"item_id"`
	FileName       string    `json:"file_name"`
	ContentType    string    `json:"content_type"`
	SizeBytes      int64     `json:"size_bytes"`
	Width          *int32    `json:"width"`
	Height         *int32    `json:"height"`
	HasPreview     bool      `json:"has_preview"`
	UploaderUserID uuid.UUID `json:"uploader_user_id"`
	CreatedAt      time.Time `json:"created_at"`
}

// created decodes a 201 {"attachment":DTO} and checks the DTO's key set.
func created(t *testing.T, rec *httptest.ResponseRecorder) dto {
	t.Helper()
	require.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	var raw struct {
		Attachment json.RawMessage `json:"attachment"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &raw))
	assert.Equal(t, dtoKeys, keys(t, raw.Attachment))
	var d dto
	require.NoError(t, json.Unmarshal(raw.Attachment, &d))
	return d
}

func keys(t *testing.T, b []byte) []string {
	t.Helper()
	var m map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(b, &m), string(b))
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

type apiErr struct{ Code, Message string }

func errOf(t *testing.T, rec *httptest.ResponseRecorder) apiErr {
	t.Helper()
	var b struct {
		Error apiErr `json:"error"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &b), rec.Body.String())
	return b.Error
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

// files lists the files under sub ("tmp" or "attachments") of the store.
func (e *env) files(sub string) []string {
	e.t.Helper()
	var out []string
	require.NoError(e.t, filepath.WalkDir(filepath.Join(e.dir, sub), func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			out = append(out, p)
		}
		return nil
	}))
	return out
}

func (e *env) requireNoBlobs() {
	e.t.Helper()
	assert.Empty(e.t, e.files("tmp"), "tmp/ is empty")
	assert.Empty(e.t, e.files("attachments"), "attachments/ is empty")
}

// thumbKey reads the stored thumb_key of an attachment.
func (e *env) thumbKey(id uuid.UUID) *string {
	e.t.Helper()
	var k *string
	require.NoError(e.t, e.pool.QueryRow(context.Background(), `SELECT thumb_key FROM attachments WHERE id=$1`, id).Scan(&k))
	return k
}

// thumb decodes the stored thumbnail of an attachment.
func (e *env) thumb(id uuid.UUID) image.Image {
	e.t.Helper()
	k := e.thumbKey(id)
	require.NotNil(e.t, k, "a thumb_key is stored")
	f, err := e.disk.Open(context.Background(), *k)
	require.NoError(e.t, err)
	defer f.Close()
	img, format, err := image.Decode(f)
	require.NoError(e.t, err)
	assert.Equal(e.t, "jpeg", format, "thumbnails are JPEG")
	return img
}

func (e *env) events() []events.Event {
	e.t.Helper()
	evs, err := events.LoadSince(context.Background(), e.pool, e.pid, 0, 100000)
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

// seedAttachments inserts n attachment rows (no blobs) on the item.
func (e *env) seedAttachments(itemID uuid.UUID, n int) {
	e.t.Helper()
	for range n {
		k, err := storage.NewKey()
		require.NoError(e.t, err)
		e.exec(`INSERT INTO attachments (id, project_id, item_id, uploader_user_id, file_name, content_type, size_bytes, sha256, storage_key)
			SELECT $1, project_id, id, $3, 'x.txt', 'text/plain; charset=utf-8', 1, sha256('x'), $4 FROM work_items WHERE id=$2`,
			uuid.Must(uuid.NewV7()), itemID, e.uid, k)
	}
}

// hookStore runs after once, right after the first successful Put: the
// moment between the pre-check and the transaction.
type hookStore struct {
	*storage.DiskStore
	once  sync.Once
	after func()
}

func (h *hookStore) Put(ctx context.Context, key string, r io.Reader) (int64, []byte, error) {
	n, sum, err := h.DiskStore.Put(ctx, key, r)
	if err == nil {
		h.once.Do(h.after)
	}
	return n, sum, err
}

// countingStore counts Puts: a refused upload never reaches the store.
type countingStore struct {
	*storage.DiskStore
	puts atomic.Int32
}

func (c *countingStore) Put(ctx context.Context, key string, r io.Reader) (int64, []byte, error) {
	c.puts.Add(1)
	return c.DiskStore.Put(ctx, key, r)
}

// lowSpace reports 512 MiB free.
type lowSpace struct{ *storage.DiskStore }

func (lowSpace) FreeBytes() (uint64, error) { return 512 << 20, nil }

// zeros is an endless reader of zero bytes; it hides the length from
// httptest, so the request has no Content-Length (a streamed upload).
type zeros struct{}

func (zeros) Read(p []byte) (int, error) {
	clear(p)
	return len(p), nil
}

func streamed(n int64) io.Reader { return io.LimitReader(zeros{}, n) }

func TestUploadImageCreatesThumb(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Gambar")
	png := fixture(t, "image-1200x800.png")
	d := created(t, e.upload(it.ID, "layar.png", bytes.NewReader(png)))

	assert.Equal(t, it.ID, d.ItemID)
	assert.Equal(t, "layar.png", d.FileName)
	assert.Equal(t, "image/png", d.ContentType)
	assert.EqualValues(t, len(png), d.SizeBytes)
	require.NotNil(t, d.Width)
	require.NotNil(t, d.Height)
	assert.EqualValues(t, 1200, *d.Width)
	assert.EqualValues(t, 800, *d.Height)
	assert.True(t, d.HasPreview)
	assert.Equal(t, e.uid, d.UploaderUserID)

	b := e.thumb(d.ID).Bounds()
	assert.Equal(t, 480, b.Dx())
	assert.Equal(t, 320, b.Dy())

	var size int64
	var sum []byte
	var key string
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT size_bytes, sha256, storage_key FROM attachments WHERE id=$1`, d.ID).Scan(&size, &sum, &key))
	f, err := e.disk.Open(context.Background(), key)
	require.NoError(t, err)
	stored, err := io.ReadAll(f)
	require.NoError(t, f.Close())
	require.NoError(t, err)
	assert.Equal(t, png, stored, "the original is stored byte for byte")
	assert.Len(t, sum, 32)
	assert.Empty(t, e.files("tmp"))
	assert.Len(t, e.files("attachments"), 2, "the original and its thumbnail")
}

// Review Focus 1: width/height are the displayed size and the thumbnail is
// turned the way the EXIF orientation says (6 = rotate 90° clockwise).
func TestThumbnailHonoursExifOrientation(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Foto HP")
	d := created(t, e.upload(it.ID, "foto.jpg", bytes.NewReader(fixture(t, "orient6-1200x900.jpg"))))

	assert.Equal(t, "image/jpeg", d.ContentType)
	require.NotNil(t, d.Width)
	assert.EqualValues(t, 900, *d.Width)
	assert.EqualValues(t, 1200, *d.Height)
	assert.True(t, d.HasPreview)

	img := e.thumb(d.ID)
	b := img.Bounds()
	assert.Equal(t, 360, b.Dx())
	assert.Equal(t, 480, b.Dy())
	// The stored image's top-left quadrant is red, the rest blue. Turned 90°
	// clockwise, the red quadrant is the displayed top-right.
	red := func(x, y int) bool {
		r, g, bl, _ := img.At(b.Min.X+x, b.Min.Y+y).RGBA()
		return r > 0xC000 && g < 0x4000 && bl < 0x4000
	}
	assert.True(t, red(270, 120), "top-right is red")
	assert.False(t, red(90, 120), "top-left is not red")
	assert.False(t, red(270, 360), "bottom-right is not red")
	assert.False(t, red(90, 360), "bottom-left is not red")
}

func TestJPEGOrientationParser(t *testing.T) {
	jpg := fixture(t, "orient6-1200x900.jpg")
	assert.Equal(t, 6, attachments.JPEGOrientation(bytes.NewReader(jpg)), "big-endian Exif right after SOI")

	// Little-endian Exif after a JFIF APP0 segment, orientation 8.
	exif := []byte("Exif\x00\x00II\x2a\x00\x08\x00\x00\x00" +
		"\x01\x00" + "\x12\x01\x03\x00\x01\x00\x00\x00\x08\x00\x00\x00" + "\x00\x00\x00\x00")
	app0 := []byte("\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00")
	app1 := append([]byte{0xff, 0xe1, byte((len(exif) + 2) >> 8), byte(len(exif) + 2)}, exif...)
	var le []byte
	le = append(le, 0xff, 0xd8)
	le = append(le, app0...)
	le = append(le, app1...)
	le = append(le, jpg[2:]...)
	assert.Equal(t, 8, attachments.JPEGOrientation(bytes.NewReader(le)))

	plain := append([]byte{0xff, 0xd8}, jpg[2+len(exif)+4:]...) // the fixture's Exif segment has the same length
	assert.Equal(t, 1, attachments.JPEGOrientation(bytes.NewReader(plain)), "no Exif: upright")
	assert.Equal(t, 1, attachments.JPEGOrientation(bytes.NewReader([]byte("not a jpeg"))))
	assert.Equal(t, 1, attachments.JPEGOrientation(bytes.NewReader(jpg[:20])), "truncated: upright")

	// An out-of-range value and an entry pointing past the segment are ignored.
	bad := bytes.Replace(le, []byte("\x01\x00\x00\x00\x08\x00"), []byte("\x01\x00\x00\x00\x09\x00"), 1)
	assert.Equal(t, 1, attachments.JPEGOrientation(bytes.NewReader(bad)))
	far := bytes.Replace(le, []byte("II\x2a\x00\x08\x00\x00\x00"), []byte("II\x2a\x00\xff\x00\x00\x00"), 1)
	assert.Equal(t, 1, attachments.JPEGOrientation(bytes.NewReader(far)))
}

func TestUploadSniffsNotClient(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Menyamar")
	d := created(t, e.upload(it.ID, "x.png", bytes.NewReader(fixture(t, "page.html")), "Content-Type", "image/png"))
	assert.Equal(t, "x.png", d.FileName)
	assert.Equal(t, "text/html; charset=utf-8", d.ContentType)
	assert.False(t, d.HasPreview)
	assert.Nil(t, d.Width)
	assert.Nil(t, d.Height)
	assert.Nil(t, e.thumbKey(d.ID))
}

func TestUploadSVGNeverPreviewed(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Vektor")
	d := created(t, e.upload(it.ID, "gambar.svg", bytes.NewReader(fixture(t, "drawing.svg")), "Content-Type", "image/svg+xml"))
	assert.False(t, strings.HasPrefix(d.ContentType, "image/"), d.ContentType)
	assert.False(t, d.HasPreview)
	assert.Nil(t, d.Width)
	assert.Nil(t, e.thumbKey(d.ID))
	assert.Len(t, e.files("attachments"), 1, "no thumbnail blob")
}

func TestUploadBrokenImageIsPlainAttachment(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Rusak")
	png := fixture(t, "image-1200x800.png")
	d := created(t, e.upload(it.ID, "rusak.png", bytes.NewReader(png[:len(png)/2])))
	assert.Equal(t, "image/png", d.ContentType, "the sniffed type stays")
	assert.False(t, d.HasPreview, "a failed decode leaves a plain attachment")
	assert.Nil(t, e.thumbKey(d.ID))
}

func TestUploadTooLarge(t *testing.T) {
	for name, body := range map[string]func() io.Reader{
		"streamed": func() io.Reader { return streamed(attachments.MaxFileBytes + 1) },
		"declared": func() io.Reader { return bytes.NewReader(make([]byte, attachments.MaxFileBytes+1)) },
		// Far over: http.MaxBytesReader itself fails the read (MaxBytesError),
		// which must answer 413, not 400 upload_interrupted.
		"streamed far over": func() io.Reader { return streamed(attachments.MaxFileBytes + 1<<20) },
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t, nil)
			it := e.item("Besar")
			rec := e.upload(it.ID, "besar.bin", body())
			assert.Equal(t, http.StatusRequestEntityTooLarge, rec.Code)
			assert.Equal(t, apiErr{"file_too_large", "Ukuran file maksimal 20 MB."}, errOf(t, rec))
			assert.Zero(t, e.count(`SELECT count(*) FROM attachments`))
			e.requireNoBlobs()
		})
	}
}

func TestUploadExactly20MiBAccepted(t *testing.T) {
	assert.EqualValues(t, 20<<20, attachments.MaxFileBytes)
	e := newEnv(t, nil)
	it := e.item("Pas")
	d := created(t, e.upload(it.ID, "pas.bin", streamed(attachments.MaxFileBytes)))
	assert.EqualValues(t, attachments.MaxFileBytes, d.SizeBytes)
	assert.Equal(t, "application/octet-stream", d.ContentType)
	d = created(t, e.upload(it.ID, "pas2.bin", bytes.NewReader(make([]byte, attachments.MaxFileBytes))))
	assert.EqualValues(t, attachments.MaxFileBytes, d.SizeBytes)
}

func TestUploadLimit50(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Penuh")
	e.seedAttachments(it.ID, 49)
	created(t, e.upload(it.ID, "ke-50.txt", strings.NewReader("lima puluh")))
	rec := e.upload(it.ID, "ke-51.txt", strings.NewReader("lima puluh satu"))
	assert.Equal(t, http.StatusConflict, rec.Code)
	assert.Equal(t, apiErr{"too_many_attachments", "Maksimal 50 lampiran per task."}, errOf(t, rec))
	assert.Equal(t, 50, e.count(`SELECT count(*) FROM attachments WHERE item_id=$1`, it.ID))
	assert.Len(t, e.files("attachments"), 1, "the refused file was never written")
}

// The 50th attachment lands between the pre-check and the transaction: the
// re-check under the item lock refuses, and the streamed blob is removed.
func TestUploadLimit50RecheckedInTx(t *testing.T) {
	var e *env
	var it2 item
	e = newEnv(t, func(d *storage.DiskStore) storage.Store {
		return &hookStore{DiskStore: d, after: func() { e.seedAttachments(it2.ID, 1) }}
	})
	it2 = e.item("Balapan")
	e.seedAttachments(it2.ID, 49)
	rec := e.upload(it2.ID, "kalah.txt", strings.NewReader("kalah cepat"))
	assert.Equal(t, http.StatusConflict, rec.Code)
	assert.Equal(t, "too_many_attachments", errOf(t, rec).Code)
	assert.Equal(t, 50, e.count(`SELECT count(*) FROM attachments WHERE item_id=$1`, it2.ID))
	e.requireNoBlobs()
}

func TestUploadStorageFull(t *testing.T) {
	assert.EqualValues(t, 1<<30, attachments.MinFreeBytes)
	e := newEnv(t, func(d *storage.DiskStore) storage.Store { return lowSpace{d} })
	it := e.item("Disk")
	rec := e.upload(it.ID, "a.txt", strings.NewReader("isi"))
	assert.Equal(t, http.StatusInsufficientStorage, rec.Code)
	assert.Equal(t, apiErr{"storage_full", "Penyimpanan server hampir penuh. Hubungi admin."}, errOf(t, rec))
	e.requireNoBlobs()
}

func TestUploadArchivedItem409(t *testing.T) {
	var cs *countingStore
	e := newEnv(t, func(d *storage.DiskStore) storage.Store { cs = &countingStore{DiskStore: d}; return cs })
	it := e.item("Arsip")
	e.exec(`UPDATE work_items SET archived_at = now() WHERE id=$1`, it.ID)
	rec := e.upload(it.ID, "a.txt", strings.NewReader("isi"))
	assert.Equal(t, http.StatusConflict, rec.Code)
	assert.Equal(t, "item_archived", errOf(t, rec).Code)
	assert.Zero(t, e.count(`SELECT count(*) FROM attachments`))
	assert.Zero(t, cs.puts.Load(), "no blob written")
	e.requireNoBlobs()
}

func TestUploadArchivedProject409(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Proyek arsip")
	e.exec(`UPDATE projects SET archived_at = now() WHERE id=$1`, e.pid)
	rec := e.upload(it.ID, "a.txt", strings.NewReader("isi"))
	assert.Equal(t, http.StatusConflict, rec.Code)
	assert.Equal(t, apiErr{"project_archived", "Proyek ini diarsipkan. Admin bisa memulihkannya."}, errOf(t, rec))
	e.requireNoBlobs()
}

func TestUploadDisabled503(t *testing.T) {
	e := newEnv(t, noStore)
	it := e.item("Mati")
	rec := e.upload(it.ID, "a.txt", strings.NewReader("isi"))
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.Equal(t, apiErr{"uploads_disabled", "Lampiran tidak tersedia di server ini."}, errOf(t, rec))
	e.requireNoBlobs()
}

// With uploads off the list answers 503 uploads_disabled too (the web hides
// the section on that code), but only after the visibility check: a hidden or
// missing item stays 404 item_not_found.
func TestListDisabled503AfterVisibility(t *testing.T) {
	e := newEnv(t, noStore)
	it := e.item("Mati")
	rec := e.do("GET", "/api/items/"+it.ID.String()+"/attachments", nil, e.c)
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.Equal(t, apiErr{"uploads_disabled", "Lampiran tidak tersedia di server ini."}, errOf(t, rec))

	priv, _ := e.project(e.c, "RHS", true)
	hidden := e.itemIn(priv, "Rahasia")
	e.user("m@x.test", "Member", "member")
	member := e.login("m@x.test")
	for _, id := range []string{hidden.ID.String(), uuid.Must(uuid.NewV7()).String(), "bukan-uuid"} {
		rec = e.do("GET", "/api/items/"+id+"/attachments", nil, member)
		assert.Equal(t, http.StatusNotFound, rec.Code, id)
		assert.Equal(t, "item_not_found", errOf(t, rec).Code, id)
	}
}

func TestUploadHiddenOrMissingItem404(t *testing.T) {
	var cs *countingStore
	e := newEnv(t, func(d *storage.DiskStore) storage.Store { cs = &countingStore{DiskStore: d}; return cs })
	priv, _ := e.project(e.c, "RHS", true)
	hidden := e.itemIn(priv, "Rahasia")
	e.user("m@x.test", "Member", "member")
	member := e.login("m@x.test")

	rec := e.do("POST", "/api/items/"+hidden.ID.String()+"/attachments", strings.NewReader("isi"), member, "X-File-Name", "a.txt")
	assert.Equal(t, http.StatusNotFound, rec.Code)
	assert.Equal(t, "item_not_found", errOf(t, rec).Code, "a private project's item does not leak")

	gone := e.item("Terhapus")
	e.exec(`UPDATE work_items SET deleted_at = now() WHERE id=$1`, gone.ID)
	for _, id := range []string{gone.ID.String(), uuid.Must(uuid.NewV7()).String(), "bukan-uuid"} {
		rec = e.do("POST", "/api/items/"+id+"/attachments", strings.NewReader("isi"), e.c, "X-File-Name", "a.txt")
		assert.Equal(t, http.StatusNotFound, rec.Code, id)
		assert.Equal(t, "item_not_found", errOf(t, rec).Code, id)
	}
	assert.Zero(t, cs.puts.Load(), "the pre-check refuses before the body is read")
	e.requireNoBlobs()
}

func TestUploadNeedsSessionAndOrigin(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Sesi")
	rec := e.do("POST", "/api/items/"+it.ID.String()+"/attachments", strings.NewReader("isi"), nil, "X-File-Name", "a.txt")
	assert.Equal(t, http.StatusUnauthorized, rec.Code)

	req := httptest.NewRequest("POST", "/api/items/"+it.ID.String()+"/attachments", strings.NewReader("isi"))
	req.Header.Set("Origin", "http://evil.test")
	req.AddCookie(e.c)
	rec = httptest.NewRecorder()
	e.h.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusForbidden, rec.Code)
	assert.Equal(t, "bad_origin", errOf(t, rec).Code)
	e.requireNoBlobs()
}

func TestUploadFileNameSanitized(t *testing.T) {
	long := strings.Repeat("é", 150) + ".txt" // 304 bytes
	for in, want := range map[string]string{
		"../../etc/passwd":           "passwd",
		`C:\Users\sari\laporan.pdf`:  "laporan.pdf",
		"a\x07b.txt":                 "ab.txt",
		"tab\there\x7f.txt":          "tabhere.txt",
		"":                           "lampiran",
		"   ":                        "lampiran",
		"..":                         "lampiran",
		"dir/":                       "lampiran",
		"bad\xffutf8.txt":            "badutf8.txt",
		"invoice\u202Etxt.exe":       "invoicetxt.exe",
		"  Laporan Q1 – final.pdf  ": "Laporan Q1 – final.pdf",
		// Format (Cf) and separator (Zl, Zp) characters: zero-width space,
		// BOM, soft hyphen, word joiner, LRM, isolates, a tag character,
		// line and paragraph separators.
		"a\u200Bb\uFEFFc\u00ADd\u2060e\u200Ef\u2066g\u2069h\U000E0041i\u2028j\u2029k.txt": "abcdefghijk.txt",
		// ZWJ is kept: emoji sequences need it.
		"keluarga \U0001F468\u200D\U0001F469\u200D\U0001F467.png": "keluarga \U0001F468\u200D\U0001F469\u200D\U0001F467.png",
	} {
		assert.Equal(t, want, attachments.SanitizeFileName(in), "%q", in)
	}
	got := attachments.SanitizeFileName(long)
	assert.LessOrEqual(t, len(got), 255)
	assert.True(t, utf8.ValidString(got))
	assert.True(t, strings.HasSuffix(got, ".txt"), "the extension survives truncation: %q", got)

	e := newEnv(t, nil)
	it := e.item("Nama")
	for header, want := range map[string]string{
		"..%2F..%2Fetc%2Fpasswd":               "passwd",
		"a%07b.txt":                            "ab.txt",
		url.PathEscape(long):                   got,
		"":                                     "lampiran",
		"Laporan%20Q1%20%E2%80%93%20final.pdf": "Laporan Q1 – final.pdf",
		"100%25 selesai.txt":                   "100% selesai.txt",
		"%zz.txt":                              "%zz.txt", // not percent-encoded: taken as is
	} {
		d := created(t, e.upload(it.ID, header, strings.NewReader("isi")))
		assert.Equal(t, want, d.FileName, "X-File-Name %q", header)
		assert.LessOrEqual(t, len(d.FileName), 255)
		assert.True(t, utf8.ValidString(d.FileName))
	}
}

func TestUploadEmitsCreatedWithCount(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Event")
	snapCount := func() (int, bool) {
		rec := e.do("GET", "/api/projects/"+e.pid.String()+"/snapshot", nil, e.c)
		require.Equal(t, 200, rec.Code, rec.Body.String())
		var sn struct {
			Items []map[string]json.RawMessage `json:"items"`
		}
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &sn))
		require.Len(t, sn.Items, 1)
		raw, ok := sn.Items[0]["attachment_count"]
		if !ok {
			return 0, false
		}
		var n int
		require.NoError(t, json.Unmarshal(raw, &n))
		return n, true
	}
	_, has := snapCount()
	assert.False(t, has, "attachment_count 0 is omitted (ruling F3)")

	d := created(t, e.upload(it.ID, "catatan.txt", strings.NewReader("isi catatan")))

	evs := ofType(e.events(), events.AttachmentCreated)
	require.Len(t, evs, 1)
	ev := evs[0]
	assert.Equal(t, d.ID, ev.EntityID)
	assert.Equal(t, "cm-up", ev.ClientMutationID)
	require.NotNil(t, ev.ActorUserID)
	assert.Equal(t, e.uid, *ev.ActorUserID)
	assert.Equal(t, []string{"attachment", "attachment_count"}, keys(t, ev.Payload))
	var p struct {
		Attachment      json.RawMessage `json:"attachment"`
		AttachmentCount int             `json:"attachment_count"`
	}
	require.NoError(t, json.Unmarshal(ev.Payload, &p))
	assert.Equal(t, 1, p.AttachmentCount)
	assert.Equal(t, dtoKeys, keys(t, p.Attachment))
	var pd dto
	require.NoError(t, json.Unmarshal(p.Attachment, &pd))
	assert.Equal(t, d.ID, pd.ID)
	assert.Equal(t, "catatan.txt", pd.FileName)

	var kind string
	var data []byte
	require.NoError(t, e.pool.QueryRow(context.Background(),
		`SELECT kind, data FROM activities WHERE item_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1`, it.ID).Scan(&kind, &data))
	assert.Equal(t, "attachment_added", kind)
	assert.JSONEq(t, `{"id":"`+d.ID.String()+`","file_name":"catatan.txt"}`, string(data))
	assert.Len(t, ofType(e.events(), events.ActivityCreated), 2, "item created + attachment added")

	assert.Empty(t, ofType(e.events(), events.ItemUpdated), "the item is not touched")
	var ver int64
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT version FROM work_items WHERE id=$1`, it.ID).Scan(&ver))
	assert.Equal(t, it.Version, ver, "item version unchanged")

	n, has := snapCount()
	assert.True(t, has)
	assert.Equal(t, 1, n)
}

func TestUploadTxFailureRemovesBlobs(t *testing.T) {
	var e *env
	var target item
	e = newEnv(t, func(d *storage.DiskStore) storage.Store {
		return &hookStore{DiskStore: d, after: func() {
			e.exec(`UPDATE work_items SET deleted_at = now() WHERE id=$1`, target.ID)
		}}
	})
	target = e.item("Dihapus saat unggah")
	// A PNG: the original and its thumbnail are both written before the tx.
	rec := e.upload(target.ID, "layar.png", bytes.NewReader(fixture(t, "image-1200x800.png")))
	assert.Equal(t, http.StatusNotFound, rec.Code, rec.Body.String())
	assert.Equal(t, "item_not_found", errOf(t, rec).Code)
	assert.Zero(t, e.count(`SELECT count(*) FROM attachments`))
	assert.Empty(t, ofType(e.events(), events.AttachmentCreated))
	e.requireNoBlobs()
}

// errAfter yields n bytes, then fails like a dropped connection.
type errAfter struct{ n int }

func (r *errAfter) Read(p []byte) (int, error) {
	if r.n <= 0 {
		return 0, errors.New("connection reset by peer")
	}
	k := min(len(p), r.n)
	clear(p[:k])
	r.n -= k
	return k, nil
}

func TestUploadInterruptedLeavesNothing(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Putus")
	rec := e.upload(it.ID, "putus.bin", &errAfter{n: 100 << 10})
	assert.Equal(t, http.StatusBadRequest, rec.Code)
	assert.Equal(t, "upload_interrupted", errOf(t, rec).Code)
	assert.Zero(t, e.count(`SELECT count(*) FROM attachments`))
	e.requireNoBlobs()
}

// The decode budget: with all of it taken, an image waits at most
// DecodeWait and then becomes a plain attachment (still sized).
func TestUploadDecodeBusyIsPlainAttachment(t *testing.T) {
	assert.EqualValues(t, 512<<20, attachments.DecodeBudget)
	restore := attachments.HoldDecodeBudget(t, 10*time.Millisecond)
	defer restore()
	e := newEnv(t, nil)
	it := e.item("Sibuk")
	d := created(t, e.upload(it.ID, "layar.png", bytes.NewReader(fixture(t, "image-1200x800.png"))))
	assert.Equal(t, "image/png", d.ContentType)
	assert.False(t, d.HasPreview)
	require.NotNil(t, d.Width)
	assert.EqualValues(t, 1200, *d.Width)
	assert.EqualValues(t, 800, *d.Height)
}

func TestUploadTooManyPixelsNotDecoded(t *testing.T) {
	assert.Equal(t, 40_000_000, attachments.MaxPixels)
	// A 10000×5000 PNG header (50 MP) with no image data: DecodeConfig
	// reads only the header, so it must be refused before a full decode.
	png := fixture(t, "image-1200x800.png")
	hdr := append([]byte{}, png[:33]...)                  // signature + IHDR chunk
	hdr[16], hdr[17], hdr[18], hdr[19] = 0, 0, 0x27, 0x10 // width 10000
	hdr[20], hdr[21], hdr[22], hdr[23] = 0, 0, 0x13, 0x88 // height 5000
	binary.BigEndian.PutUint32(hdr[29:33], crc32.ChecksumIEEE(hdr[12:29]))
	cfg, err := stdpng.DecodeConfig(bytes.NewReader(hdr))
	require.NoError(t, err, "the forged header is a valid PNG header")
	require.Equal(t, 10000, cfg.Width)
	e := newEnv(t, nil)
	it := e.item("Raksasa")
	d := created(t, e.upload(it.ID, "besar.png", bytes.NewReader(hdr)))
	assert.Equal(t, "image/png", d.ContentType)
	assert.False(t, d.HasPreview)
	assert.Nil(t, d.Width, "over the pixel cap: no size either")
	assert.Nil(t, e.thumbKey(d.ID))
}

// A large image goes through the approximate first pass (more than four
// times the thumbnail) and still yields an exact-size thumbnail.
func TestThumbnailOfLargeImage(t *testing.T) {
	src := image.NewRGBA(image.Rect(0, 0, 4000, 2000))
	draw.Draw(src, src.Bounds(), image.NewUniform(color.RGBA{0, 128, 0, 255}), image.Point{}, draw.Src)
	var buf bytes.Buffer
	require.NoError(t, stdpng.Encode(&buf, src))
	e := newEnv(t, nil)
	it := e.item("Panorama")
	d := created(t, e.upload(it.ID, "panorama.png", &buf))
	assert.EqualValues(t, 4000, *d.Width)
	assert.True(t, d.HasPreview)
	b := e.thumb(d.ID).Bounds()
	assert.Equal(t, 480, b.Dx())
	assert.Equal(t, 240, b.Dy())
}

// patchSOF returns the JPEG fixture with its frame marker set to marker
// (0xC0 baseline, 0xC2 progressive) and its size set to w×h. Only the
// header is valid for the new size: a full decode fails.
func patchSOF(t *testing.T, marker byte, w, h int) []byte {
	t.Helper()
	jpg := append([]byte{}, fixture(t, "orient6-1200x900.jpg")...)
	i := bytes.Index(jpg, []byte{0xFF, 0xC0})
	require.Positive(t, i, "the fixture is baseline")
	jpg[i+1] = marker
	binary.BigEndian.PutUint16(jpg[i+5:], uint16(h))
	binary.BigEndian.PutUint16(jpg[i+7:], uint16(w))
	return jpg
}

func TestJPEGProgressiveDetection(t *testing.T) {
	assert.False(t, attachments.JPEGProgressive(bytes.NewReader(fixture(t, "orient6-1200x900.jpg"))), "baseline")
	assert.True(t, attachments.JPEGProgressive(bytes.NewReader(patchSOF(t, 0xC2, 1200, 900))), "SOF2")
	jpg := fixture(t, "orient6-1200x900.jpg")
	assert.True(t, attachments.JPEGProgressive(bytes.NewReader(jpg[:40])), "no frame header found: assume progressive")
	assert.Equal(t, 6, attachments.JPEGOrientation(bytes.NewReader(patchSOF(t, 0xC2, 1200, 900))), "Exif still read")
}

func TestDecodeCostEstimate(t *testing.T) {
	const px = 40_000_000
	cfg := func(m color.Model) image.Config { return image.Config{ColorModel: m, Width: 8000, Height: 5000} }
	for name, c := range map[string]struct {
		cfg                     image.Config
		format                  string
		progressive, interlaced bool
		webp                    int
		want                    int64
	}{
		"baseline YCbCr JPEG":         {cfg(color.YCbCrModel), "jpeg", false, false, attachments.WebPLossy, px * 3},
		"progressive YCbCr JPEG":      {cfg(color.YCbCrModel), "jpeg", true, false, attachments.WebPLossy, px*3 + px*4*3},
		"baseline CMYK JPEG":          {cfg(color.CMYKModel), "jpeg", false, false, attachments.WebPLossy, px * 8}, // applyBlack holds the planes and the CMYK image
		"progressive CMYK JPEG":       {cfg(color.CMYKModel), "jpeg", true, false, attachments.WebPLossy, px*8 + px*4*4},
		"lossless WebP, no transform": {cfg(color.NRGBAModel), "webp", false, false, attachments.WebPLossless, px * 4},
		"VP8X lossless (YCbCr cfg)":   {cfg(color.YCbCrModel), "webp", false, false, attachments.WebPLossless, px * 4},
		"VP8X lossless + transforms":  {cfg(color.NYCbCrAModel), "webp", false, false, attachments.WebPTransformed, px * 8},
		"lossless WebP, transforms":   {cfg(color.NRGBAModel), "webp", false, false, attachments.WebPTransformed, px * 8},
		"lossy WebP":                  {cfg(color.YCbCrModel), "webp", false, false, attachments.WebPLossy, px * 3},
		"progressive gray JPEG":       {cfg(color.GrayModel), "jpeg", true, false, attachments.WebPLossy, px*1 + px*4*1},
		"RGBA PNG":                    {cfg(color.RGBAModel), "png", false, false, attachments.WebPLossy, px * 4},
		"16-bit PNG":                  {cfg(color.NRGBA64Model), "png", false, false, attachments.WebPLossy, px * 8},
		"interlaced 16-bit PNG":       {cfg(color.RGBA64Model), "png", false, true, attachments.WebPLossy, px * 8 * 2},
		"paletted GIF":                {cfg(color.Palette{color.Black, color.White}), "gif", false, false, attachments.WebPLossy, px},
		"unknown model":               {cfg(color.ModelFunc(func(c color.Color) color.Color { return c })), "webp", false, false, attachments.WebPLossy, px * 4},
	} {
		assert.Equal(t, c.want, attachments.DecodeCost(c.cfg, c.format, c.progressive, c.interlaced, c.webp), name)
	}
	assert.Less(t, attachments.DecodeCost(cfg(color.NRGBA64Model), "png", false, false, attachments.WebPLossy), int64(attachments.DecodeBudget))
	assert.Greater(t, attachments.DecodeCost(cfg(color.YCbCrModel), "jpeg", true, false, attachments.WebPLossy), int64(attachments.DecodeBudget))
	assert.Greater(t, attachments.DecodeCost(cfg(color.CMYKModel), "jpeg", true, false, attachments.WebPLossy), int64(attachments.DecodeBudget))
}

// A 38.5 MP progressive JPEG (~580 MB to decode) is over the budget: it is
// stored and sized without ever being decoded. The same size as baseline
// (~115 MB) is decoded (and fails here, as only its header is real).
func TestUploadOverDecodeBudgetSkipsDecode(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Progresif")
	before := attachments.DecodesStarted()
	start := time.Now()
	d := created(t, e.upload(it.ID, "progresif.jpg", bytes.NewReader(patchSOF(t, 0xC2, 7000, 5500))))
	assert.Less(t, time.Since(start), attachments.DecodeWait/3, "skipped at once, not after waiting for a budget it can never get")
	assert.Equal(t, "image/jpeg", d.ContentType)
	assert.False(t, d.HasPreview)
	require.NotNil(t, d.Width)
	assert.EqualValues(t, 5500, *d.Width, "orientation 6 applied to the size")
	assert.EqualValues(t, 7000, *d.Height)
	assert.Equal(t, before, attachments.DecodesStarted(), "never decoded")
	assert.Len(t, e.files("attachments"), 1)

	d = created(t, e.upload(it.ID, "baseline.jpg", bytes.NewReader(patchSOF(t, 0xC0, 7000, 5500))))
	assert.False(t, d.HasPreview)
	assert.Equal(t, before+1, attachments.DecodesStarted(), "a baseline of the same size fits the budget")
}

// panicStore's blobs panic when read, as a decoder bug on hostile input
// would.
type panicStore struct{ *storage.DiskStore }

type panicReader struct{ io.ReadSeekCloser }

func (panicReader) Read([]byte) (int, error) { panic("decoder bug") }

func (p panicStore) Open(ctx context.Context, key string) (io.ReadSeekCloser, error) {
	f, err := p.DiskStore.Open(ctx, key)
	if err != nil {
		return nil, err
	}
	return panicReader{f}, nil
}

func TestUploadInspectPanicRemovesBlob(t *testing.T) {
	e := newEnv(t, func(d *storage.DiskStore) storage.Store { return panicStore{d} })
	it := e.item("Panik")
	rec := e.upload(it.ID, "layar.png", bytes.NewReader(fixture(t, "image-1200x800.png")))
	assert.Equal(t, http.StatusInternalServerError, rec.Code)
	assert.Equal(t, "internal", errOf(t, rec).Code)
	assert.Zero(t, e.count(`SELECT count(*) FROM attachments`))
	e.requireNoBlobs()
}

// A user deactivated while the body streams writes nothing.
func TestUploadDeactivatedMidUpload(t *testing.T) {
	var e *env
	e = newEnv(t, func(d *storage.DiskStore) storage.Store {
		return &hookStore{DiskStore: d, after: func() {
			e.exec(`UPDATE users SET deactivated_at = now() WHERE id=$1`, e.uid)
		}}
	})
	it := e.item("Nonaktif")
	rec := e.upload(it.ID, "a.txt", strings.NewReader("isi"))
	assert.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())
	assert.Equal(t, "forbidden", errOf(t, rec).Code)
	assert.Zero(t, e.count(`SELECT count(*) FROM attachments`))
	assert.Empty(t, ofType(e.events(), events.AttachmentCreated))
	e.requireNoBlobs()
}

// The package's sources hold no raw invisible format characters (they are
// written as escapes, so a reader sees them).
func TestSourceHasNoRawFormatCharacters(t *testing.T) {
	files, err := filepath.Glob("*.go")
	require.NoError(t, err)
	require.NotEmpty(t, files)
	for _, f := range files {
		b, err := os.ReadFile(f)
		require.NoError(t, err)
		for i, r := range string(b) {
			if unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp) {
				t.Errorf("%s: raw %U at byte %d", f, r, i)
			}
		}
	}
}

// vp8l builds the start of a lossless WebP: RIFF, a VP8L chunk with the
// 5-byte header and then bits. transform sets the first bit after the header
// ("a transform follows", whose type is the next two bits).
func vp8l(w, h int, transform bool, transformType byte) []byte {
	hdr := uint32(w-1) | uint32(h-1)<<14
	chunk := []byte{0x2f, byte(hdr), byte(hdr >> 8), byte(hdr >> 16), byte(hdr >> 24)}
	var b byte
	if transform {
		b = 1 | transformType<<1
	}
	chunk = append(chunk, b, 0, 0, 0)
	out := []byte("RIFF\x00\x00\x00\x00WEBPVP8L")
	out = binary.LittleEndian.AppendUint32(out, uint32(len(chunk)))
	out = append(out, chunk...)
	binary.LittleEndian.PutUint32(out[4:], uint32(len(out)-8))
	return out
}

func TestWebPKindDetection(t *testing.T) {
	kind := func(b []byte) int { return attachments.WebPKind(bytes.NewReader(b)) }
	assert.Equal(t, attachments.WebPLossless, kind(vp8l(100, 100, false, 0)), "no transform")
	for ty := byte(0); ty < 4; ty++ {
		assert.Equal(t, attachments.WebPTransformed, kind(vp8l(100, 100, true, ty)), "transform type %d", ty)
	}
	// VP8X wrapper (DecodeConfig answers YCbCr there) with the VP8L chunk inside; ICCP padded.
	vp8x := append([]byte("RIFF\x00\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00"), make([]byte, 10)...)
	vp8x = append(vp8x, []byte("ICCP\x03\x00\x00\x00abc\x00")...)
	assert.Equal(t, attachments.WebPLossless, kind(append(append([]byte{}, vp8x...), vp8l(10, 10, false, 0)[12:]...)))
	assert.Equal(t, attachments.WebPTransformed, kind(append(append([]byte{}, vp8x...), vp8l(10, 10, true, 3)[12:]...)))
	// Lossy.
	lossy := []byte("RIFF\x00\x00\x00\x00WEBPVP8 \x04\x00\x00\x00abcd")
	assert.Equal(t, attachments.WebPLossy, kind(lossy))
	// Anything unparsable is the conservative answer.
	assert.Equal(t, attachments.WebPTransformed, kind([]byte("RIFF")))
	assert.Equal(t, attachments.WebPTransformed, kind(nil))
	assert.Equal(t, attachments.WebPTransformed, kind(vp8l(10, 10, true, 3)[:20]))
}
