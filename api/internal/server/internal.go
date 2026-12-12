package server

import (
	"bytes"
	"io"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/notify"
	"pmapp/internal/pages"
)

// MaxInternalBody bounds every request body on the internal listener (a
// store carries a Yjs state ≤ 2 MiB in base64 plus the document JSON).
const MaxInternalBody = 6 << 20

// InternalDeps are what the internal (collab → Go) listener needs.
type InternalDeps struct {
	Pool *pgxpool.Pool
	// Secret is COLLAB_TO_API_SECRET; requests must carry it as a Bearer.
	Secret     []byte
	Dispatcher *events.Dispatcher // wakes the dispatcher after a store (3b T7)
	Notify     *notify.Service    // page mention notifications (3b T8)
	BaseURL    string
	Now        func() time.Time // nil: time.Now
}

// NewInternal is the handler of the api's internal listener
// (INTERNAL_HTTP_ADDR, §5.6.4): its own chi router, never mounted under /api
// and never routed by Caddy, no session and no Origin check. Every request
// needs the Bearer secret (401) and a body of at most MaxInternalBody (413
// body_too_large); unknown routes answer JSON 404.
func NewInternal(d InternalDeps) http.Handler {
	r := chi.NewRouter()
	r.NotFound(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusNotFound, Code: "not_found", Message: "Tidak ditemukan"})
	})
	r.MethodNotAllowed(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusMethodNotAllowed, Code: "method_not_allowed", Message: "Metode tidak diizinkan"})
	})
	r.Use(pages.RequireBearer(d.Secret), limitBody(MaxInternalBody))
	pages.NewInternalHandlers(d.Pool, d.Now).Mount(r)
	return r
}

// limitBody reads the whole body up front, at most limit bytes: a declared
// or actual larger body is 413 body_too_large before any handler runs.
func limitBody(limit int64) func(http.Handler) http.Handler {
	tooLarge := &httpx.Error{Status: http.StatusRequestEntityTooLarge, Code: "body_too_large", Message: "Permintaan terlalu besar."}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.ContentLength > limit {
				httpx.WriteError(w, tooLarge)
				return
			}
			if r.Body != nil {
				b, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
				if err != nil {
					httpx.WriteError(w, &httpx.Error{Status: http.StatusBadRequest, Code: "invalid_body", Message: "Permintaan tidak terbaca."})
					return
				}
				if int64(len(b)) > limit {
					httpx.WriteError(w, tooLarge)
					return
				}
				r.Body = io.NopCloser(bytes.NewReader(b))
			}
			next.ServeHTTP(w, r)
		})
	}
}
