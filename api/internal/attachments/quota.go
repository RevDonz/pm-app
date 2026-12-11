package attachments

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

// Upload quotas (final review I2, AppSec M1). The per-file (MaxFileBytes)
// and per-task (MaxPerItem) caps bound one task, not a user or a project;
// without these, one member (or a script on a stolen session) could fill the
// disk the uploads share with Postgres and the backups. The values live here
// and nowhere else.
const (
	// MaxConcurrentUploads is how many uploads one user may have in flight
	// in this process at once (429 too_many_uploads beyond it). An upload
	// may hold a connection and a tmp file for up to ReadDeadline.
	MaxConcurrentUploads = 3
	// MaxUploadsPerWindow uploads per user in any rolling UploadWindow
	// (429 rate_limited with Retry-After beyond it), per process.
	MaxUploadsPerWindow = 30
	UploadWindow        = 10 * time.Minute
	// UserQuotaBytes is what one user may upload in any rolling
	// UserQuotaWindow (2 GiB), attachments deleted since included: their
	// blobs stay on disk for the sweep's grace. 413 quota_exceeded.
	UserQuotaBytes  = 2 << 30
	UserQuotaWindow = 24 * time.Hour
	// ProjectQuotaBytes is the most all attachments of one project may take
	// (20 GiB). 413 project_quota_exceeded.
	ProjectQuotaBytes = 20 << 30
)

// lockUserUploads is the int4 class of the per-uploader advisory lock
// (registered in api/internal/jobs/prune.go).
const lockUserUploads int32 = 0x706d_0012

// Byte quotas answer 413 like file_too_large (every byte limit is 413, count
// limits 409, rates 429, a full disk 507); the web shows the message.
func errQuotaExceeded() *httpx.Error {
	return &httpx.Error{Status: http.StatusRequestEntityTooLarge, Code: "quota_exceeded",
		Message: "Batas unggahan Anda (2 GB per 24 jam) sudah tercapai. Coba lagi nanti."}
}

func errProjectQuotaExceeded() *httpx.Error {
	return &httpx.Error{Status: http.StatusRequestEntityTooLarge, Code: "project_quota_exceeded",
		Message: "Penyimpanan lampiran proyek ini sudah penuh (maksimal 20 GB). Hapus lampiran yang tidak dipakai atau hubungi admin."}
}

func errTooManyUploads() *httpx.Error {
	return &httpx.Error{Status: http.StatusTooManyRequests, Code: "too_many_uploads",
		Message: "Maksimal 3 unggahan berjalan bersamaan. Tunggu unggahan lain selesai."}
}

func errUploadRateLimited() *httpx.Error {
	return &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited",
		Message: "Terlalu banyak unggahan. Coba lagi sebentar lagi."}
}

// writeRateLimited answers 429 rate_limited with Retry-After in whole
// seconds, rounded up.
func writeRateLimited(w http.ResponseWriter, wait time.Duration) {
	secs := int((wait + time.Second - 1) / time.Second)
	w.Header().Set("Retry-After", strconv.Itoa(max(1, secs)))
	httpx.WriteError(w, errUploadRateLimited())
}

// inflight counts each user's uploads in progress in this process.
type inflight struct {
	mu sync.Mutex
	n  map[uuid.UUID]int
}

// acquire takes one of user's MaxConcurrentUploads slots; the release func
// gives it back (call it once). ok is false when all are taken.
func (f *inflight) acquire(user uuid.UUID) (release func(), ok bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.n == nil {
		f.n = map[uuid.UUID]int{}
	}
	if f.n[user] >= MaxConcurrentUploads {
		return nil, false
	}
	f.n[user]++
	var once sync.Once
	return func() {
		once.Do(func() {
			f.mu.Lock()
			defer f.mu.Unlock()
			if f.n[user] <= 1 {
				delete(f.n, user)
			} else {
				f.n[user]--
			}
		})
	}, true
}

// checkQuotas refuses an upload of size bytes by user to project when it
// would take the user's rolling 24 h uploads past UserQuotaBytes or the
// project's attachments past ProjectQuotaBytes. The pre-check passes the
// declared Content-Length (0 when unknown: only an exhausted quota is
// refused); record passes the stored size under the project lock and
// LockUserUploads, so two uploads cannot both pass (no TOCTOU).
func checkQuotas(ctx context.Context, q *dbq.Queries, user, project uuid.UUID, size int64, now time.Time) error {
	used, err := q.SumUserUploadBytesSince(ctx, dbq.SumUserUploadBytesSinceParams{
		UserID: user, Since: pgtype.Timestamptz{Time: now.Add(-UserQuotaWindow), Valid: true},
	})
	if err != nil {
		return fmt.Errorf("attachments: user quota: %w", err)
	}
	if used+size > UserQuotaBytes || (size == 0 && used >= UserQuotaBytes) {
		return errQuotaExceeded()
	}
	total, err := q.SumProjectAttachmentBytes(ctx, project)
	if err != nil {
		return fmt.Errorf("attachments: project quota: %w", err)
	}
	if total+size > ProjectQuotaBytes || (size == 0 && total >= ProjectQuotaBytes) {
		return errProjectQuotaExceeded()
	}
	return nil
}
