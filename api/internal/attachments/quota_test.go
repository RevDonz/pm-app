package attachments_test

import (
	"context"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/attachments"
	"pmapp/internal/storage"
)

// seedBytes inserts one attachment row (no blob) of size bytes on the item,
// uploaded by user at created.
func (e *env) seedBytes(itemID, user uuid.UUID, size int64, created time.Time) {
	e.t.Helper()
	k, err := storage.NewKey()
	require.NoError(e.t, err)
	e.exec(`INSERT INTO attachments (id, project_id, item_id, uploader_user_id, file_name, content_type, size_bytes, sha256, storage_key, created_at)
		SELECT $1, project_id, id, $3, 'besar.bin', 'application/octet-stream', $5, sha256('x'), $4, $6 FROM work_items WHERE id=$2`,
		uuid.Must(uuid.NewV7()), itemID, user, k, size, created)
}

// blockStore holds every Put until release is closed, after telling entered.
type blockStore struct {
	*storage.DiskStore
	entered chan struct{}
	release chan struct{}
}

func (b *blockStore) Put(ctx context.Context, key string, r io.Reader) (int64, []byte, error) {
	b.entered <- struct{}{}
	<-b.release
	return b.DiskStore.Put(ctx, key, r)
}

func TestUploadQuotaConstants(t *testing.T) {
	assert.Equal(t, 3, attachments.MaxConcurrentUploads)
	assert.Equal(t, 30, attachments.MaxUploadsPerWindow)
	assert.Equal(t, 10*time.Minute, attachments.UploadWindow)
	assert.EqualValues(t, 2<<30, attachments.UserQuotaBytes)
	assert.Equal(t, 24*time.Hour, attachments.UserQuotaWindow)
	assert.EqualValues(t, 20<<30, attachments.ProjectQuotaBytes)
}

// I2: a fourth upload of the same user while three are in flight is 429
// too_many_uploads, refused before the store; a slot comes back when an
// upload ends.
func TestUploadConcurrencyCap(t *testing.T) {
	bs := &blockStore{entered: make(chan struct{}, 8), release: make(chan struct{})}
	e := newEnv(t, func(d *storage.DiskStore) storage.Store { bs.DiskStore = d; return bs })
	it := e.item("Serentak")
	var wg sync.WaitGroup
	codes := make([]int, attachments.MaxConcurrentUploads)
	for i := range attachments.MaxConcurrentUploads {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = e.upload(it.ID, "f"+strconv.Itoa(i)+".txt", strings.NewReader("isi")).Code
		}()
	}
	for range attachments.MaxConcurrentUploads {
		<-bs.entered
	}
	rec := e.upload(it.ID, "keempat.txt", strings.NewReader("isi"))
	assert.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Equal(t, apiErr{"too_many_uploads", "Maksimal 3 unggahan berjalan bersamaan. Tunggu unggahan lain selesai."}, errOf(t, rec))
	close(bs.release)
	wg.Wait()
	for i, c := range codes {
		assert.Equal(t, http.StatusCreated, c, "upload %d", i)
	}
	assert.Equal(t, http.StatusCreated, e.upload(it.ID, "lagi.txt", strings.NewReader("isi")).Code, "the slots came back")
}

// I2: the 31st upload of a user within 10 minutes is 429 rate_limited with a
// Retry-After; another user is not affected.
func TestUploadRateLimit(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Banyak")
	for i := range attachments.MaxUploadsPerWindow {
		require.Equal(t, http.StatusCreated, e.upload(it.ID, "f.txt", strings.NewReader("isi")).Code, "upload %d", i)
	}
	rec := e.upload(it.ID, "f.txt", strings.NewReader("isi"))
	assert.Equal(t, http.StatusTooManyRequests, rec.Code)
	assert.Equal(t, apiErr{"rate_limited", "Terlalu banyak unggahan. Coba lagi sebentar lagi."}, errOf(t, rec))
	secs, err := strconv.Atoi(rec.Header().Get("Retry-After"))
	require.NoError(t, err, rec.Header().Get("Retry-After"))
	assert.True(t, secs > 0 && secs <= 600, "Retry-After %d", secs)

	e.user("m@x.test", "Mira", "member")
	mc := e.login("m@x.test")
	rec = e.do("POST", "/api/items/"+it.ID.String()+"/attachments", strings.NewReader("isi"), mc,
		"X-File-Name", "m.txt", "X-Client-Mutation-Id", "cm-m")
	assert.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
}

// I2: a user's uploads of the last 24 h, deleted ones included, may not
// pass 2 GiB (413 quota_exceeded); older uploads do not count. The declared
// size is refused before the body reaches the store.
func TestUploadUserQuota(t *testing.T) {
	var cs *countingStore
	e := newEnv(t, func(d *storage.DiskStore) storage.Store { cs = &countingStore{DiskStore: d}; return cs })
	it := e.item("Kuota")
	e.seedBytes(it.ID, e.uid, attachments.UserQuotaBytes-10, time.Now().Add(-time.Hour))
	e.seedBytes(it.ID, e.uid, attachments.UserQuotaBytes, time.Now().Add(-25*time.Hour)) // outside the window

	rec := e.upload(it.ID, "sebelas.txt", strings.NewReader("12345678901"))
	assert.Equal(t, http.StatusRequestEntityTooLarge, rec.Code)
	assert.Equal(t, apiErr{"quota_exceeded", "Batas unggahan Anda (2 GB per 24 jam) sudah tercapai. Coba lagi nanti."}, errOf(t, rec))
	assert.Zero(t, cs.puts.Load(), "refused on the declared size, before the store")
	assert.Equal(t, http.StatusCreated, e.upload(it.ID, "sepuluh.txt", strings.NewReader("1234567890")).Code, "exactly at the quota")
	assert.Equal(t, http.StatusRequestEntityTooLarge, e.upload(it.ID, "satu.txt", strings.NewReader("1")).Code)

	// Deleting an attachment does not give its bytes back within the window:
	// its blob stays on disk for the sweep's grace.
	e.exec(`DELETE FROM attachments WHERE uploader_user_id=$1 AND size_bytes > 1000`, e.uid)
	assert.Equal(t, http.StatusCreated, e.upload(it.ID, "satu.txt", strings.NewReader("1")).Code, "the deleted rows went without a record")
	var big uuid.UUID
	e.seedBytes(it.ID, e.uid, attachments.UserQuotaBytes-20, time.Now().Add(-time.Hour))
	require.NoError(t, e.pool.QueryRow(context.Background(), `SELECT id FROM attachments WHERE size_bytes > 1000`).Scan(&big))
	rec = e.do("DELETE", "/api/attachments/"+big.String(), nil, e.c, "X-Client-Mutation-Id", "cm-del")
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM deleted_attachments WHERE uploader_user_id=$1 AND size_bytes=$2 AND uploaded_at IS NOT NULL`,
		e.uid, int64(attachments.UserQuotaBytes-20)))
	assert.Equal(t, http.StatusRequestEntityTooLarge, e.upload(it.ID, "lagi.txt", strings.NewReader("1234567890")).Code)

	// Another user has a quota of their own.
	e.user("m@x.test", "Mira", "member")
	mc := e.login("m@x.test")
	rec = e.do("POST", "/api/items/"+it.ID.String()+"/attachments", strings.NewReader("isi"), mc,
		"X-File-Name", "m.txt", "X-Client-Mutation-Id", "cm-m")
	assert.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
}

// I2: a project's attachments may not pass 20 GiB, whoever uploaded them
// (413 project_quota_exceeded); other projects are not affected.
func TestUploadProjectQuota(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Penuh")
	other := e.user("lain@x.test", "Lain", "member")
	e.seedBytes(it.ID, other, attachments.ProjectQuotaBytes-5, time.Now().Add(-48*time.Hour))
	rec := e.upload(it.ID, "enam.txt", strings.NewReader("123456"))
	assert.Equal(t, http.StatusRequestEntityTooLarge, rec.Code)
	assert.Equal(t, apiErr{"project_quota_exceeded",
		"Penyimpanan lampiran proyek ini sudah penuh (maksimal 20 GB). Hapus lampiran yang tidak dipakai atau hubungi admin."}, errOf(t, rec))
	assert.Equal(t, http.StatusCreated, e.upload(it.ID, "lima.txt", strings.NewReader("12345")).Code)
	pid2, _ := e.project(e.c, "LAIN", false)
	assert.Equal(t, http.StatusCreated, e.upload(e.itemIn(pid2, "Lain").ID, "enam.txt", strings.NewReader("123456")).Code)
}

// I2: the quota is checked again in the recording transaction, under the
// locks: bytes recorded between the pre-check and the transaction make the
// upload fail and its blobs go.
func TestUploadQuotaRecheckedUnderLock(t *testing.T) {
	var e *env
	var it item
	e = newEnv(t, func(d *storage.DiskStore) storage.Store {
		return &hookStore{DiskStore: d, after: func() { e.seedBytes(it.ID, e.uid, attachments.UserQuotaBytes, time.Now()) }}
	})
	it = e.item("Balapan kuota")
	rec := e.upload(it.ID, "kalah.txt", strings.NewReader("kalah cepat"))
	assert.Equal(t, http.StatusRequestEntityTooLarge, rec.Code, rec.Body.String())
	assert.Equal(t, "quota_exceeded", errOf(t, rec).Code)
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM attachments WHERE item_id=$1`, it.ID), "only the seeded row")
	e.requireNoBlobs()
}

// Deleting a task keeps who uploaded its attachments, how much and when, for
// the quota.
func TestDeletedTaskAttachmentsKeepUploader(t *testing.T) {
	e := newEnv(t, nil)
	it := e.item("Hapus")
	created(t, e.upload(it.ID, "a.txt", strings.NewReader("isi")))
	rec := e.do("DELETE", "/api/items/"+it.ID.String(), nil, e.c, "X-Client-Mutation-Id", "cm-del")
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	assert.Equal(t, 1, e.count(`SELECT count(*) FROM deleted_attachments WHERE uploader_user_id=$1 AND size_bytes=3 AND uploaded_at IS NOT NULL`, e.uid))
}

// Final review round 2: only uploads that pass the pre-check use the
// 30-per-10-minutes budget; refusals (404 item_not_found, 409
// too_many_attachments) do not.
func TestUploadRateLimitCountsOnlyAcceptedPrechecks(t *testing.T) {
	e := newEnv(t, nil)
	full := e.item("Penuh")
	e.seedAttachments(full.ID, attachments.MaxPerItem)
	missing := uuid.Must(uuid.NewV7())
	for i := range attachments.MaxUploadsPerWindow {
		require.Equal(t, http.StatusNotFound, e.upload(missing, "x.txt", strings.NewReader("isi")).Code, "404 %d", i)
		require.Equal(t, http.StatusConflict, e.upload(full.ID, "x.txt", strings.NewReader("isi")).Code, "409 %d", i)
	}
	it := e.item("Bebas")
	assert.Equal(t, http.StatusCreated, e.upload(it.ID, "ok.txt", strings.NewReader("isi")).Code)
}
