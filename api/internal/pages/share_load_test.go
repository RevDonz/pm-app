package pages_test

// The public routes are anonymous and a document can be 2 MiB: rendering it is
// bounded and cached, holds no database connection, and an IPv6 client is its
// whole /64.

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/pages"
)

// shareOnly is the public routes alone, with wait for a render slot and before
// run inside every render.
func (e *env) shareOnly(wait time.Duration, before func()) http.Handler {
	h := pages.NewShareHandlers(e.pool, nil)
	pages.SetShareRender(h, wait, before)
	r := chi.NewRouter()
	r.Route("/api", func(r chi.Router) {
		r.Use(pages.ShareHeaders)
		h.Mount(r)
	})
	return r
}

func get(h http.Handler, path, ip string) *httptest.ResponseRecorder {
	req := httptest.NewRequest("GET", path, nil)
	req.RemoteAddr = "[" + ip + "]:40000"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func (e *env) sharedPage(title, text string) (uuid.UUID, string) {
	e.t.Helper()
	id := e.newPage(e.c, e.pid, title, nil)
	e.exec(`UPDATE pages SET content = $2::jsonb, content_rev = 1 WHERE id = $1`, id, pdoc(para(text)))
	return id, e.share(id)
}

func TestShareRendersAreBounded(t *testing.T) {
	e := newEnv(t)
	const n = 8
	var paths []string
	for i := range n {
		_, tok := e.sharedPage(fmt.Sprintf("P%d", i), "isi")
		paths = append(paths, "/api/share/"+tok)
	}
	var running, peak atomic.Int32
	release := make(chan struct{})
	h := e.shareOnly(100*time.Millisecond, func() {
		now := running.Add(1)
		for {
			old := peak.Load()
			if now <= old || peak.CompareAndSwap(old, now) {
				break
			}
		}
		<-release
		running.Add(-1)
	})

	var mu sync.Mutex
	codes := map[int]int{}
	var refused []*httptest.ResponseRecorder
	var wg sync.WaitGroup
	for _, p := range paths {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rec := get(h, p, "2001:db8::1")
			mu.Lock()
			defer mu.Unlock()
			codes[rec.Code]++
			if rec.Code != 200 {
				refused = append(refused, rec)
			}
		}()
	}
	// Everyone who did not get one of the slots gives up, while both renders
	// are still running and no database connection is held.
	require.Eventually(t, func() bool { mu.Lock(); defer mu.Unlock(); return len(refused) == n-pages.ShareRenderSlots }, 5*time.Second, 10*time.Millisecond)
	assert.EqualValues(t, pages.ShareRenderSlots, running.Load())
	assert.Zero(t, e.pool.Stat().AcquiredConns(), "no connection held while rendering or waiting")
	close(release)
	wg.Wait()

	assert.EqualValues(t, pages.ShareRenderSlots, peak.Load())
	assert.Equal(t, map[int]int{200: pages.ShareRenderSlots, 503: n - pages.ShareRenderSlots}, codes)
	for _, rec := range refused {
		assert.Equal(t, "2", rec.Header().Get("Retry-After"))
		assert.JSONEq(t, `{"error":{"code":"share_busy","message":"Halaman sedang ramai dibuka. Coba lagi sebentar lagi."}}`, rec.Body.String())
		assertPublicHeaders(t, rec)
	}
	for _, p := range paths { // the slots are free again
		assert.Equal(t, 200, get(h, p, "2001:db8::2").Code)
	}
}

func TestShareRendersOncePerContentRevision(t *testing.T) {
	e := newEnv(t)
	page, tok := e.sharedPage("Panduan", "versi satu")
	sub := e.newPage(e.c, e.pid, "Anak", &page)
	e.exec(`UPDATE pages SET content = $2::jsonb, content_rev = 1 WHERE id = $1`, sub, pdoc(para("isi anak")))
	var renders atomic.Int32
	h := e.shareOnly(time.Second, func() { renders.Add(1) })
	root, child := "/api/share/"+tok, "/api/share/"+tok+"/pages/"+sub.String()

	// A burst for one page renders it once per slot at most, then never again.
	var wg sync.WaitGroup
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			assert.Equal(t, 200, get(h, root, "192.0.2.1").Code)
		}()
	}
	wg.Wait()
	assert.LessOrEqual(t, renders.Load(), int32(pages.ShareRenderSlots))
	renders.Store(0)
	for range 3 {
		rec := get(h, root, "192.0.2.1")
		assert.Contains(t, rec.Body.String(), "versi satu")
		assert.Contains(t, get(h, child, "192.0.2.1").Body.String(), "isi anak")
	}
	assert.EqualValues(t, 1, renders.Load(), "the sub-page, once")

	// The title and the sub-pages are read every time.
	e.exec(`UPDATE pages SET title = 'Judul baru' WHERE id = $1`, page)
	assert.Contains(t, get(h, root, "192.0.2.1").Body.String(), "Judul baru")
	assert.EqualValues(t, 1, renders.Load())

	// A saved document is a new revision.
	e.exec(`UPDATE pages SET content = $2::jsonb, content_rev = 2 WHERE id = $1`, page, pdoc(para("versi dua")))
	rec := get(h, root, "192.0.2.1")
	assert.Contains(t, rec.Body.String(), "versi dua")
	assert.NotContains(t, rec.Body.String(), "versi satu")
	assert.EqualValues(t, 2, renders.Load())
	assert.Equal(t, fmt.Sprint(rec.Body.Len()), rec.Header().Get("Content-Length"))
	assert.Equal(t, "application/json; charset=utf-8", rec.Header().Get("Content-Type"))

	// The cache never stands in for the check of the link.
	e.exec(`UPDATE projects SET archived_at = now() WHERE id = $1`, e.pid)
	assertUnavailable(t, get(h, root, "192.0.2.1"), "archived")
	assertUnavailable(t, get(h, child, "192.0.2.1"), "archived sub-page")
	e.exec(`UPDATE projects SET archived_at = NULL WHERE id = $1`, e.pid)
	decodeShare(t, e.do("DELETE", sharePath(page), "", e.c))
	assertUnavailable(t, get(h, root, "192.0.2.1"), "revoked")
	assertUnavailable(t, get(h, child, "192.0.2.1"), "revoked sub-page")
}

// A link switched off while a request waits for its render slot shows nothing.
func TestShareRevokedWhileWaiting(t *testing.T) {
	e := newEnv(t)
	var paths []string
	var ids []uuid.UUID
	for i := range pages.ShareRenderSlots + 1 {
		id, tok := e.sharedPage(fmt.Sprintf("P%d", i), "rahasia")
		ids, paths = append(ids, id), append(paths, "/api/share/"+tok)
	}
	release := make(chan struct{})
	var started atomic.Int32
	h := e.shareOnly(10*time.Second, func() { started.Add(1); <-release })
	var wg sync.WaitGroup
	for _, p := range paths[:pages.ShareRenderSlots] {
		wg.Add(1)
		go func() { defer wg.Done(); get(h, p, "192.0.2.1") }()
	}
	require.Eventually(t, func() bool { return int(started.Load()) == pages.ShareRenderSlots }, 5*time.Second, 5*time.Millisecond)
	last := make(chan *httptest.ResponseRecorder, 1)
	go func() { last <- get(h, paths[pages.ShareRenderSlots], "192.0.2.1") }()
	time.Sleep(200 * time.Millisecond) // it is waiting for a slot
	_, err := e.pool.Exec(context.Background(), `UPDATE pages SET share_token = NULL, share_token_hash = NULL WHERE id = $1`, ids[pages.ShareRenderSlots])
	require.NoError(t, err)
	close(release)
	wg.Wait()
	assertUnavailable(t, <-last, "revoked while waiting")
}

func TestShareRateLimitTakesAnIPv6SiteAsOneClient(t *testing.T) {
	e := newEnv(t)
	_, tok := e.sharedPage("Panduan", "isi")
	path := "/api/share/" + tok
	for i := range pages.SharePerMinute {
		require.Equal(t, 200, e.publicFrom(path, fmt.Sprintf("[2001:db8:1:2::%x]", i+1)).Code, "request %d", i+1)
	}
	assert.Equal(t, 429, e.publicFrom(path, "[2001:db8:1:2:ffff:ffff:ffff:ffff]").Code, "same /64")
	assert.Equal(t, 200, e.publicFrom(path, "[2001:db8:1:3::1]").Code, "the next /64")
	assert.Equal(t, 200, e.publicFrom(path, "198.51.100.9").Code)
}

// slowReader is a client that takes the body only once let go.
type slowReader struct {
	*httptest.ResponseRecorder
	writing   chan struct{} // closed at the first body write
	letGo     chan struct{}
	once      sync.Once
	mu        sync.Mutex
	deadlines []time.Time
}

func newSlowReader() *slowReader {
	return &slowReader{ResponseRecorder: httptest.NewRecorder(), writing: make(chan struct{}), letGo: make(chan struct{})}
}

func (s *slowReader) Write(p []byte) (int, error) {
	s.once.Do(func() { close(s.writing) })
	<-s.letGo
	return s.ResponseRecorder.Write(p)
}

func (s *slowReader) SetWriteDeadline(d time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.deadlines = append(s.deadlines, d)
	return nil
}

// start sends a request whose reader is slow; the channel closes when it ends.
func (s *slowReader) start(h http.Handler, path, ip string) <-chan struct{} {
	done := make(chan struct{})
	req := httptest.NewRequest("GET", path, nil)
	req.RemoteAddr = ip + ":40000"
	go func() { defer close(done); h.ServeHTTP(s, req) }()
	return done
}

// Documents still being sent are memory in use: a slow reader cannot make the
// api hold more of them than the cache allows.
func TestShareHeldDocumentsAreBounded(t *testing.T) {
	e := newEnv(t)
	_, a := e.sharedPage("A", "dokumen pertama")
	_, b := e.sharedPage("B", "dokumen kedua")
	h := pages.NewShareHandlers(e.pool, nil)
	pages.SetShareCache(h, 400) // room for one of these documents
	r := chi.NewRouter()
	h.Mount(r)

	slow := newSlowReader()
	done := slow.start(r, "/share/"+a, "192.0.2.9")
	<-slow.writing
	assert.Equal(t, 503, get(r, "/share/"+b, "192.0.2.1").Code, "no room beside the one being sent")
	assert.Equal(t, 200, get(r, "/share/"+a, "192.0.2.1").Code, "the held one is shared")
	close(slow.letGo)
	<-done
	assert.Equal(t, 200, slow.Code)
	assert.Equal(t, 200, get(r, "/share/"+b, "192.0.2.1").Code, "free again")

	// The reader had a deadline, lifted afterwards (the connection is reused).
	require.Len(t, slow.deadlines, 2)
	assert.InDelta(t, pages.ShareWriteTimeout.Seconds(), time.Until(slow.deadlines[0]).Seconds(), 5)
	assert.True(t, slow.deadlines[1].IsZero())
}

// The list of sub-pages is built per request, so the number of answers on their
// way is bounded too.
func TestShareAnswersInFlightAreBounded(t *testing.T) {
	e := newEnv(t)
	_, tok := e.sharedPage("A", "isi")
	h := pages.NewShareHandlers(e.pool, nil)
	r := chi.NewRouter()
	h.Mount(r)
	var slow []*slowReader
	var done []<-chan struct{}
	for i := range pages.ShareInFlight { // one address each: the per-IP limit is not the subject
		s := newSlowReader()
		done = append(done, s.start(r, "/share/"+tok, fmt.Sprintf("192.0.2.%d", i+1)))
		<-s.writing
		slow = append(slow, s)
	}
	rec := get(r, "/share/"+tok, "198.51.100.1")
	assert.Equal(t, 503, rec.Code)
	assert.Equal(t, "2", rec.Header().Get("Retry-After"))
	for i, s := range slow {
		close(s.letGo)
		<-done[i]
	}
	assert.Equal(t, 200, get(r, "/share/"+tok, "198.51.100.1").Code)
}
