package attachments

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
	"pmapp/internal/storage"
)

// Activity kind of a removed attachment.
const KindRemoved = "attachment_removed"

// deletedPayload is the payload of attachment.deleted.
type deletedPayload struct {
	ID              uuid.UUID `json:"id"`
	ItemID          uuid.UUID `json:"item_id"`
	AttachmentCount int       `json:"attachment_count"`
}

func errAttachmentNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "attachment_not_found", Message: "Lampiran tidak ditemukan."}
}

// list is GET /api/items/{id}/attachments: the task's files in upload
// order. A hidden, missing or deleted task is 404 item_not_found. Archived
// tasks list their files too (read-only). With uploads off (no store) a
// visible task answers 503 uploads_disabled, so the web hides the section.
func (h *Handlers) list(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, mutation.ErrItemNotFound())
		return
	}
	q := dbq.New(h.pool)
	pid, err := q.GetItemProjectID(r.Context(), itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, mutation.ErrItemNotFound())
		return
	}
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	if e := projects.Require(r.Context(), q, user, pid); e != nil {
		if e.Status != http.StatusNotFound {
			httpx.WriteError(w, e)
			return
		}
		httpx.WriteError(w, mutation.ErrItemNotFound()) // the same answer for hidden and missing
		return
	}
	if h.store == nil {
		httpx.WriteError(w, errUploadsDisabled()) // after visibility: never an existence oracle
		return
	}
	rows, err := q.ListItemAttachments(r.Context(), itemID)
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	out := make([]DTO, 0, len(rows))
	for _, a := range rows {
		out = append(out, DTO{
			ID: a.ID, ItemID: a.ItemID, FileName: a.FileName, ContentType: a.ContentType, SizeBytes: a.SizeBytes,
			Width: a.Width, Height: a.Height, HasPreview: a.HasPreview, UploaderUserID: a.UploaderUserID, CreatedAt: a.CreatedAt.Time,
		})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string][]DTO{"attachments": out})
}

// download is GET /api/attachments/{id}; thumb is GET .../thumb. Spec §5.6:
// the user must be able to view the attachment's project and the task must
// be live; anything else (and a missing blob) is the same 404, so ids leak
// nothing. Every response is a download in a sandbox (ContentDisposition,
// nosniff, CSP sandbox, CORP same-origin) with revalidation on every use
// (no-cache + ETag, never a max-age: a removed member must not keep reading
// cached files). The web shows image previews with <img src=…/thumb>, which
// is only ever a JPEG the api rendered itself.
func (h *Handlers) download(w http.ResponseWriter, r *http.Request)  { h.serve(w, r, false) }
func (h *Handlers) thumbnail(w http.ResponseWriter, r *http.Request) { h.serve(w, r, true) }

func (h *Handlers) serve(w http.ResponseWriter, r *http.Request, thumb bool) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, errAttachmentNotFound())
		return
	}
	ctx := r.Context()
	q := dbq.New(h.pool)
	a, err := q.GetAttachmentForServe(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, errAttachmentNotFound())
		return
	}
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	if e := projects.Require(ctx, q, user, a.ProjectID); e != nil {
		if e.Status != http.StatusNotFound {
			h.mut.WriteError(w, r, e)
			return
		}
		httpx.WriteError(w, errAttachmentNotFound())
		return
	}
	key, ctype, etag := a.StorageKey, a.ContentType, `"`+hex.EncodeToString(a.Sha256)+`"`
	name := a.FileName
	if thumb {
		if a.ThumbKey == nil {
			httpx.WriteError(w, errAttachmentNotFound())
			return
		}
		key, ctype, etag = *a.ThumbKey, "image/jpeg", `"`+hex.EncodeToString(a.Sha256)+`-t"`
		name = ThumbName(name)
	}
	if h.store == nil {
		slog.Error("attachments: serve with uploads disabled", "attachment", id)
		httpx.WriteError(w, errAttachmentNotFound())
		return
	}
	f, err := h.store.Open(ctx, key)
	if err != nil {
		if errors.Is(err, storage.ErrNotExist) {
			slog.Error("attachments: blob missing", "attachment", id, "thumb", thumb)
		} else {
			slog.Error("attachments: open blob", "attachment", id, "err", err)
		}
		httpx.WriteError(w, errAttachmentNotFound())
		return
	}
	defer f.Close()
	hd := w.Header()
	SetDownloadHeaders(hd, ctype, name)
	hd.Set("Cache-Control", "private, no-cache")
	hd.Set("Vary", "Cookie")
	hd.Set("ETag", etag)
	// A zero modtime: no Last-Modified, so validation is by ETag only.
	http.ServeContent(w, r, "", time.Time{}, f)
}

// SetDownloadHeaders is how every stored file leaves the api, to a member or
// through a public link: its sniffed type, always as a download, never
// sniffed again, sandboxed and not embeddable by another origin.
func SetDownloadHeaders(hd http.Header, contentType, name string) {
	hd.Set("Content-Type", contentType)
	hd.Set("Content-Disposition", ContentDisposition(name))
	hd.Set("X-Content-Type-Options", "nosniff")
	hd.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	hd.Set("Cross-Origin-Resource-Policy", "same-origin")
}

// ThumbName is the download name of a thumbnail: it is a JPEG whatever the
// original was.
func ThumbName(name string) string {
	if i := strings.LastIndexByte(name, '.'); i > 0 {
		name = name[:i]
	}
	return name + ".jpg"
}

// ContentDisposition is the header value that makes every response a
// download: `attachment; filename="<ASCII>"; filename*=UTF-8”<RFC 3986>`.
// The ASCII fallback replaces each rune that is not printable ASCII, and '"'
// and '\', with '_' (so it can never close the quoted string); the starred
// form carries the real name percent-encoded.
func ContentDisposition(name string) string {
	var ascii, star strings.Builder
	for _, r := range name {
		switch {
		case r < 0x20 || r == 0x7f || r > 0x7e || r == '"' || r == '\\':
			ascii.WriteByte('_')
		default:
			ascii.WriteRune(r)
		}
	}
	for _, b := range []byte(name) {
		if b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || b == '-' || b == '.' || b == '_' || b == '~' {
			star.WriteByte(b)
		} else {
			fmt.Fprintf(&star, "%%%02X", b)
		}
	}
	return `attachment; filename="` + ascii.String() + `"; filename*=UTF-8''` + star.String()
}

// remove is DELETE /api/attachments/{id}: any writer of the project, the
// task not archived (409 item_archived) and the project not archived. The
// row moves to deleted_attachments in the same transaction; the blobs stay
// for the sweep's 24-hour grace. 204.
func (h *Handlers) remove(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, errAttachmentNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	loc, err := dbq.New(h.pool).GetAttachmentItem(r.Context(), id) // immutable: safe before the lock
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, errAttachmentNotFound())
		return
	}
	if err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		return removeInTx(ctx, tx, user, id, loc.ProjectID, loc.ItemID, cmid)
	}) {
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func removeInTx(ctx context.Context, tx pgx.Tx, user auth.User, id, pid, itemID uuid.UUID, cmid string) error {
	q := dbq.New(tx)
	if e := mutation.RequireWrite(ctx, tx, user, pid); e != nil {
		if e.Status == http.StatusNotFound {
			return errAttachmentNotFound()
		}
		return e
	}
	row, err := items.LockLean(ctx, q, itemID)
	if errors.Is(err, items.ErrNotFound) {
		return errAttachmentNotFound()
	}
	if err != nil {
		return err
	}
	if err := checkNotArchived(ctx, q, row); err != nil {
		return err
	}
	a, err := q.LockAttachment(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return errAttachmentNotFound() // deleted by someone else meanwhile
	}
	if err != nil {
		return err
	}
	if err := q.DeleteAttachment(ctx, id); err != nil {
		return fmt.Errorf("attachments: delete: %w", err)
	}
	if err := q.RecordDeletedAttachment(ctx, dbq.RecordDeletedAttachmentParams{StorageKey: a.StorageKey, ThumbKey: a.ThumbKey,
		UploaderUserID: &a.UploaderUserID, SizeBytes: &a.SizeBytes, UploadedAt: a.CreatedAt}); err != nil {
		return fmt.Errorf("attachments: record deleted: %w", err)
	}
	if err := items.LogActivity(ctx, tx, pid, &itemID, &user.ID, user.ActorLabel(), KindRemoved,
		map[string]any{"id": id, "file_name": a.FileName}); err != nil {
		return err
	}
	n, err := q.CountItemAttachments(ctx, itemID)
	if err != nil {
		return fmt.Errorf("attachments: count: %w", err)
	}
	payload, err := json.Marshal(deletedPayload{ID: id, ItemID: itemID, AttachmentCount: int(n)})
	if err != nil {
		return err
	}
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: pid, Type: events.AttachmentDeleted, EntityID: id, Version: 1,
		ClientMutationID: cmid, ActorUserID: &user.ID, Payload: payload,
	})
	return err
}

// DeleteForItem is items.Hooks.OnDelete: deleting a task moves its attachment
// rows to deleted_attachments in the same transaction. The blobs stay for the
// sweep; item.deleted already tells clients, so no attachment events follow.
func DeleteForItem(ctx context.Context, tx pgx.Tx, item items.DTO) error {
	if _, err := dbq.New(tx).MoveItemAttachmentsToDeleted(ctx, item.ID); err != nil {
		return fmt.Errorf("attachments: move to deleted: %w", err)
	}
	return nil
}
