// Package attachments stores files on tasks (spec §5.6).
//
// An upload never holds a database transaction or the project lock while it
// reads the body or touches the disk: a short read-only pre-check, then the
// body is streamed into the storage.Store outside any transaction, sniffed
// and (for raster images) given a JPEG thumbnail, and only then a short
// mutation transaction takes the project and item locks, re-checks and
// records the row. When that transaction fails the blobs are deleted best
// effort; the attachment sweep (Sweep) removes whatever is left.
package attachments

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/mutation"
)

const (
	// MaxFileBytes is the largest file accepted (20 MiB). The body is read
	// through http.MaxBytesReader(MaxFileBytes+1) and a file over the limit
	// is answered 413 file_too_large and removed.
	MaxFileBytes = 20 << 20
	// MaxPerItem is the most attachments one task may have (409
	// too_many_attachments beyond it).
	MaxPerItem = 50
	// MinFreeBytes is the free space the upload filesystem must keep: below
	// 1 GiB new uploads are refused with 507 storage_full before streaming.
	MinFreeBytes = 1 << 30
	// MaxPixels caps width×height of an image that is measured and may be
	// decoded for a thumbnail (40 megapixels). Larger images stay plain
	// attachments; image.DecodeConfig reads only the header to decide. The
	// memory a decode needs is bounded separately by DecodeBudget.
	MaxPixels = 40_000_000
	// ThumbMaxSide is the longest side of a thumbnail in pixels; smaller
	// images are never scaled up.
	ThumbMaxSide = 480
	// ReadDeadline bounds reading one upload body (http.ResponseController),
	// so a stalled client cannot hold a connection open for ever.
	ReadDeadline = 10 * time.Minute
	// DecodeBudget is the memory all full image decodes of the process may
	// hold at once (512 MiB), shared by a weighted semaphore. Each decode
	// holds its estimate (decodeCost: pixels × bytes per pixel, plus 4 bytes
	// per pixel per component of DCT coefficients for a progressive JPEG,
	// doubled for an interlaced PNG): a 40 MP progressive YCbCr JPEG needs
	// ~600 MB, a baseline CMYK one 320 MB (960 MB progressive), a 16-bit RGBA PNG 320 MB. An image whose
	// estimate exceeds the budget is stored without a preview.
	DecodeBudget = 512 << 20
	// DecodeWait is how long an upload waits for its share of DecodeBudget;
	// after it the file stays a plain attachment without a preview.
	DecodeWait = 30 * time.Second
)

// Activity kinds.
const (
	KindAdded = "attachment_added"
)

// DTO is an attachment as clients see it. The file is served by
// GET /api/attachments/{id} (and /thumb when HasPreview); the storage keys
// are never sent. Width and Height are the displayed size (EXIF orientation
// applied), null when the file is not a previewable image.
type DTO struct {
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

// createdPayload is the payload of attachment.created. AttachmentCount is
// the item's new count (never omitted): clients set the item's
// attachment_count from it without touching its version.
type createdPayload struct {
	Attachment      DTO `json:"attachment"`
	AttachmentCount int `json:"attachment_count"`
}

// defaultFileName replaces a name that is empty after cleaning.
const defaultFileName = "lampiran"

// maxFileNameBytes is the stored name's limit in bytes of UTF-8.
const maxFileNameBytes = 255

// maxKeptExtBytes is the longest extension kept whole when a name is cut.
const maxKeptExtBytes = 16

// SanitizeFileName returns the name to store for a client-supplied file
// name: only the base name (after the last '/' or '\'), invalid UTF-8,
// control, format (except ZWJ) and line/paragraph separator characters
// removed (dropRune), surrounding spaces trimmed, at most 255 bytes of valid
// UTF-8 (the extension is kept when the name is cut), and "lampiran" when
// nothing is left (or the name is "." or "..").
func SanitizeFileName(s string) string {
	s = strings.ToValidUTF8(s, "")
	s = strings.Map(func(r rune) rune {
		if dropRune(r) {
			return -1
		}
		return r
	}, s)
	if i := strings.LastIndexAny(s, `/\`); i >= 0 {
		s = s[i+1:]
	}
	s = strings.TrimSpace(s)
	if len(s) > maxFileNameBytes {
		s = truncateName(s)
	}
	if s == "" || s == "." || s == ".." {
		return defaultFileName
	}
	return s
}

// truncateName cuts s to maxFileNameBytes at a rune boundary, keeping a
// short extension.
func truncateName(s string) string {
	ext := filepath.Ext(s)
	if len(ext) > maxKeptExtBytes || len(ext) == len(s) {
		ext = ""
	}
	stem := cutUTF8(s[:len(s)-len(ext)], maxFileNameBytes-len(ext))
	return strings.TrimSpace(stem) + ext
}

// cutUTF8 returns the longest prefix of s of at most n bytes that ends on a
// rune boundary.
func cutUTF8(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// zwj (U+200D ZERO WIDTH JOINER) is the one format character kept: emoji
// sequences such as family or profession emoji need it.
const zwj = '\u200D'

// dropRune reports the runes a stored file name never keeps: controls (C0,
// DEL, C1), format characters (Cf: the bidi overrides and isolates that can
// make "invoice\u202Etxt.exe" display as "invoiceexe.txt", zero-width
// spaces, U+FEFF, the soft hyphen, tag characters) except ZWJ, and the line
// and paragraph separators (Zl, Zp).
func dropRune(r rune) bool {
	if r == zwj {
		return false
	}
	return unicode.IsControl(r) || unicode.In(r, unicode.Cf, unicode.Zl, unicode.Zp)
}

func errUploadsDisabled() *httpx.Error {
	return &httpx.Error{Status: http.StatusServiceUnavailable, Code: "uploads_disabled", Message: "Lampiran tidak tersedia di server ini."}
}

func errTooMany() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "too_many_attachments", Message: "Maksimal 50 lampiran per task."}
}

func errStorageFull() *httpx.Error {
	return &httpx.Error{Status: http.StatusInsufficientStorage, Code: "storage_full", Message: "Penyimpanan server hampir penuh. Hubungi admin."}
}

func errTooLarge() *httpx.Error {
	return &httpx.Error{Status: http.StatusRequestEntityTooLarge, Code: "file_too_large", Message: "Ukuran file maksimal 20 MB."}
}

func errInterrupted() *httpx.Error {
	return &httpx.Error{Status: http.StatusBadRequest, Code: "upload_interrupted", Message: "Unggahan terputus. Coba lagi."}
}

// errForbidden is auth's answer to a user who may not act (here: deactivated
// while uploading).
func errForbidden() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Anda tidak punya akses"}
}

// checkNotArchived is the archive half of every attachment write (upload and
// delete): the item is not archived (409 item_archived) and its project is
// not archived (409 project_archived, mutation.ErrProjectArchived). The
// project check is for the lock-free pre-check only, which refuses before the
// body is streamed; inside the transaction (record, delete) it is redundant:
// mutation.RequireWrite already refused an archived project under the lock.
func checkNotArchived(ctx context.Context, q *dbq.Queries, row items.Row) error {
	if e := items.GateArchived(row); e != nil {
		return e
	}
	archived, err := q.ProjectIsArchived(ctx, row.ProjectID)
	if err != nil {
		return fmt.Errorf("attachments: project archived: %w", err)
	}
	if archived {
		return mutation.ErrProjectArchived()
	}
	return nil
}

// checkWritable is the gate the pre-check and the transaction share: the
// item is live (row from GetRow or the item lock), not archived, its project
// not archived, and it has room for one more attachment.
func checkWritable(ctx context.Context, q *dbq.Queries, row items.Row) error {
	if err := checkNotArchived(ctx, q, row); err != nil {
		return err
	}
	n, err := q.CountItemAttachments(ctx, row.ID)
	if err != nil {
		return fmt.Errorf("attachments: count: %w", err)
	}
	if n >= MaxPerItem {
		return errTooMany()
	}
	return nil
}

// precheck runs step 2 of an upload in a read-only transaction that is
// closed before the body is read, without any lock: the item is live and
// visible to the user (404 item_not_found otherwise, the same answer for
// hidden and missing), writable (checkWritable), and the declared size fits
// the byte quotas (checkQuotas). It returns the item's project.
func precheck(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID, declared int64) (uuid.UUID, error) {
	q := dbq.New(tx)
	row, err := items.GetRow(ctx, q, itemID)
	if errors.Is(err, items.ErrNotFound) {
		return uuid.Nil, mutation.ErrItemNotFound()
	}
	if err != nil {
		return uuid.Nil, err
	}
	ok, err := q.CanViewProject(ctx, dbq.CanViewProjectParams{ProjectID: row.ProjectID, UserID: user.ID})
	if err != nil {
		return uuid.Nil, fmt.Errorf("attachments: can view: %w", err)
	}
	if !ok {
		return uuid.Nil, mutation.ErrItemNotFound()
	}
	if err := checkWritable(ctx, q, row); err != nil {
		return uuid.Nil, err
	}
	if err := checkQuotas(ctx, q, user.ID, row.ProjectID, declared, time.Now()); err != nil {
		return uuid.Nil, err
	}
	return row.ProjectID, nil
}

// blob is what was stored for an upload before its transaction.
type blob struct {
	key         string
	thumbKey    *string
	size        int64
	sha256      []byte
	contentType string
	width       *int32
	height      *int32
}

// record runs step 5 in the mutation transaction: the user is still active
// (403 forbidden otherwise), RequireWrite (project lock, visibility), the item
// lock, the same gates again, the uploader's advisory lock and the byte
// quotas for the stored size (the project lock serialises the project's
// inserts, the uploader lock the user's across projects), then the row, the
// activity attachment_added {"id","file_name"} and the event
// attachment.created {"attachment","attachment_count"}. The item's version
// is not bumped.
func record(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID, name string, b blob, cmid string) (DTO, error) {
	q := dbq.New(tx)
	// The session was checked before the stream, which may take minutes: a
	// user deactivated meanwhile writes nothing (the caller removes the blobs).
	active, err := q.UserIsActive(ctx, user.ID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return DTO{}, fmt.Errorf("attachments: user active: %w", err)
	}
	if !active {
		return DTO{}, errForbidden()
	}
	pid, err := mutation.RequireItemWrite(ctx, tx, user, itemID, mutation.RequireWrite) // project_id is immutable: safe before the lock
	if err != nil {
		return DTO{}, err
	}
	row, err := items.LockLean(ctx, q, itemID)
	if errors.Is(err, items.ErrNotFound) {
		return DTO{}, mutation.ErrItemNotFound()
	}
	if err != nil {
		return DTO{}, err
	}
	if err := checkWritable(ctx, q, row); err != nil {
		return DTO{}, err
	}
	if err := q.LockUserUploads(ctx, dbq.LockUserUploadsParams{Class: lockUserUploads, UserID: user.ID}); err != nil {
		return DTO{}, fmt.Errorf("attachments: lock uploader: %w", err)
	}
	if err := checkQuotas(ctx, q, user.ID, pid, b.size, time.Now()); err != nil {
		return DTO{}, err
	}
	id, err := uuid.NewV7()
	if err != nil {
		return DTO{}, err
	}
	createdAt, err := q.InsertAttachment(ctx, dbq.InsertAttachmentParams{
		ID: id, ProjectID: pid, ItemID: itemID, UploaderUserID: user.ID, FileName: name, ContentType: b.contentType,
		SizeBytes: b.size, Sha256: b.sha256, StorageKey: b.key, ThumbKey: b.thumbKey, Width: b.width, Height: b.height,
	})
	if err != nil {
		return DTO{}, fmt.Errorf("attachments: insert: %w", err)
	}
	d := DTO{
		ID: id, ItemID: itemID, FileName: name, ContentType: b.contentType, SizeBytes: b.size,
		Width: b.width, Height: b.height, HasPreview: b.thumbKey != nil, UploaderUserID: user.ID, CreatedAt: createdAt.Time,
	}
	if err := items.LogActivity(ctx, tx, pid, &itemID, &user.ID, user.Name, KindAdded,
		map[string]any{"id": id, "file_name": name}); err != nil {
		return DTO{}, err
	}
	n, err := q.CountItemAttachments(ctx, itemID)
	if err != nil {
		return DTO{}, fmt.Errorf("attachments: count: %w", err)
	}
	payload, err := json.Marshal(createdPayload{Attachment: d, AttachmentCount: int(n)})
	if err != nil {
		return DTO{}, err
	}
	if _, err := events.Emit(ctx, tx, events.Event{
		ProjectID: pid, Type: events.AttachmentCreated, EntityID: id, Version: 1,
		ClientMutationID: cmid, ActorUserID: &user.ID, Payload: payload,
	}); err != nil {
		return DTO{}, err
	}
	return d, nil
}
