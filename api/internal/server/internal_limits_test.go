package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestInternalServerTimeouts(t *testing.T) {
	s := NewInternalServer("127.0.0.1:0", InternalDeps{Secret: []byte("x")})
	assert.Equal(t, "127.0.0.1:0", s.Addr)
	assert.Equal(t, 10*time.Second, s.ReadHeaderTimeout)
	assert.Positive(t, s.ReadTimeout)
	assert.Positive(t, s.WriteTimeout)
	assert.Positive(t, s.IdleTimeout)
	assert.Greater(t, s.WriteTimeout, 10*time.Second, "longer than collab's own 10 s timeout")
}

// At most n requests run at once; others wait up to the wait, then get 503
// (collab retries with backoff).
func TestInternalInFlightCap(t *testing.T) {
	release := make(chan struct{})
	entered := make(chan struct{}, 3)
	h := limitInFlight(1, 50*time.Millisecond)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		entered <- struct{}{}
		<-release
		w.WriteHeader(http.StatusNoContent)
	}))
	first := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		h.ServeHTTP(first, httptest.NewRequest("POST", "/", nil))
		close(done)
	}()
	<-entered
	second := httptest.NewRecorder()
	h.ServeHTTP(second, httptest.NewRequest("POST", "/", nil))
	require.Equal(t, http.StatusServiceUnavailable, second.Code)
	assert.Contains(t, second.Body.String(), `"busy"`)
	close(release)
	<-done
	assert.Equal(t, http.StatusNoContent, first.Code)
	third := httptest.NewRecorder()
	h.ServeHTTP(third, httptest.NewRequest("POST", "/", nil))
	assert.Equal(t, http.StatusNoContent, third.Code, "the slot is free again")
}

func TestInFlightCaps(t *testing.T) {
	for maxConns, want := range map[int][2]int{1: {1, 1}, 4: {1, 1}, 10: {4, 2}, 20: {8, 4}, 100: {8, 4}} {
		stores, reads := inFlightCaps(maxConns)
		assert.Equal(t, want, [2]int{stores, reads}, maxConns)
	}
}
