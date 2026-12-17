package pages

// "Bagikan ke publik": a read-only link to a page and its sub-pages (one
// level). Members switch it (the page's creator or an admin); anyone with the
// link reads it, without a session, through the two /api/share routes.
//
// The token is the credential: it is never logged, and every way a link can be
// dead answers the same bytes, so nothing tells whether a page exists.

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/audit"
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

// ErrShareNotFound is the one answer of every dead or unknown public link, a
// task's included.
func ErrShareNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "share_not_found", Message: "Halaman tidak tersedia."}
}

func errShareForbidden() *httpx.Error {
	return &httpx.Error{Status: http.StatusForbidden, Code: "forbidden", Message: "Hanya pembuat halaman atau admin yang bisa membagikannya."}
}

// Share is a page's public link as members see it.
type Share struct {
	IsPublic bool           `json:"is_public"`
	URL      *string        `json:"url"`
	Subpages []ShareSubPage `json:"subpages"` // what goes with the link
}

// ShareSubPage is a sub-page a public link takes with it. For members only.
type ShareSubPage struct {
	ID            uuid.UUID  `json:"id"`
	Title         string     `json:"title"`
	CreatedBy     *uuid.UUID `json:"created_by"`
	CreatedByName *string    `json:"created_by_name"`
}

// unconfirmedError refuses to switch a link on: the page has sub-pages that
// were not confirmed (none was, or one came after the list was read). The
// answer lists the current ones.
type unconfirmedError struct{ subs []ShareSubPage }

func (e *unconfirmedError) Error() string { return "pages: sub-pages not confirmed" }

// shareErrors writes an unconfirmedError: 409 subpages_changed with the list.
func shareErrors(err error) (int, any, bool) {
	var u *unconfirmedError
	if !errors.As(err, &u) {
		return 0, nil, false
	}
	return http.StatusConflict, map[string]any{
		"error": map[string]string{"code": "subpages_changed",
			"message": "Sub-halaman yang ikut dibagikan perlu dikonfirmasi dulu."},
		"subpages": u.subs,
	}, true
}

func listShareSubPages(ctx context.Context, q *dbq.Queries, projectID, pageID uuid.UUID) ([]ShareSubPage, error) {
	rows, err := q.ListShareSubPages(ctx, dbq.ListShareSubPagesParams{ProjectID: projectID, ParentID: pageID})
	if err != nil {
		return nil, fmt.Errorf("pages: share sub-pages: %w", err)
	}
	out := []ShareSubPage{}
	for _, r := range rows {
		out = append(out, ShareSubPage{ID: r.ID, Title: r.Title, CreatedBy: r.CreatedBy, CreatedByName: r.CreatedByName})
	}
	return out, nil
}

// SharedSubPage names one sub-page that goes with the shared page. A public
// answer is {"title","content"}, for the page the link points at also
// "subpages" (see writeShared), and nothing else.
type SharedSubPage struct {
	ID    uuid.UUID `json:"id"`
	Title string    `json:"title"`
}

func (h *Handlers) shareOf(raw *string, subs []ShareSubPage) Share {
	if raw == nil {
		return Share{Subpages: subs}
	}
	url := strings.TrimSuffix(h.baseURL, "/") + "/s/" + *raw
	return Share{IsPublic: true, URL: &url, Subpages: subs}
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
		subs, err := listShareSubPages(ctx, q, row.ProjectID, id)
		if err != nil {
			return err
		}
		out = h.shareOf(row.ShareToken, subs)
		return nil
	}) {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, out)
}

func (h *Handlers) enableShare(w http.ResponseWriter, r *http.Request)  { h.setShare(w, r, true) }
func (h *Handlers) disableShare(w http.ResponseWriter, r *http.Request) { h.setShare(w, r, false) }

type shareReq struct {
	// The sub-pages the caller was shown and agreed to publish.
	Confirmed []uuid.UUID `json:"confirmed_subpage_ids"`
}

// setShare serves POST (on) and DELETE (off) /api/pages/{id}/share. Switching
// on is refused in an archived project; switching off never is. POST may have
// a body (shareReq), which a page with sub-pages needs.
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
	var req shareReq
	if on && r.ContentLength != 0 {
		if e := httpx.DecodeJSON(r, &req); e != nil {
			httpx.WriteError(w, e)
			return
		}
	}
	require := mutation.RequirePagesWrite
	if !on {
		require = mutation.RequireWriteAllowArchived
	}
	var out Share
	if !h.mut.Run(w, r, func(ctx context.Context, tx pgx.Tx) error {
		pid, err := mutation.RequireEntityWrite(ctx, tx, user, func(q *dbq.Queries) (uuid.UUID, error) {
			return q.GetLivePageProjectID(ctx, id)
		}, ErrPageNotFound, require)
		if err != nil {
			return err
		}
		raw, err := SetShare(ctx, tx, user, id, on, req.Confirmed, cmid)
		if err != nil {
			return err
		}
		subs, err := listShareSubPages(ctx, dbq.New(tx), pid, id)
		out = h.shareOf(raw, subs)
		return err
	}) {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, out)
}

// SetShare switches the public link of a live page and returns its token (nil:
// off). On while on keeps the link; on after off makes a new one. Only the
// page's creator or an admin may (403). Switching on publishes the sub-pages
// too, so every live one must be in confirmed (else unconfirmedError); the
// project lock keeps others from arriving meanwhile. A change emits
// page.updated with fields ["share"]; the token is in no event. The caller
// took the project lock and checked that the user can view the project.
func SetShare(ctx context.Context, tx pgx.Tx, user auth.User, id uuid.UUID, on bool, confirmed []uuid.UUID, cmid string) (*string, error) {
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
		subs, err := listShareSubPages(ctx, q, cur.ProjectID, id)
		if err != nil {
			return nil, err
		}
		if slices.ContainsFunc(subs, func(s ShareSubPage) bool { return !slices.Contains(confirmed, s.ID) }) {
			return nil, &unconfirmedError{subs}
		}
		raw, hash := token.New()
		params.ShareToken, params.ShareTokenHash, params.SharedBy = &raw, hash, &user.ID
	}
	row, err := q.SetPageShare(ctx, params)
	if err != nil {
		return nil, fmt.Errorf("pages: set share: %w", err)
	}
	m := toMeta(row)
	if err := audit.Log(ctx, tx, audit.Event{Action: map[bool]string{true: "share.page_on", false: "share.page_off"}[on], ActorID: user.ID,
		TargetType: "page", TargetID: id, ProjectID: m.ProjectID, Data: map[string]any{"title": m.Title}}); err != nil {
		return nil, err
	}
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
	limiter *httpx.RateLimiter // per client IP (IPv6: per /64)
	trusted []netip.Prefix
	mut     *mutation.Runner

	busy   chan struct{} // one per request being served
	slots  chan struct{} // one per render running
	wait   time.Duration
	cache  *renderCache
	render func(content []byte) ([]byte, error)
	other  OtherLinks // nil: pages only
}

// OtherLinks are the public links under /api/share/{token} that are not a
// page's (tasks). They share this handler's headers, rate limit, concurrency
// bounds and 404.
type OtherLinks interface {
	// Has says whether hash is a live link of this kind.
	Has(ctx context.Context, hash []byte) (bool, error)
	// Answer is the whole public body; ErrShareNotFound when the link died
	// meanwhile. It runs holding a render slot.
	Answer(ctx context.Context, hash []byte) ([]byte, error)
}

// WithOtherLinks sets what answers a token that is no page's. It returns h.
func (h *ShareHandlers) WithOtherLinks(o OtherLinks) *ShareHandlers {
	h.other = o
	return h
}

func NewShareHandlers(pool *pgxpool.Pool, trusted []netip.Prefix) *ShareHandlers {
	return &ShareHandlers{pool: pool, limiter: httpx.NewRateLimiter(SharePerMinute), trusted: trusted,
		mut:   mutation.NewRunner(pool, nil, "share").LogRouteOnly(),
		busy:  make(chan struct{}, ShareInFlight),
		slots: make(chan struct{}, ShareRenderSlots), wait: shareRenderWait, cache: newRenderCache(shareCacheBytes),
		render: renderPublic}
}

// Mount registers the public routes on r (the /api router). The server
// installs ShareHeaders on /api ahead of everything that can answer early.
func (h *ShareHandlers) Mount(r chi.Router) {
	r.Group(func(r chi.Router) {
		r.Use(auth.NoToken, h.rateLimit) // public: closed to API tokens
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
		if !h.limiter.Allow(httpx.RateKey(httpx.ClientIP(r, h.trusted))) {
			httpx.WriteError(w, httpx.ErrRateLimited())
			return
		}
		next.ServeHTTP(w, r)
	})
}

// ShareHash returns the hash to look a link up by, or false when raw does not
// have the shape token.New produces (never looked up).
func ShareHash(raw string) ([]byte, bool) {
	if len(raw) != 43 {
		return nil, false
	}
	if b, err := base64.RawURLEncoding.DecodeString(raw); err != nil || len(b) != 32 {
		return nil, false
	}
	return token.Hash(raw), true
}

// sharedView is what a request may see now, without the document itself.
type sharedView struct {
	key   renderKey
	title string
	subs  []SharedSubPage // nil for a sub-page
}

// look checks the link and finds the page asked for: the shared page (sub
// nil) or one of its sub-pages.
func look(ctx context.Context, q *dbq.Queries, hash []byte, sub *uuid.UUID) (sharedView, error) {
	p, err := q.GetSharedPage(ctx, hash)
	if errors.Is(err, pgx.ErrNoRows) {
		return sharedView{}, ErrShareNotFound()
	}
	if err != nil {
		return sharedView{}, fmt.Errorf("share: page: %w", err)
	}
	if sub != nil {
		s, err := q.GetSharedSubPage(ctx, dbq.GetSharedSubPageParams{ID: *sub, ProjectID: p.ProjectID, ParentID: p.ID})
		if errors.Is(err, pgx.ErrNoRows) {
			return sharedView{}, ErrShareNotFound()
		}
		if err != nil {
			return sharedView{}, fmt.Errorf("share: sub-page: %w", err)
		}
		return sharedView{key: renderKey{*sub, s.ContentRev}, title: s.Title}, nil
	}
	rows, err := q.ListSharedSubPages(ctx, dbq.ListSharedSubPagesParams{ProjectID: p.ProjectID, ParentID: p.ID})
	if err != nil {
		return sharedView{}, fmt.Errorf("share: sub-pages: %w", err)
	}
	v := sharedView{key: renderKey{p.ID, p.ContentRev}, title: p.Title, subs: []SharedSubPage{}}
	for _, r := range rows {
		v.subs = append(v.subs, SharedSubPage{ID: r.ID, Title: r.Title})
	}
	return v, nil
}

// view runs look, and then also when more is to be read, in one snapshot: a
// link switched off or a page deleted is gone for all of it.
func (h *ShareHandlers) view(ctx context.Context, hash []byte, sub *uuid.UUID, then func(ctx context.Context, q *dbq.Queries, v sharedView) error) (sharedView, error) {
	var v sharedView
	err := db.WithTxIso(ctx, h.pool, pgx.RepeatableRead, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		var err error
		if v, err = look(ctx, q, hash, sub); err != nil || then == nil {
			return err
		}
		return then(ctx, q, v)
	})
	return v, err
}

// renderPublic is a stored document as a stranger may read it (nil: never
// edited). One that cannot be rebuilt from the allow-list is not sent at all.
func renderPublic(content []byte) ([]byte, error) {
	if content == nil {
		return nil, nil
	}
	doc, err := richtext.PublicPageDoc(content, publicMention)
	if err != nil {
		return nil, fmt.Errorf("share: document: %w", err)
	}
	return doc, nil
}

// ErrShareBusy answers a public request the server has no room for now.
var ErrShareBusy = &httpx.Error{Status: http.StatusServiceUnavailable, Code: "share_busy", Message: "Halaman sedang ramai dibuka. Coba lagi sebentar lagi."}

// document is the page asked for with its rendered document: from the cache,
// else rendered in one of the slots, after checking the link once more (it may
// have been switched off while waiting). The stored document is read only with
// a slot held, and rendered with no transaction open. release, set whenever err
// is nil, says the document has been sent.
func (h *ShareHandlers) document(ctx context.Context, hash []byte, sub *uuid.UUID) (v sharedView, doc []byte, release func(), err error) {
	if v, err = h.view(ctx, hash, sub, nil); err != nil {
		return v, nil, nil, err
	}
	if doc, release, ok := h.cache.acquire(v.key); ok {
		return v, doc, release, nil
	}
	free, err := h.slot(ctx)
	if err != nil {
		return v, nil, nil, err
	}
	defer free()
	var content []byte
	v, err = h.view(ctx, hash, sub, func(ctx context.Context, q *dbq.Queries, v sharedView) error {
		var cached bool
		if doc, release, cached = h.cache.acquire(v.key); cached { // rendered while we waited
			return nil
		}
		var err error
		if content, err = q.GetPageContent(ctx, v.key.page); err != nil {
			return fmt.Errorf("share: content: %w", err)
		}
		return nil
	})
	if err != nil {
		if release != nil {
			release()
		}
		return v, nil, nil, err
	}
	if release != nil {
		return v, doc, release, nil
	}
	if doc, err = h.render(content); err != nil {
		return v, nil, nil, err
	}
	var ok bool
	// Cloned: the cache counts bytes, not spare capacity.
	if doc, release, ok = h.cache.add(v.key, bytes.Clone(doc)); !ok {
		return v, nil, nil, ErrShareBusy
	}
	return v, doc, release, nil
}

// slot waits for one of the render slots; free gives it back.
func (h *ShareHandlers) slot(ctx context.Context) (free func(), err error) {
	timer := time.NewTimer(h.wait)
	defer timer.Stop()
	select {
	case h.slots <- struct{}{}:
		return func() { <-h.slots }, nil
	case <-timer.C:
		return nil, ErrShareBusy
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// otherBody is the answer for a token that is no page's.
func (h *ShareHandlers) otherBody(ctx context.Context, hash []byte) ([]byte, error) {
	ok, err := h.other.Has(ctx, hash)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, ErrShareNotFound()
	}
	free, err := h.slot(ctx)
	if err != nil {
		return nil, err
	}
	defer free()
	return h.other.Answer(ctx, hash)
}

func (h *ShareHandlers) root(w http.ResponseWriter, r *http.Request) { h.serve(w, r, nil) }

func (h *ShareHandlers) sub(w http.ResponseWriter, r *http.Request) {
	id, err := uuid.Parse(chi.URLParam(r, "id"))
	if err != nil {
		httpx.WriteError(w, ErrShareNotFound())
		return
	}
	h.serve(w, r, &id)
}

func (h *ShareHandlers) serve(w http.ResponseWriter, r *http.Request, sub *uuid.UUID) {
	hash, ok := ShareHash(chi.URLParam(r, "token"))
	if !ok {
		httpx.WriteError(w, ErrShareNotFound())
		return
	}
	select {
	case h.busy <- struct{}{}:
		defer func() { <-h.busy }()
	default:
		h.fail(w, r, ErrShareBusy)
		return
	}
	var body []byte
	release := func() {}
	v, doc, done, err := h.document(r.Context(), hash, sub)
	if done != nil {
		release = done
	}
	var he *httpx.Error
	if sub == nil && h.other != nil && errors.As(err, &he) && he.Code == ErrShareNotFound().Code {
		body, err = h.otherBody(r.Context(), hash)
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	defer release()
	// A reader that does not take the answer loses it. Lifted again after, for
	// the next request on this connection; an error here only means the writer
	// has no deadlines (tests).
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Now().Add(ShareWriteTimeout))
	var sent bool
	if body != nil {
		sent = writeJSONBytes(w, body)
	} else {
		sent = writeShared(w, v, doc)
	}
	if sent && !errors.Is(rc.Flush(), os.ErrDeadlineExceeded) {
		_ = rc.SetWriteDeadline(time.Time{})
	}
}

// WriteShareBusy sets Retry-After when err says the public routes are full.
func WriteShareBusy(w http.ResponseWriter, err error) {
	if errors.Is(err, ErrShareBusy) {
		w.Header().Set("Retry-After", strconv.Itoa(int(shareRenderWait/time.Second)))
	}
}

func (h *ShareHandlers) fail(w http.ResponseWriter, r *http.Request, err error) {
	WriteShareBusy(w, err)
	if r.Context().Err() == nil { // else the reader has gone
		h.mut.WriteError(w, r, err)
	}
}

func writeJSONBytes(w http.ResponseWriter, parts ...[]byte) bool {
	n := 0
	for _, p := range parts {
		n += len(p)
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(n))
	w.WriteHeader(http.StatusOK)
	for _, p := range parts {
		if _, err := w.Write(p); err != nil {
			return false
		}
	}
	return true
}

// writeShared writes the answer around the document without copying it: the
// bytes are the cache's own, so many readers of a large page cost little. It
// reports whether all of it was written.
func writeShared(w http.ResponseWriter, v sharedView, doc []byte) bool {
	title, _ := json.Marshal(v.title)
	head := append(append([]byte(`{"title":`), title...), `,"content":`...)
	var tail []byte
	if v.subs != nil {
		subs, _ := json.Marshal(v.subs)
		tail = append(append(tail, `,"subpages":`...), subs...)
	}
	tail = append(tail, "}\n"...)
	if doc == nil {
		doc = []byte("null")
	}
	return writeJSONBytes(w, head, doc, tail)
}
