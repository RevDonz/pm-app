package attachments

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"syscall"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/mutation"
	"pmapp/internal/storage"
)

// sniffLen is how many leading bytes http.DetectContentType reads.
const sniffLen = 512

// Handlers serves the attachment endpoints.
type Handlers struct {
	pool     *pgxpool.Pool
	sessions *auth.Sessions
	store    storage.Store // nil: attachments are disabled (UPLOAD_DIR empty)
	mut      *mutation.Runner
	// uploads and limiter are the per-user upload bounds of quota.go.
	uploads inflight
	limiter *httpx.RateLimiter
}

// NewHandlers returns the attachment handlers. store nil disables uploads
// (503 uploads_disabled); d may be nil.
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, store storage.Store, d *events.Dispatcher) *Handlers {
	var notify func()
	if d != nil {
		notify = d.Notify
	}
	return &Handlers{pool: pool, sessions: sessions, store: store, mut: mutation.NewRunner(pool, notify, "attachments"),
		limiter: httpx.NewWindowLimiter(MaxUploadsPerWindow, UploadWindow)}
}

// Mount registers the routes on r (the /api router, behind RequireOrigin).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions))
		r.Post("/items/{id}/attachments", h.upload)
		r.Get("/items/{id}/attachments", h.list)
		r.Get("/attachments/{id}", h.download)
		r.Get("/attachments/{id}/thumb", h.thumbnail)
		r.Delete("/attachments/{id}", h.remove)
	})
}

// upload is POST /api/items/{id}/attachments: the raw body is one file, its
// name is the percent-encoded X-File-Name header. Steps (spec §5.6): the
// session and Origin (middleware) and the mutation id; at most
// MaxConcurrentUploads in flight per user (quota.go); a read-only pre-check
// without locks (including the byte quotas for the declared size); then
// MaxUploadsPerWindow per UploadWindow, counting only accepted pre-checks;
// the body streamed into
// the store outside any transaction; the sniffed type and an image preview;
// the recording transaction (the byte quotas again, for the stored size,
// under the locks). 201 {"attachment":DTO}.
func (h *Handlers) upload(w http.ResponseWriter, r *http.Request) {
	if h.store == nil {
		httpx.WriteError(w, errUploadsDisabled())
		return
	}
	user, _ := auth.UserFrom(r.Context())
	itemID, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, mutation.ErrItemNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	if r.ContentLength > MaxFileBytes {
		httpx.WriteError(w, errTooLarge()) // declared too large: not read at all
		return
	}
	name := SanitizeFileName(headerFileName(r.Header.Get("X-File-Name")))

	release, ok := h.uploads.acquire(user.ID)
	if !ok {
		httpx.WriteError(w, errTooManyUploads())
		return
	}
	defer release()
	declared := max(r.ContentLength, 0)
	if err := h.readOnly(r.Context(), func(ctx context.Context, tx pgx.Tx) error {
		_, err := precheck(ctx, tx, user, itemID, declared)
		return err
	}); err != nil {
		h.mut.WriteError(w, r, err)
		return
	}
	// Only an upload the pre-check accepted uses the rate budget: a refused
	// one (404, 409, 413) costs one short read and nothing on disk.
	if ok, wait := h.limiter.Reserve(user.ID.String()); !ok {
		writeRateLimited(w, wait)
		return
	}
	if sr, ok := h.store.(storage.SpaceReporter); ok {
		free, err := sr.FreeBytes()
		if err != nil {
			h.mut.WriteError(w, r, err)
			return
		}
		if free < MinFreeBytes {
			httpx.WriteError(w, errStorageFull())
			return
		}
	}

	b, e := h.receive(w, r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	var out DTO
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		out, err = record(ctx, tx, user, itemID, name, b, cmid)
		return err
	}) {
		h.removeBlobs(r.Context(), b)
		return
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]DTO{"attachment": out})
}

// receive streams the body into the store (step 3) and adds the sniffed
// type and the preview (step 4). On an error nothing stays in the store.
func (h *Handlers) receive(w http.ResponseWriter, r *http.Request) (blob, *httpx.Error) {
	ctx := r.Context()
	rc := http.NewResponseController(w)
	if err := rc.SetReadDeadline(time.Now().Add(ReadDeadline)); err != nil && !errors.Is(err, http.ErrNotSupported) {
		slog.Warn("attachments: set read deadline", "err", err)
	}
	key, err := storage.NewKey()
	if err != nil {
		slog.Error("attachments: new key", "err", err)
		return blob{}, internalErr()
	}
	body := &sniffReader{r: http.MaxBytesReader(w, r.Body, MaxFileBytes+1)}
	size, sum, err := h.store.Put(ctx, key, body)
	if err != nil {
		var tooBig *http.MaxBytesError
		switch {
		case errors.As(err, &tooBig):
			return blob{}, errTooLarge()
		case body.err != nil || ctx.Err() != nil:
			slog.Info("attachments: upload interrupted", "err", err)
			return blob{}, errInterrupted()
		case errors.Is(err, syscall.ENOSPC):
			slog.Error("attachments: disk full while storing an upload")
			return blob{}, errStorageFull()
		}
		slog.Error("attachments: store", "err", err)
		return blob{}, internalErr()
	}
	if size > MaxFileBytes {
		h.deleteBlob(ctx, key)
		return blob{}, errTooLarge()
	}
	b := blob{key: key, size: size, sha256: sum, contentType: http.DetectContentType(body.head)}
	pv, err := inspect(ctx, h.store, key, b.contentType)
	if err != nil {
		slog.Error("attachments: inspect", "content_type", b.contentType, "err", err)
		h.deleteBlob(ctx, key)
		return blob{}, internalErr()
	}
	b.width, b.height = pv.width, pv.height
	if pv.thumb != nil {
		tk, err := storage.NewKey()
		if err == nil {
			_, _, err = h.store.Put(ctx, tk, bytes.NewReader(pv.thumb))
		}
		if err != nil {
			slog.Warn("attachments: store thumbnail, stored without preview", "err", err)
		} else {
			b.thumbKey = &tk
		}
	}
	return b, nil
}

// removeBlobs deletes the blobs of an upload whose transaction failed, best
// effort (the sweep removes anything left).
func (h *Handlers) removeBlobs(ctx context.Context, b blob) {
	h.deleteBlob(ctx, b.key)
	if b.thumbKey != nil {
		h.deleteBlob(ctx, *b.thumbKey)
	}
}

func (h *Handlers) deleteBlob(ctx context.Context, key string) {
	if err := h.store.Delete(context.WithoutCancel(ctx), key); err != nil {
		slog.Warn("attachments: delete blob", "err", err)
	}
}

// readOnly runs fn in a read-only transaction that ends when fn returns.
func (h *Handlers) readOnly(ctx context.Context, fn func(ctx context.Context, tx pgx.Tx) error) error {
	tx, err := h.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	return fn(ctx, tx)
}

// headerFileName decodes X-File-Name (UTF-8, percent-encoded by the client);
// a value that is not valid percent-encoding is taken as is.
func headerFileName(v string) string {
	if s, err := url.PathUnescape(v); err == nil {
		return s
	}
	return v
}

// sniffReader keeps the first sniffLen bytes that pass through it and the
// first read error other than io.EOF (the client's side failing).
type sniffReader struct {
	r    io.Reader
	head []byte
	err  error
}

func (s *sniffReader) Read(p []byte) (int, error) {
	n, err := s.r.Read(p)
	if room := sniffLen - len(s.head); room > 0 && n > 0 {
		s.head = append(s.head, p[:min(n, room)]...)
	}
	if err != nil && !errors.Is(err, io.EOF) && s.err == nil {
		s.err = err
	}
	return n, err
}

func internalErr() *httpx.Error {
	return &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"}
}
