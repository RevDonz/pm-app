package pages

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

// Limits of the internal endpoints.
const (
	// MaxCheckPairs bounds one POST /internal/collab/check: at most 500
	// pairs, and at most 500 pages (so pages without users count too).
	MaxCheckPairs = 500
	// Body limits per endpoint (413 body_too_large); store takes up to
	// MaxInternalBody.
	maxLoadBody  = 1 << 10
	maxCheckBody = 256 << 10
	// MaxInternalBody is the largest body any internal endpoint takes: a
	// store's Yjs state ≤ 2 MiB in base64 plus its document JSON.
	MaxInternalBody = 6 << 20
	// refusalLogsPerMinute bounds the log lines per refusal code, so a probe
	// loop cannot flood the log.
	refusalLogsPerMinute = 10
)

// LimitBody reads the whole body up front, at most limit bytes: a declared
// or actual larger body is 413 body_too_large before the handler runs.
func LimitBody(limit int64) func(http.Handler) http.Handler {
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

// RequireBearer admits only requests with "Authorization: Bearer <secret>"
// (COLLAB_TO_API_SECRET), compared in constant time (as SHA-256 digests, so
// not even the length leaks); anything else is 401 unauthenticated. The
// internal listener has no session and no Origin check (G73).
func RequireBearer(secret []byte) func(http.Handler) http.Handler {
	want := sha256.Sum256(append([]byte("Bearer "), secret...))
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			got := sha256.Sum256([]byte(r.Header.Get("Authorization")))
			if len(secret) == 0 || !hmac.Equal(got[:], want[:]) {
				httpx.WriteError(w, &httpx.Error{Status: http.StatusUnauthorized, Code: "unauthenticated", Message: "Rahasia internal tidak valid."})
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

func errNoGrant() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "no_grant", Message: "Halaman tidak punya hibah collab yang hidup."}
}

func errPageDeleted() *httpx.Error {
	return &httpx.Error{Status: http.StatusGone, Code: "page_deleted", Message: "Halaman sudah dihapus."}
}

func errTooManyPairs() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "too_many_pairs", Message: "Maksimal 500 pasangan per pemeriksaan."}
}

// InternalHandlers serves the collab → Go endpoints on the internal listener
// (server.NewInternal mounts them behind RequireBearer and the body limit).
type InternalHandlers struct {
	pool    *pgxpool.Pool
	deps    StoreDeps
	refused *httpx.RateLimiter // bounds the refusal log lines, per code
}

// NewInternalHandlers returns the internal handlers; d is the store's
// dependencies, whose clock serves every endpoint.
func NewInternalHandlers(pool *pgxpool.Pool, d StoreDeps) *InternalHandlers {
	return &InternalHandlers{pool: pool, deps: d, refused: httpx.NewRateLimiter(refusalLogsPerMinute)}
}

// refuse logs a refused load or store (at most refusalLogsPerMinute lines
// per endpoint and code) and answers e.
func (h *InternalHandlers) refuse(w http.ResponseWriter, endpoint string, id string, e *httpx.Error) {
	if h.refused.Allow(endpoint + ":" + e.Code) {
		if e.Code == "no_grant" {
			slog.Warn("collab: request without grant", "endpoint", endpoint, "page_id", id)
		} else {
			slog.Warn("collab: "+endpoint+" refused", "endpoint", endpoint, "page_id", id, "code", e.Code)
		}
	}
	httpx.WriteError(w, e)
}

// Mount registers POST /internal/collab/{load,check,store}. reads (load and
// check) and stores are the in-flight limits: separate ones, so that stores
// waiting for a project lock never delay the check that revokes access
// (G76). They run before the body is read, so a waiting request holds no
// buffer.
func (h *InternalHandlers) Mount(r chi.Router, reads, stores func(http.Handler) http.Handler) {
	r.With(reads, LimitBody(maxLoadBody)).Post("/internal/collab/load", h.load)
	r.With(reads, LimitBody(maxCheckBody)).Post("/internal/collab/check", h.check)
	r.With(stores, LimitBody(MaxInternalBody)).Post("/internal/collab/store", h.store)
}

// decode reads one JSON value (unknown fields refused); the body size is
// bounded by the listener.
func decode(r *http.Request, dst any) *httpx.Error {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return httpx.ErrInvalidJSON()
	}
	return nil
}

func (h *InternalHandlers) fail(w http.ResponseWriter, r *http.Request, err error) {
	if r.Context().Err() != nil {
		// collab hung up (its 10 s timeout): the transaction is rolled back
		// and nobody reads an answer.
		slog.Debug("collab internal: request abandoned", "path", r.URL.Path)
		return
	}
	var he *httpx.Error
	if errors.As(err, &he) {
		httpx.WriteError(w, he)
		return
	}
	slog.Error("collab internal: request failed", "path", r.URL.Path, "err", err)
	httpx.WriteError(w, &httpx.Error{Status: http.StatusInternalServerError, Code: "internal", Message: "Terjadi kesalahan pada server"})
}

// load answers the page's Yjs state (empty when never edited) with
// X-Page-Project and X-Content-Rev, in P5 order: 404 page_not_found when
// there is no such page, 410 page_deleted, 403 no_grant without an
// authorised live grant (its session live, its user active and able to view
// the project). Refusals are logged: collab only loads pages someone was
// granted. The state is read only after the decision, in the same
// REPEATABLE READ snapshot.
func (h *InternalHandlers) load(w http.ResponseWriter, r *http.Request) {
	var req struct {
		PageID string `json:"page_id"`
	}
	if e := decode(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	id, err := uuid.Parse(req.PageID)
	if err != nil {
		h.refuse(w, "load", "invalid", ErrPageNotFound())
		return
	}
	var page dbq.GetPageForLoadRow
	var state dbq.GetPageStateRow
	err = db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		var err error
		page, err = q.GetPageForLoad(ctx, id)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			return ErrPageNotFound()
		case err != nil:
			return err
		case page.Deleted:
			return errPageDeleted()
		case !page.HasGrant:
			return errNoGrant()
		}
		state, err = q.GetPageState(ctx, id)
		return err
	})
	var he *httpx.Error
	switch {
	case errors.As(err, &he):
		h.refuse(w, "load", id.String(), he)
		return
	case err != nil:
		h.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Page-Project", page.ProjectID.String())
	w.Header().Set("X-Content-Rev", strconv.FormatInt(state.ContentRev, 10))
	w.Header().Set("Content-Length", strconv.Itoa(len(state.YdocState)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(state.YdocState)
}

type checkUserIn struct {
	UserID    string `json:"user_id"`
	SessionID string `json:"session_id"`
}

type checkUserOut struct {
	UserID    string `json:"user_id"`
	SessionID string `json:"session_id"`
	Mode      string `json:"mode"`
}

type checkPageOut struct {
	PageID string         `json:"page_id"`
	Users  []checkUserOut `json:"users"`
}

// check answers the mode of every (page, user, session) (§5.6.4, G76, P4),
// in the request's grouping and order, and extends or deletes the grants in
// the same transaction. More than MaxCheckPairs pairs: 422 too_many_pairs.
func (h *InternalHandlers) check(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Checks []struct {
			PageID string        `json:"page_id"`
			Users  []checkUserIn `json:"users"`
		} `json:"checks"`
	}
	if e := decode(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	var pairs []CheckPair
	if len(req.Checks) > MaxCheckPairs {
		httpx.WriteError(w, errTooManyPairs())
		return
	}
	for _, c := range req.Checks {
		for _, u := range c.Users {
			if len(pairs) == MaxCheckPairs {
				httpx.WriteError(w, errTooManyPairs())
				return
			}
			pairs = append(pairs, CheckPair{PageID: c.PageID, UserID: u.UserID, SessionID: u.SessionID})
		}
	}
	var modes []string
	if err := db.WithTx(r.Context(), h.pool, func(ctx context.Context, tx pgx.Tx) error {
		var err error
		modes, err = checkModes(ctx, tx, pairs, h.deps.now())
		return err
	}); err != nil {
		h.fail(w, r, err)
		return
	}
	out := make([]checkPageOut, 0, len(req.Checks))
	k := 0
	for _, c := range req.Checks {
		users := make([]checkUserOut, 0, len(c.Users))
		for _, u := range c.Users {
			users = append(users, checkUserOut{UserID: u.UserID, SessionID: u.SessionID, Mode: modes[k]})
			k++
		}
		out = append(out, checkPageOut{PageID: c.PageID, Users: users})
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"results": out})
}

// store answers POST /internal/collab/store with Store's outcome: 200
// {content_rev, emitted}; 409 stale_store with the current content_rev and
// state_b64 ("" when the page was never saved; P6); every other refusal is
// the usual error body. The transaction lives in the request's context: when
// collab gives up, it rolls back.
func (h *InternalHandlers) store(w http.ResponseWriter, r *http.Request) {
	var req StoreRequest
	if e := decode(r, &req); e != nil {
		httpx.WriteError(w, e)
		return
	}
	res, err := Store(r.Context(), h.pool, req, h.deps)
	if err != nil && r.Context().Err() != nil {
		slog.Debug("collab: store abandoned", "page_id", req.PageID)
		return
	}
	var stale *StaleError
	var he *httpx.Error
	switch {
	case err == nil:
		httpx.WriteJSON(w, http.StatusOK, res)
	case errors.As(err, &stale):
		httpx.WriteJSON(w, http.StatusConflict, map[string]any{
			"error":       map[string]string{"code": "stale_store", "message": "Isi halaman sudah berubah."},
			"content_rev": stale.ContentRev,
			"state_b64":   base64.StdEncoding.EncodeToString(stale.State),
		})
	case errors.As(err, &he):
		h.refuse(w, "store", req.PageID.String(), he)
	default:
		h.fail(w, r, err)
	}
}
