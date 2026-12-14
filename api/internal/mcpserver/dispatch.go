package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"pmapp/internal/auth"
)

// callTimeout bounds all the work of one tool call.
const callTimeout = 30 * time.Second

// recorder is the ResponseWriter of an in-process request.
type recorder struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (r *recorder) Header() http.Header         { return r.header }
func (r *recorder) WriteHeader(status int)      { r.status = status }
func (r *recorder) Write(b []byte) (int, error) { return r.body.Write(b) }

// api calls one /api route as the caller's token and decodes a 2xx body into
// out (nil: ignored). Any other answer is an error "code: message", the words
// REST answers.
func (s *server) api(ctx context.Context, method, path string, in, out any) error {
	user, ok := ctx.Value(callerKey{}).(auth.User)
	if !ok {
		return errors.New("internal: no caller")
	}
	var body io.Reader = http.NoBody
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return errors.New("internal: request")
		}
		body = bytes.NewReader(b)
	}
	// The router must route this request afresh, not inherit the route of /mcp.
	ictx := context.WithValue(auth.InProcess(ctx, user, s.policy), chi.RouteCtxKey, (*chi.Context)(nil))
	req, err := http.NewRequestWithContext(ictx, method, path, body)
	if err != nil {
		return errors.New("internal: request")
	}
	req.Header.Set("Content-Type", "application/json")
	rec := &recorder{header: http.Header{}, status: http.StatusOK}
	s.routes.ServeHTTP(rec, req)
	if rec.status >= 300 {
		var e struct {
			Error struct{ Code, Message string } `json:"error"`
		}
		if json.Unmarshal(rec.body.Bytes(), &e) != nil || e.Error.Code == "" {
			return fmt.Errorf("http_%d: request failed", rec.status)
		}
		return fmt.Errorf("%s: %s", e.Error.Code, e.Error.Message)
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(rec.body.Bytes(), out); err != nil {
		slog.Error("mcp: decode response", "method", method, "err", err)
		return errors.New("internal: unreadable response")
	}
	return nil
}
