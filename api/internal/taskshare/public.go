package taskshare

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/attachments"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/pages"
	"pmapp/internal/richtext"
	"pmapp/internal/storage"
)

const (
	// FilesPerMinute is the per-IP budget of the public file routes: a page
	// with the most previews a task can have (50), twice over.
	FilesPerMinute = 120
	// publicMention stands in for every mention.
	publicMention = "Anggota"
	// hiddenImage stands in for an image that is not the task's own file.
	hiddenImage = "Gambar tidak ditampilkan di tautan publik."
)

// Public serves the links without a session: the task itself through
// pages.ShareHandlers (pages.OtherLinks), and its files here. It never looks
// at the session cookie.
type Public struct {
	pool    *pgxpool.Pool
	store   storage.Store // nil: attachments are disabled, none are listed
	baseURL string
	limiter *httpx.RateLimiter // files, per client IP (IPv6: per /64)
	gate    *gate
	trusted []netip.Prefix
}

var _ pages.OtherLinks = (*Public)(nil)

func NewPublic(pool *pgxpool.Pool, store storage.Store, baseURL string, trusted []netip.Prefix) *Public {
	return &Public{pool: pool, store: store, baseURL: strings.TrimSuffix(baseURL, "/"),
		limiter: httpx.NewRateLimiter(FilesPerMinute), gate: newGate(), trusted: trusted}
}

// Mount registers the file routes on r (the /api router, under
// pages.ShareHeaders).
func (p *Public) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.NoToken, p.rateLimit) // public: closed to API tokens
		r.Get("/share/{token}/files/{id}", p.file)
		r.Get("/share/{token}/files/{id}/thumb", p.thumb)
	})
}

func (p *Public) rateLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !p.limiter.Allow(httpx.RateKey(httpx.ClientIP(r, p.trusted))) {
			httpx.WriteError(w, httpx.ErrRateLimited())
			return
		}
		next.ServeHTTP(w, r)
	})
}

// publicTask is all a stranger gets of a task.
type publicTask struct {
	Kind        string          `json:"kind"` // "task"; a page answer has none
	Key         string          `json:"key"`
	Title       string          `json:"title"`
	Description json.RawMessage `json:"description"`
	Status      string          `json:"status"` // the status category
	DueDate     *string         `json:"due_date"`
	Subtasks    *progress       `json:"subtasks"` // null without sub-tasks
	Attachments []publicFile    `json:"attachments"`
}

type progress struct {
	Done  int32 `json:"done"`
	Total int32 `json:"total"`
}

type publicFile struct {
	ID         uuid.UUID `json:"id"`
	FileName   string    `json:"file_name"`
	SizeBytes  int64     `json:"size_bytes"`
	HasPreview bool      `json:"has_preview"`
}

// Has implements pages.OtherLinks.
func (p *Public) Has(ctx context.Context, hash []byte) (bool, error) {
	ok, err := dbq.New(p.pool).SharedTaskExists(ctx, hash)
	if err != nil {
		return false, fmt.Errorf("taskshare: find: %w", err)
	}
	return ok, nil
}

// Answer implements pages.OtherLinks: read in one snapshot, rendered with no
// transaction open.
func (p *Public) Answer(ctx context.Context, hash []byte) ([]byte, error) {
	var task dbq.GetSharedTaskRow
	var sub dbq.SharedTaskProgressRow
	var files []dbq.ListSharedTaskFilesRow
	err := db.WithTxIso(ctx, p.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		var err error
		if task, err = q.GetSharedTask(ctx, hash); errors.Is(err, pgx.ErrNoRows) {
			return pages.ErrShareNotFound()
		} else if err != nil {
			return fmt.Errorf("taskshare: task: %w", err)
		}
		if sub, err = q.SharedTaskProgress(ctx, dbq.SharedTaskProgressParams{ParentID: task.ID, ProjectID: task.ProjectID}); err != nil {
			return fmt.Errorf("taskshare: sub-tasks: %w", err)
		}
		if p.store == nil {
			return nil
		}
		if files, err = q.ListSharedTaskFiles(ctx, task.ID); err != nil {
			return fmt.Errorf("taskshare: files: %w", err)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	out := publicTask{Kind: "task", Key: fmt.Sprintf("%s-%d", task.ProjectKey, task.Number), Title: task.Title,
		Status: task.Category, Attachments: []publicFile{}}
	if task.DueDate.Valid {
		s := task.DueDate.Time.Format(time.DateOnly)
		out.DueDate = &s
	}
	if sub.Total > 0 {
		out.Subtasks = &progress{Done: sub.Done, Total: sub.Total}
	}
	previews := map[uuid.UUID]bool{}
	for _, f := range files {
		out.Attachments = append(out.Attachments, publicFile{ID: f.ID, FileName: f.FileName, SizeBytes: f.SizeBytes, HasPreview: f.HasPreview})
		previews[f.ID] = f.HasPreview
	}
	if task.Description != nil {
		// Rebuilt from the allow-list. One that cannot be (nested deeper than
		// pages allow) fails the whole answer, as for a page: "Tidak ada
		// deskripsi." would tell the reader something untrue.
		out.Description, err = richtext.PublicTaskDoc(task.Description, publicMention, hiddenImage,
			func(src string) (string, bool) { return p.ownImage(src, previews) })
		if err != nil {
			return nil, fmt.Errorf("taskshare: description: %w", err)
		}
	}
	body, err := json.Marshal(out)
	if err != nil {
		return nil, fmt.Errorf("taskshare: encode: %w", err)
	}
	return body, nil
}

var attachmentSrc = regexp.MustCompile(`^/api/attachments/([0-9a-fA-F-]{36})(?:/thumb)?$`)

// ownImage is the attachment an image src points at, when it is a previewable
// file of this task.
func (p *Public) ownImage(src string, previews map[uuid.UUID]bool) (string, bool) {
	m := attachmentSrc.FindStringSubmatch(strings.TrimPrefix(src, p.baseURL))
	if m == nil {
		return "", false
	}
	id, err := uuid.Parse(m[1])
	if err != nil || !previews[id] {
		return "", false
	}
	return id.String(), true
}

func (p *Public) file(w http.ResponseWriter, r *http.Request)  { p.serve(w, r, false) }
func (p *Public) thumb(w http.ResponseWriter, r *http.Request) { p.serve(w, r, true) }

// serve sends one attachment of the shared task, checked on every request,
// with the headers of the members' download: always a download in a sandbox
// (an <img> shows it all the same).
func (p *Public) serve(w http.ResponseWriter, r *http.Request, thumb bool) {
	hash, ok := pages.ShareHash(chi.URLParam(r, "token"))
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if !ok || err != nil || p.store == nil {
		httpx.WriteError(w, pages.ErrShareNotFound())
		return
	}
	// Before the database: a flood is refused without a query. The slot is
	// held until the reader has the file, no connection with it.
	ctx := r.Context()
	release, err := p.gate.acquire(ctx, httpx.RateKey(httpx.ClientIP(r, p.trusted)))
	if err != nil {
		if ctx.Err() == nil {
			pages.WriteShareBusy(w, pages.ErrShareBusy)
			httpx.WriteError(w, pages.ErrShareBusy)
		}
		return
	}
	defer release()
	f, err := dbq.New(p.pool).GetSharedTaskFile(ctx, dbq.GetSharedTaskFileParams{ShareTokenHash: hash, ID: id})
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteError(w, pages.ErrShareNotFound())
		return
	}
	if err != nil {
		// Never the path: it holds the token.
		slog.Error("taskshare: file", "err", err)
		httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
		return
	}
	key, ctype, name := f.StorageKey, f.ContentType, f.FileName
	if thumb {
		if f.ThumbKey == nil {
			httpx.WriteError(w, pages.ErrShareNotFound())
			return
		}
		key, ctype, name = *f.ThumbKey, "image/jpeg", attachments.ThumbName(name)
	}
	blob, err := p.store.Open(ctx, key)
	if err != nil {
		slog.Error("taskshare: open blob", "attachment", id, "err", err)
		httpx.WriteError(w, pages.ErrShareNotFound())
		return
	}
	defer blob.Close()
	attachments.SetDownloadHeaders(w.Header(), ctype, name)
	// A reader that does not take the file loses it (as pages.ShareHandlers).
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Now().Add(fileWriteTimeout))
	http.ServeContent(w, r, "", time.Time{}, blob)
	if !errors.Is(rc.Flush(), os.ErrDeadlineExceeded) {
		_ = rc.SetWriteDeadline(time.Time{})
	}
}
