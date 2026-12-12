package server

import (
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/notify"
	"pmapp/internal/pages"
)

// In-flight caps of the internal listener. Stores and reads (load, check)
// have separate slots, so stores waiting for a project lock never delay a
// revocation check. Every request holds at most one database connection:
// together they take 12 of the pool's 20 and leave the rest to the public
// API (inFlightCaps scales both down for a smaller pool). They also bound the
// bodies held in memory (store: at most 6 MiB each). A store waits only 2 s
// for a slot, so that with the 3 s lock_timeout and the save it still ends
// within collab's 10 s timeout.
const (
	maxStoresInFlight = 8
	maxReadsInFlight  = 4
	storeSlotWait     = 2 * time.Second
	readSlotWait      = 5 * time.Second
)

// inFlightCaps are the store and read caps for a pool of maxConns: at most
// 2/5 and 1/5 of it, at least one each.
func inFlightCaps(maxConns int) (stores, reads int) {
	return min(maxStoresInFlight, max(1, maxConns*2/5)), min(maxReadsInFlight, max(1, maxConns/5))
}

// InternalDeps are what the internal (collab → Go) listener needs.
type InternalDeps struct {
	Pool *pgxpool.Pool
	// Secret is COLLAB_TO_API_SECRET; requests must carry it as a Bearer.
	Secret     []byte
	Dispatcher *events.Dispatcher // wakes the dispatcher after a store (3b T7)
	Notify     *notify.Service    // page mention notifications; nil: none
	BaseURL    string
	Now        func() time.Time // nil: time.Now
}

// NewInternal is the handler of the api's internal listener
// (INTERNAL_HTTP_ADDR, §5.6.4): its own chi router, never mounted under /api
// and never routed by Caddy, no session and no Origin check. Every request
// needs the Bearer secret (401), then a slot of its kind (inFlightCaps, else
// 503 busy); each endpoint bounds its own body (413 body_too_large); unknown
// routes answer JSON 404.
func NewInternal(d InternalDeps) http.Handler {
	r := chi.NewRouter()
	r.NotFound(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusNotFound, Code: "not_found", Message: "Tidak ditemukan"})
	})
	r.MethodNotAllowed(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteError(w, &httpx.Error{Status: http.StatusMethodNotAllowed, Code: "method_not_allowed", Message: "Metode tidak diizinkan"})
	})
	r.Use(pages.RequireBearer(d.Secret))
	maxConns := 20
	if d.Pool != nil {
		maxConns = int(d.Pool.Config().MaxConns)
	}
	stores, reads := inFlightCaps(maxConns)
	pages.NewInternalHandlers(d.Pool, pages.StoreDeps{Dispatcher: d.Dispatcher, Mentions: pages.NewMentionNotifier(d.Notify), Now: d.Now}).
		Mount(r, limitInFlight(reads, readSlotWait), limitInFlight(stores, storeSlotWait))
	return r
}

// limitInFlight runs at most n requests at once; one that finds no slot
// within wait answers 503 busy (collab retries with backoff). It sits behind
// the Bearer check, so only collab can take slots, and before the body is
// read, so waiting requests hold no buffer.
func limitInFlight(n int, wait time.Duration) func(http.Handler) http.Handler {
	slots := make(chan struct{}, n)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			t := time.NewTimer(wait)
			defer t.Stop()
			select {
			case slots <- struct{}{}:
			case <-t.C:
				httpx.WriteError(w, &httpx.Error{Status: http.StatusServiceUnavailable, Code: "busy", Message: "Server internal sedang sibuk."})
				return
			case <-r.Context().Done():
				return
			}
			defer func() { <-slots }()
			next.ServeHTTP(w, r)
		})
	}
}

// NewInternalServer is NewInternal on addr (INTERNAL_HTTP_ADDR) with
// timeouts: a stuck peer never holds a connection or a slot for long. The
// write timeout covers the slot wait, the 3 s lock_timeout of a store and
// the save itself, and is longer than collab's own 10 s client timeout.
func NewInternalServer(addr string, d InternalDeps) *http.Server {
	return &http.Server{
		Addr: addr, Handler: NewInternal(d),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       90 * time.Second,
	}
}
