package csvimport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/sync/semaphore"

	"pmapp/internal/attachments"
	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/importer/csvx"
	"pmapp/internal/projects"
)

// Source is one CSV source the endpoints serve: its parser and the error
// the parser returns for a file of another kind.
type Source struct {
	Name       string // the route segment: "jira", "linear"
	Parse      func(*csvx.Table) (File, error)
	ErrNot     error  // jira.ErrNotJira, linear.ErrNotLinear
	NotCode    string // not_jira_csv, not_linear_csv
	NotMessage string
}

// importMemory is the import's share of the attachment decode budget
// (ruling: 128 MiB, waiting at most importMemoryWait).
const (
	importMemory     = 128 << 20
	importMemoryWait = 2 * time.Second
	previewPerMinute = 10
)

// importSem lets one import or preview run per process (G83).
var importSem = semaphore.NewWeighted(1)

// Messages of the endpoints. (plan) where the spec gives none.
const (
	MsgBusy           = "Impor lain sedang berjalan. Coba lagi sebentar lagi."
	MsgNotCSV         = "Kirim berkas sebagai text/csv."                         // (plan)
	MsgNotMultipart   = "Kirim berkas dan pemetaan sebagai multipart/form-data." // (plan)
	MsgRateLimited    = "Terlalu banyak permintaan. Coba lagi sebentar lagi."
	MsgTooManyComment = "Berkas terlalu besar (maksimal 20000 komentar)." // (plan)
	MsgTooManyStatus  = "Berkas terlalu besar (maksimal 200 status)."     // (plan)
	MsgTooManyPeople  = "Berkas terlalu besar (maksimal 1000 orang)."     // (plan)
	MsgTooManyLabels  = "Berkas terlalu besar (maksimal 1000 label)."     // (plan)
	MsgMissingCSV     = "Berkas CSV tidak ditemukan di permintaan."       // (plan)
)

func errBusy() *httpx.Error {
	return &httpx.Error{Status: http.StatusTooManyRequests, Code: "import_busy", Message: MsgBusy}
}

func errUnsupported(msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnsupportedMediaType, Code: "unsupported_media_type", Message: msg}
}

func errTooLarge() *httpx.Error {
	return &httpx.Error{Status: http.StatusRequestEntityTooLarge, Code: "payload_too_large", Message: csvx.MsgFileTooLarge}
}

func importTooLarge(msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "import_too_large", Message: msg}
}

// Handlers serves the Jira and Linear preview and import endpoints.
type Handlers struct {
	pool       *pgxpool.Pool
	sessions   *auth.Sessions
	dispatcher *events.Dispatcher // may be nil
	sources    []Source
	previews   *httpx.RateLimiter
}

// NewHandlers serves the given sources (the parsers live in importer/jira
// and importer/linear, which import this package).
func NewHandlers(pool *pgxpool.Pool, sessions *auth.Sessions, d *events.Dispatcher, sources ...Source) *Handlers {
	return &Handlers{pool: pool, sessions: sessions, dispatcher: d, sources: sources,
		previews: httpx.NewRateLimiter(previewPerMinute)}
}

// Mount registers, admin only, for each source:
// POST /projects/{id}/import/{source}/preview (raw text/csv) and
// POST /projects/{id}/import/{source} (multipart: csv + mapping).
func (h *Handlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.RequireUser(h.sessions), auth.RequireAdmin)
		for _, s := range h.sources {
			r.Post("/projects/{id}/import/"+s.Name+"/preview", h.preview(s))
			r.Post("/projects/{id}/import/"+s.Name, h.importFile(s))
		}
	})
}

// acquire takes the process's import slot and the memory share; release
// gives both back. Either missing is 429 import_busy.
func acquire(ctx context.Context) (release func(), e *httpx.Error) {
	if !importSem.TryAcquire(1) {
		return nil, errBusy()
	}
	free, ok := attachments.ReserveMemory(ctx, importMemory, importMemoryWait)
	if !ok {
		importSem.Release(1)
		return nil, errBusy()
	}
	return func() { free(); importSem.Release(1) }, nil
}

// lenReader gives csvx.Read a capacity hint (the request's Content-Length,
// at least the file's size), so the file is read into one buffer instead of
// a doubling one.
type lenReader struct {
	io.Reader
	n int
}

func (l lenReader) Len() int { return l.n }

func sized(r io.Reader, n int64) io.Reader {
	if n <= 0 || n > csvx.MaxBodyBytes {
		return r
	}
	return lenReader{Reader: r, n: int(n)}
}

// start runs the checks every endpoint shares, in order: the project id,
// the user can view the project (404 project_not_found for a hidden or
// unknown project, before the body is read), the content type, and a
// declared length within MaxBodyBytes.
func (h *Handlers) start(w http.ResponseWriter, r *http.Request, mediaType, typeMsg string) (auth.User, uuid.UUID, map[string]string, bool) {
	user, _ := auth.UserFrom(r.Context())
	pid, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusNotFound, Code: "project_not_found", Message: "Proyek tidak ditemukan"})
		return user, pid, nil, false
	}
	if e := projects.Require(r.Context(), dbq.New(h.pool), user, pid); e != nil {
		httpx.WriteError(w, e)
		return user, pid, nil, false
	}
	mt, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mt != mediaType {
		httpx.WriteError(w, errUnsupported(typeMsg))
		return user, pid, nil, false
	}
	if r.ContentLength > csvx.MaxBodyBytes {
		httpx.WriteError(w, errTooLarge())
		return user, pid, nil, false
	}
	return user, pid, params, true
}

func (h *Handlers) preview(s Source) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		user, pid, _, ok := h.start(w, r, "text/csv", MsgNotCSV)
		if !ok {
			return
		}
		if allowed, retry := h.previews.Reserve(user.ID.String()); !allowed {
			w.Header().Set("Retry-After", strconv.Itoa(int(retry.Seconds()+0.5)))
			httpx.WriteError(w, &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: MsgRateLimited})
			return
		}
		release, e := acquire(r.Context())
		if e != nil {
			httpx.WriteError(w, e)
			return
		}
		defer release()
		body := http.MaxBytesReader(w, r.Body, csvx.MaxBodyBytes)
		f, e := parse(s, sized(body, r.ContentLength))
		if e != nil {
			httpx.WriteError(w, e)
			return
		}
		var res PreviewResult
		err := db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
			var err error
			res, err = Preview(ctx, dbq.New(tx), user, pid, f)
			return err
		})
		h.finish(w, s, pid, res, err)
	}
}

func (h *Handlers) importFile(s Source) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		user, pid, params, ok := h.start(w, r, "multipart/form-data", MsgNotMultipart)
		if !ok {
			return
		}
		if params["boundary"] == "" {
			httpx.WriteError(w, errUnsupported(MsgNotMultipart))
			return
		}
		release, e := acquire(r.Context())
		if e != nil {
			httpx.WriteError(w, e)
			return
		}
		defer release()
		r.Body = http.MaxBytesReader(w, r.Body, csvx.MaxBodyBytes)
		mr, err := r.MultipartReader()
		if err != nil {
			httpx.WriteError(w, errUnsupported(MsgNotMultipart))
			return
		}
		var (
			f          *File
			m          *Mapping
			parseError *httpx.Error
		)
		for {
			part, err := mr.NextPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				httpx.WriteError(w, bodyError(err))
				return
			}
			switch part.FormName() {
			case "csv":
				if f != nil || parseError != nil {
					httpx.WriteError(w, httpx.ErrInvalidJSON())
					return
				}
				file, e := parse(s, sized(part, r.ContentLength))
				if e != nil {
					parseError = e
					// A too-large body ends the request; a bad file is
					// reported once the mapping was read (or not).
					if e.Status == http.StatusRequestEntityTooLarge {
						httpx.WriteError(w, e)
						return
					}
					continue
				}
				f = &file
			case "mapping":
				mm, e := readMapping(part)
				if e != nil {
					httpx.WriteError(w, e)
					return
				}
				m = &mm
			default:
				if _, err := io.Copy(io.Discard, part); err != nil {
					httpx.WriteError(w, bodyError(err))
					return
				}
			}
		}
		switch {
		case parseError != nil:
			httpx.WriteError(w, parseError)
			return
		case f == nil:
			httpx.WriteError(w, &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_csv", Message: MsgMissingCSV})
			return
		case m == nil:
			httpx.WriteError(w, httpx.ErrInvalidJSON())
			return
		}
		var res Result
		err = db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
			var err error
			res, err = Run(ctx, tx, h.dispatcher, user, pid, *f, *m)
			return err
		})
		h.finish(w, s, pid, res, err)
	}
}

// readMapping decodes the mapping part (≤ MaxMappingBytes; unknown fields
// are 400 invalid_json).
func readMapping(part io.Reader) (Mapping, *httpx.Error) {
	b, err := io.ReadAll(io.LimitReader(part, MaxMappingBytes+1))
	if err != nil {
		return Mapping{}, bodyError(err)
	}
	if len(b) > MaxMappingBytes {
		return Mapping{}, httpx.ErrPayloadTooLarge()
	}
	var m Mapping
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&m); err != nil {
		return Mapping{}, httpx.ErrInvalidJSON()
	}
	return m, nil
}

// bodyError maps a failure reading the request body.
func bodyError(err error) *httpx.Error {
	var mb *http.MaxBytesError
	if errors.As(err, &mb) {
		return errTooLarge()
	}
	return httpx.ErrInvalidJSON()
}

// parse reads and parses the file, mapping every reader and parser error to
// its API error (§5.10.1).
func parse(s Source, r io.Reader) (File, *httpx.Error) {
	t, err := csvx.Read(r)
	if err != nil {
		if e := csvx.ErrorResponse(err); e != nil {
			return File{}, e
		}
		return File{}, bodyError(err)
	}
	f, err := s.Parse(t)
	switch {
	case err == nil:
		return f, nil
	case errors.Is(err, s.ErrNot):
		return File{}, &httpx.Error{Status: http.StatusUnprocessableEntity, Code: s.NotCode, Message: s.NotMessage}
	case errors.Is(err, ErrTooManyComments):
		return File{}, importTooLarge(MsgTooManyComment)
	case errors.Is(err, ErrTooManyStatuses):
		return File{}, importTooLarge(MsgTooManyStatus)
	case errors.Is(err, ErrTooManyPeople):
		return File{}, importTooLarge(MsgTooManyPeople)
	case errors.Is(err, ErrTooManyLabels):
		return File{}, importTooLarge(MsgTooManyLabels)
	}
	slog.Error("csvimport: parse", "source", s.Name, "err", err)
	return File{}, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"}
}

// finish writes the answer of a preview or an import.
func (h *Handlers) finish(w http.ResponseWriter, s Source, pid uuid.UUID, res any, err error) {
	var he *httpx.Error
	switch {
	case err == nil:
		httpx.WriteJSON(w, http.StatusOK, res)
	case errors.As(err, &he):
		httpx.WriteError(w, he)
	default:
		slog.Error("csvimport: failed", "source", s.Name, "project", pid, "err", err)
		httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
	}
}
