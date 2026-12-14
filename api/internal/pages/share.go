package pages

// "Bagikan ke publik": a read-only link to a page and its sub-pages (one
// level). Members switch it (the page's creator or an admin); anyone with the
// link reads it, without a session, through the two /api/share routes.
//
// The token is the credential: it is never logged, and every way a link can be
// dead answers the same bytes, so nothing tells whether a page exists.

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/auth"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/mutation"
	"pmapp/internal/projects"
	"pmapp/internal/richtext"
	"pmapp/internal/token"
)

const (
	// SharePerMinute is the per-IP budget of the public share routes.
	SharePerMinute = 60
	// sharePathPrefix is where ShareHeaders applies.
	sharePathPrefix = "/api/share/"
	// publicMention stands in for every mention on a public page.
	publicMention = "Anggota"
)

func errShareNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "share_not_found", Message: "Halaman tidak tersedia."}
}

func errShareForbidden() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Hanya pembuat halaman atau admin yang bisa membagikannya."}
}

// Share is a page's public link as members see it.
type Share struct {
	IsPublic bool    `json:"is_public"`
	URL      *string `json:"url"`
}

// SharedPage is all a public reader gets of one page.
type SharedPage struct {
	Title   string          `json:"title"`
	Content json.RawMessage `json:"content"` // allow-listed; null: never edited
}

// SharedSubPage names one sub-page that goes with the shared page.
type SharedSubPage struct {
	ID    uuid.UUID `json:"id"`
	Title string    `json:"title"`
}

// SharedRoot is the page a link points at, with its sub-pages.
type SharedRoot struct {
	SharedPage
	Subpages []SharedSubPage `json:"subpages"`
}

func (h *Handlers) shareOf(raw *string) Share {
	if raw == nil {
		return Share{}
	}
	url := strings.TrimSuffix(h.baseURL, "/") + "/s/" + *raw
	return Share{IsPublic: true, URL: &url}
}

// getShare serves GET /api/pages/{id}/share: whoever may read the page.
func (h *Handlers) getShare(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, ErrPageNotFound())
		return
	}
	var out Share
	if !h.read(w, r, func(ctx context.Context, q *dbq.Queries) error {
		row, err := q.GetPageShare(ctx, id)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrPageNotFound()
		}
		if err != nil {
			return err
		}
		if e := projects.Require(ctx, q, user, row.ProjectID); e != nil {
			if e.Status == http.StatusNotFound {
				return ErrPageNotFound()
			}
			return e
		}
		out = h.shareOf(row.ShareToken)
		return nil
	}) {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) enableShare(w http.ResponseWriter, r *http.Request)  { h.setShare(w, r, true) }
func (h *Handlers) disableShare(w http.ResponseWriter, r *http.Request) { h.setShare(w, r, false) }

// setShare serves POST (on) and DELETE (off) /api/pages/{id}/share. Switching
// on is refused in an archived project; switching off never is.
func (h *Handlers) setShare(w http.ResponseWriter, r *http.Request, on bool) {
	user, _ := auth.UserFrom(r.Context())
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, ErrPageNotFound())
		return
	}
	cmid, e := mutation.ID(r)
	if e != nil {
		httpx.WriteError(w, e)
		return
	}
	require := mutation.RequireWrite
	if !on {
		require = mutation.RequireWriteAllowArchived
	}
	var out Share
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := mutation.RequireEntityWrite(ctx, tx, user, func(q *dbq.Queries) (uuid.UUID, error) {
			return q.GetLivePageProjectID(ctx, id)
		}, ErrPageNotFound, require); err != nil {
			return err
		}
		raw, err := SetShare(ctx, tx, user, id, on, cmid)
		out = h.shareOf(raw)
		return err
	}) {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, out)
}

// SetShare switches the public link of a live page and returns its token (nil:
// off). On while on keeps the link; on after off makes a new one. Only the
// page's creator or an admin may (403). A change emits page.updated with
// fields ["share"]; the token is in no event. The caller took the project
// lock and checked that the user can view the project.
func SetShare(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID, on bool, cmid string) (*string, error) {
	q := dbq.New(tx)
	cur, err := q.LockPageShare(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrPageNotFound()
	}
	if err != nil {
		return nil, fmt.Errorf("pages: lock share: %w", err)
	}
	if user.Role != "admin" && (cur.CreatedBy == nil || *cur.CreatedBy != user.ID) {
		return nil, errShareForbidden()
	}
	if on == (cur.ShareToken != nil) {
		return cur.ShareToken, nil
	}
	params := dbq.SetPageShareParams{ID: id}
	if on {
		raw, hash := token.New()
		params.ShareToken, params.ShareTokenHash, params.SharedBy = &raw, hash, &user.ID
	}
	row, err := q.SetPageShare(ctx, params)
	if err != nil {
		return nil, fmt.Errorf("pages: set share: %w", err)
	}
	m := toMeta(row)
	return params.ShareToken, emit(ctx, tx, events.PageUpdated, m, UpdatedPayload{Meta: m, Fields: []string{FieldShare}}, user.ID, cmid)
}

// EndAllShares switches every public link off and returns how many there were
// (`api admin after-restore`). A dump from before pages or sharing, not yet
// migrated, has none.
func EndAllShares(ctx context.Context, pool *pgxpool.Pool) (int64, error) {
	n, err := dbq.New(pool).EndAllPageShares(ctx)
	var pg *pgconn.PgError
	if errors.As(err, &pg) && (pg.Code == "42703" || pg.Code == "42P01") { // undefined column, table
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("pages: end shares: %w", err)
	}
	return n, nil
}

// ShareHandlers serves the public routes. It never looks at the session cookie.
type ShareHandlers struct {
	pool    *pgxpool.Pool
	limiter *httpx.RateLimiter // per client IP
	trusted []netip.Prefix
	mut     *mutation.Runner
}

func NewShareHandlers(pool *pgxpool.Pool, trusted []netip.Prefix) *ShareHandlers {
	return &ShareHandlers{pool: pool, limiter: httpx.NewRateLimiter(SharePerMinute), trusted: trusted,
		mut: mutation.NewRunner(pool, nil, "share").LogRouteOnly()}
}

// Mount registers the public routes on r (the /api router). The server
// installs ShareHeaders on /api ahead of everything that can answer early.
func (h *ShareHandlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(h.rateLimit)
		r.Get("/share/{token}", h.root)
		r.Get("/share/{token}/pages/{id}", h.sub)
	})
}

// ShareHeaders keeps public pages out of caches and search indexes, and their
// token out of Referer headers, errors included.
func ShareHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, sharePathPrefix) {
			w.Header().Set("Referrer-Policy", "no-referrer")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Robots-Tag", "noindex, nofollow")
		}
		next.ServeHTTP(w, r)
	})
}

func (h *ShareHandlers) rateLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !h.limiter.Allow(httpx.ClientIP(r, h.trusted)) {
			httpx.WriteError(w, httpx.ErrRateLimited())
			return
		}
		next.ServeHTTP(w, r)
	})
}

// shareHash returns the hash to look a link up by, or false when raw does not
// have the shape token.New produces (never looked up).
func shareHash(raw string) ([]byte, bool) {
	if len(raw) != 43 {
		return nil, false
	}
	if b, err := base64.RawURLEncoding.DecodeString(raw); err != nil || len(b) != 32 {
		return nil, false
	}
	return token.Hash(raw), true
}

// open runs fn with the page the request's link points at, in one snapshot,
// so a link switched off or a page deleted is gone for the whole answer. It
// writes the error and reports false when there is none.
func (h *ShareHandlers) open(w http.ResponseWriter, r *http.Request, fn func(ctx context.Context, q *dbq.Queries, p dbq.GetSharedPageRow) error) bool {
	hash, ok := shareHash(chi.URLParam(r, "token"))
	if !ok {
		httpx.WriteError(w, errShareNotFound())
		return false
	}
	err := db.WithTxIso(r.Context(), h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		p, err := q.GetSharedPage(ctx, hash)
		if errors.Is(err, pgx.ErrNoRows) {
			return errShareNotFound()
		}
		if err != nil {
			return fmt.Errorf("share: page: %w", err)
		}
		return fn(ctx, q, p)
	})
	if err != nil {
		h.mut.WriteError(w, r, err)
		return false
	}
	return true
}

// publicPage is a stored page as a stranger may read it. A document that
// cannot be rebuilt from the allow-list is not sent at all.
func publicPage(title string, content []byte) (SharedPage, error) {
	out := SharedPage{Title: title}
	if content == nil {
		return out, nil
	}
	doc, err := richtext.PublicPageDoc(content, publicMention)
	if err != nil {
		return SharedPage{}, fmt.Errorf("share: document: %w", err)
	}
	out.Content = doc
	return out, nil
}

func (h *ShareHandlers) root(w http.ResponseWriter, r *http.Request) {
	var out SharedRoot
	if !h.open(w, r, func(ctx context.Context, q *dbq.Queries, p dbq.GetSharedPageRow) error {
		page, err := publicPage(p.Title, p.Content)
		if err != nil {
			return err
		}
		subs, err := q.ListSharedSubPages(ctx, dbq.ListSharedSubPagesParams{ProjectID: p.ProjectID, ParentID: p.ID})
		if err != nil {
			return fmt.Errorf("share: sub-pages: %w", err)
		}
		out = SharedRoot{SharedPage: page, Subpages: []SharedSubPage{}}
		for _, s := range subs {
			out.Subpages = append(out.Subpages, SharedSubPage{ID: s.ID, Title: s.Title})
		}
		return nil
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *ShareHandlers) sub(w http.ResponseWriter, r *http.Request) {
	id, idErr := uuid.Parse(chi.URLParam(r, "id"))
	var out SharedPage
	if !h.open(w, r, func(ctx context.Context, q *dbq.Queries, p dbq.GetSharedPageRow) error {
		if idErr != nil {
			return errShareNotFound()
		}
		s, err := q.GetSharedSubPage(ctx, dbq.GetSharedSubPageParams{ID: id, ProjectID: p.ProjectID, ParentID: p.ID})
		if errors.Is(err, pgx.ErrNoRows) {
			return errShareNotFound()
		}
		if err != nil {
			return fmt.Errorf("share: sub-page: %w", err)
		}
		out, err = publicPage(s.Title, s.Content)
		return err
	}) {
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}
