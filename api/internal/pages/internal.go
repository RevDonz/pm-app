package pages

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

// MaxCheckPairs bounds one POST /internal/collab/check (≤ 500 pairs).
const MaxCheckPairs = 500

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

func errInternalJSON() *httpx.Error {
	return &httpx.Error{Status: http.StatusBadRequest, Code: "invalid_json", Message: "Format JSON tidak valid"}
}

// InternalHandlers serves the collab → Go endpoints on the internal listener
// (server.NewInternal mounts them behind RequireBearer and the body limit).
type InternalHandlers struct {
	pool *pgxpool.Pool
	now  func() time.Time
}

// NewInternalHandlers returns the internal handlers; now may be nil (time.Now).
func NewInternalHandlers(pool *pgxpool.Pool, now func() time.Time) *InternalHandlers {
	if now == nil {
		now = time.Now
	}
	return &InternalHandlers{pool: pool, now: now}
}

// Mount registers POST /internal/collab/load and /internal/collab/check.
func (h *InternalHandlers) Mount(r chi.Router) {
	r.Post("/internal/collab/load", h.load)
	r.Post("/internal/collab/check", h.check)
}

// decode reads one JSON value (unknown fields refused); the body size is
// bounded by the listener.
func decode(r *http.Request, dst any) *httpx.Error {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return errInternalJSON()
	}
	return nil
}

func (h *InternalHandlers) fail(w http.ResponseWriter, r *http.Request, err error) {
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
// there is no such page, 410 page_deleted, 403 no_grant (logged as a
// security warning: collab only loads pages someone was granted).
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
		httpx.WriteError(w, ErrPageNotFound())
		return
	}
	row, err := dbq.New(h.pool).GetPageForLoad(r.Context(), id)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		httpx.WriteError(w, ErrPageNotFound())
		return
	case err != nil:
		h.fail(w, r, err)
		return
	case row.Deleted:
		httpx.WriteError(w, errPageDeleted())
		return
	case !row.HasGrant:
		slog.Warn("collab: request without grant", "endpoint", "load", "page_id", id)
		httpx.WriteError(w, errNoGrant())
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Page-Project", row.ProjectID.String())
	w.Header().Set("X-Content-Rev", strconv.FormatInt(row.ContentRev, 10))
	w.Header().Set("Content-Length", strconv.Itoa(len(row.YdocState)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(row.YdocState)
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
		modes, err = checkModes(ctx, tx, pairs, h.now())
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
