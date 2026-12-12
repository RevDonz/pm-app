package pages

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/projects"
	"pmapp/internal/richtext"
)

const (
	// MaxStateBytes bounds a page's Yjs state (G22).
	MaxStateBytes = 2 << 20
	// ContentEventInterval: content saves emit page.updated at most once per
	// page in this interval (G69).
	ContentEventInterval = 60 * time.Second
	// RevisionInterval: a save keeps the old document as a revision when the
	// newest revision is older than this (§5.6.1).
	RevisionInterval = time.Hour
	// unknownMember is the name shown for a mention of anyone who cannot view
	// the project (the same text the web renders).
	unknownMember = "Anggota tidak dikenal"
	// storeTimeouts bound every lock wait (G68: 503 page_busy, well inside
	// collab's 10 s client timeout) and every statement of a store, so that a
	// store whose request is gone cannot keep the project locked.
	storeTimeouts = "SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '5s'"
)

// StoreRequest is the body of POST /internal/collab/store.
type StoreRequest struct {
	PageID uuid.UUID `json:"page_id"`
	// BaseRev is the content_rev the state was built on; it must equal the
	// page's current one.
	BaseRev int64 `json:"base_rev"`
	// StateB64 is the full Yjs state, standard base64 with padding (P6).
	StateB64 string `json:"state_b64"`
	// Content is the ProseMirror JSON of that state, not yet normalised.
	Content      json.RawMessage `json:"content"`
	EditorIDs    []uuid.UUID     `json:"editor_ids"`
	LastEditorID *uuid.UUID      `json:"last_editor_id"`
}

// StoreResult is the 200 answer: the page's content_rev now, and whether a
// page.updated event was emitted.
type StoreResult struct {
	ContentRev int64 `json:"content_rev"`
	Emitted    bool  `json:"emitted"`
}

// StaleError is 409 stale_store: BaseRev is not the page's content_rev.
// State (nil: never saved) is the current one, for the caller to merge.
type StaleError struct {
	ContentRev int64
	State      []byte
}

func (e *StaleError) Error() string {
	return fmt.Sprintf("stale_store: content_rev is %d", e.ContentRev)
}

// MentionContext is what a save tells the mention notifier (§5.6.6). Old
// (nil on the first save) and New are normalised documents; ContentText is
// New's stored text; Actor holds a validated write grant (G25).
type MentionContext struct {
	PageID, ProjectID     uuid.UUID
	ProjectKey, PageTitle string
	Old, New              json.RawMessage
	ContentText           string
	Actor                 uuid.UUID
}

// MentionFunc notifies newly mentioned users inside the store's
// transaction, after the page row is updated; an error rolls the save back.
// The ids in the documents are whatever an editor wrote: the function must
// notify only users who can view the project.
type MentionFunc func(ctx context.Context, tx pgx.Tx, m MentionContext) error

// StoreDeps are Store's collaborators; the zero value works.
type StoreDeps struct {
	Dispatcher *events.Dispatcher // woken after a commit that emitted
	Mentions   MentionFunc        // nil: no mention notifications
	Now        func() time.Time   // nil: time.Now
}

func (d StoreDeps) now() time.Time {
	if d.Now == nil {
		return time.Now()
	}
	return d.Now()
}

func errPageBusy() *httpx.Error {
	return &httpx.Error{Status: http.StatusServiceUnavailable, Code: "page_busy", Message: "Halaman sedang dipakai proses lain. Coba lagi."}
}

func errPageTooLarge() *httpx.Error {
	return &httpx.Error{Status: http.StatusRequestEntityTooLarge, Code: "page_too_large", Message: "Isi halaman melebihi 2 MB."}
}

func errInvalidContent() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_content", Message: "Isi halaman tidak valid."}
}

// Store saves a page's content from collab in one transaction (§5.6.4, G68),
// in this order: the project lock (no archive gate, G24), then the page row
// (404 page_not_found, 410 page_deleted); an authorised live write grant
// (403 no_grant); base_rev equal to content_rev (else *StaleError); the same
// state as stored is a no-op; size (413 page_too_large) and content (422
// invalid_content); the revision of the old document; the save; mentions;
// the coalesced page.updated event. A lock not obtained within 3 s or a
// statement over 5 s is 503 page_busy; a data error of Postgres is 422.
//
// editor_ids and last_editor_id count only for users with such a grant: the
// others are dropped, and without a validated last editor
// content_updated_by keeps its value (P20), the event has no actor and no
// mention is notified (G25).
func Store(ctx context.Context, pool *pgxpool.Pool, req StoreRequest, d StoreDeps) (StoreResult, error) {
	in := prepare(req) // outside the transaction: no lock is held meanwhile
	var res StoreResult
	err := db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, storeTimeouts); err != nil {
			return err
		}
		var err error
		res, err = store(ctx, tx, req, in, d)
		return err
	})
	if err != nil {
		return StoreResult{}, storeError(err)
	}
	return res, nil
}

// storeError maps what Postgres raised (§5.6.4): lock_not_available and
// query_canceled (the statement timeout) are 503 page_busy; data exceptions
// (class 22) and program_limit_exceeded are 422 invalid_content. Anything
// else is returned as it is.
func storeError(err error) error {
	var pg *pgconn.PgError
	if !errors.As(err, &pg) {
		return err
	}
	switch {
	case pg.Code == "55P03", pg.Code == "57014":
		return errPageBusy()
	case strings.HasPrefix(pg.Code, "22"), pg.Code == "54000":
		return errInvalidContent()
	}
	return err
}

// prepared is the part of a save that needs no database. err is the
// validation result, which Store reports only after the grant and base_rev
// checks.
type prepared struct {
	state   []byte
	sum     [sha256.Size]byte
	content json.RawMessage
	// text is content's text where a mention is "@" + NUL + id + NUL;
	// mentions are those ids. The normaliser removes NUL from the document,
	// so text typed by a user never reads as a mention.
	text     string
	mentions []uuid.UUID
	err      error
}

func prepare(req StoreRequest) prepared {
	var p prepared
	state, err := base64.StdEncoding.DecodeString(req.StateB64)
	switch {
	case err != nil, len(state) == 0: // a Yjs update is never empty
		p.err = errInvalidContent()
		return p
	case len(state) > MaxStateBytes, len(req.Content) > richtext.MaxPageDocBytes:
		p.err = errPageTooLarge()
		return p
	}
	p.state, p.sum = state, sha256.Sum256(state)
	if p.content, err = richtext.NormalizePageDoc(req.Content); err != nil {
		p.err = errInvalidContent()
		return p
	}
	seen := map[uuid.UUID]bool{}
	p.text = richtext.PlainTextWith(p.content, func(id uuid.UUID) string {
		if !seen[id] {
			seen[id] = true
			p.mentions = append(p.mentions, id)
		}
		return "\x00" + id.String() + "\x00"
	})
	return p
}

// store runs the steps of Store inside its transaction.
func store(ctx context.Context, tx pgx.Tx, req StoreRequest, in prepared, d StoreDeps) (StoreResult, error) {
	q := dbq.New(tx)
	page, err := lockForStore(ctx, q, req.PageID)
	if err != nil {
		return StoreResult{}, err
	}
	writers, err := q.ListAuthorisedPageWriters(ctx, page.ID)
	if err != nil {
		return StoreResult{}, fmt.Errorf("pages: writers: %w", err)
	}
	if len(writers) == 0 {
		return StoreResult{}, errNoGrant()
	}
	if page.ContentRev != req.BaseRev {
		cur, err := q.GetPageState(ctx, page.ID)
		if err != nil {
			return StoreResult{}, fmt.Errorf("pages: current state: %w", err)
		}
		return StoreResult{}, &StaleError{ContentRev: cur.ContentRev, State: cur.YdocState}
	}
	if in.state != nil && bytes.Equal(in.sum[:], page.ContentSha256) {
		return StoreResult{ContentRev: page.ContentRev}, nil
	}
	if in.err != nil {
		return StoreResult{}, in.err
	}
	names, err := mentionNames(ctx, q, page.ProjectID, in.mentions)
	if err != nil {
		return StoreResult{}, err
	}
	text := richtext.TruncateUTF8(fillMentions(in.text, names), richtext.MaxPageTextBytes)
	now := d.now() // after the lock waits, so successive saves keep their order

	revised, err := keepRevision(ctx, q, page, len(text), now)
	if err != nil {
		return StoreResult{}, err
	}
	var last *uuid.UUID
	if req.LastEditorID != nil && slices.Contains(writers, *req.LastEditorID) {
		last = req.LastEditorID
	}
	editors := []uuid.UUID{}
	if !revised {
		editors = append(editors, page.EditorsSinceRevision...)
	}
	for _, id := range req.EditorIDs {
		if slices.Contains(writers, id) && !slices.Contains(editors, id) {
			editors = append(editors, id)
		}
	}
	notify := d.Mentions != nil && last != nil && len(in.mentions) > 0
	var old []byte
	if notify {
		if old, err = q.GetPageContent(ctx, page.ID); err != nil {
			return StoreResult{}, fmt.Errorf("pages: old content: %w", err)
		}
	}
	row, err := q.UpdatePageContent(ctx, dbq.UpdatePageContentParams{
		ID: page.ID, BaseRev: req.BaseRev, YdocState: in.state, ContentSha256: in.sum[:], Content: in.content, ContentText: text,
		Editors: editors, LastEditorID: last, Now: pgtype.Timestamptz{Time: now, Valid: true},
	})
	if err != nil {
		return StoreResult{}, fmt.Errorf("pages: save content: %w", err)
	}
	m := toMeta(row)
	if notify {
		if err := d.Mentions(ctx, tx, MentionContext{
			PageID: page.ID, ProjectID: page.ProjectID, ProjectKey: page.ProjectKey, PageTitle: page.Title,
			Old: old, New: in.content, ContentText: text, Actor: *last,
		}); err != nil {
			return StoreResult{}, fmt.Errorf("pages: mentions: %w", err)
		}
	}
	due, err := contentEventDue(ctx, q, page, now)
	if err != nil {
		return StoreResult{}, err
	}
	if due {
		payload, err := json.Marshal(UpdatedPayload{Meta: m, Fields: []string{FieldContent}})
		if err != nil {
			return StoreResult{}, err
		}
		if _, err := events.EmitAndNotify(ctx, tx, d.Dispatcher, events.Event{
			ProjectID: m.ProjectID, Type: events.PageUpdated, EntityID: m.ID, Version: m.Version, ActorUserID: last, Payload: payload,
		}); err != nil {
			return StoreResult{}, err
		}
	}
	return StoreResult{ContentRev: m.ContentRev, Emitted: due}, nil
}

// lockForStore takes the project lock, then the page row (the lock order of
// every page write). project_id never changes, so reading it first is safe.
// 404 when the page never existed or was purged (or its project is gone),
// 410 when it is in the trash.
func lockForStore(ctx context.Context, q *dbq.Queries, id uuid.UUID) (dbq.LockPageForStoreRow, error) {
	var page dbq.LockPageForStoreRow
	pid, err := q.GetPageProjectIDAny(ctx, id)
	if err == nil {
		_, err = q.LockProject(ctx, pid)
	}
	if err == nil {
		page, err = q.LockPageForStore(ctx, id)
	}
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return page, ErrPageNotFound()
	case err != nil:
		return page, fmt.Errorf("pages: lock for store: %w", err)
	case page.Deleted:
		return page, errPageDeleted()
	}
	return page, nil
}

// mentionNames are the current names of the mentioned users who can view the
// project; nobody else's name may reach content_text, search or an email.
// Ids of no user are dropped first, so the per-user visibility check runs at
// most once per existing user however many ids a document holds.
func mentionNames(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, ids []uuid.UUID) (map[uuid.UUID]string, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	users, err := q.ListUserNames(ctx, ids)
	if err != nil {
		return nil, fmt.Errorf("pages: mention names: %w", err)
	}
	names := make(map[uuid.UUID]string, len(users))
	known := make([]uuid.UUID, 0, len(users))
	for _, u := range users {
		names[u.ID] = u.Name
		known = append(known, u.ID)
	}
	viewers, err := projects.ViewersAmong(ctx, q, projectID, known)
	if err != nil {
		return nil, fmt.Errorf("pages: mention viewers: %w", err)
	}
	out := make(map[uuid.UUID]string, len(viewers))
	for _, id := range viewers {
		out[id] = names[id]
	}
	return out, nil
}

// fillMentions replaces the placeholders of prepared.text with names
// (unknownMember for an id without one). It stops once the text is past the
// stored maximum.
func fillMentions(text string, names map[uuid.UUID]string) string {
	parts := strings.Split(text, "\x00") // text, id, text, id, ..., text
	if len(parts) == 1 {
		return text
	}
	var b strings.Builder
	for i, part := range parts {
		if b.Len() > richtext.MaxPageTextBytes {
			break
		}
		if i%2 == 1 {
			name := unknownMember
			if id, err := uuid.Parse(part); err == nil && names[id] != "" {
				name = names[id]
			}
			part = name
		}
		b.WriteString(part)
	}
	return b.String()
}

// keepRevision copies the document about to be replaced as a revision when
// the newest one is older than RevisionInterval, or when the save cuts
// content_text (newLen bytes) by more than half (§5.6.1). A page without any
// revision counts from its creation; one never saved has nothing to keep.
// It reports whether it did.
func keepRevision(ctx context.Context, q *dbq.Queries, page dbq.LockPageForStoreRow, newLen int, now time.Time) (bool, error) {
	if !page.HasContent {
		return false, nil
	}
	if newLen*2 >= int(page.TextBytes) {
		last, err := q.LastPageRevisionAt(ctx, page.ID)
		if errors.Is(err, pgx.ErrNoRows) {
			last = page.CreatedAt
		} else if err != nil {
			return false, fmt.Errorf("pages: last revision: %w", err)
		}
		if now.Sub(last.Time) <= RevisionInterval {
			return false, nil
		}
	}
	id, err := uuid.NewV7()
	if err != nil {
		return false, err
	}
	if err := q.InsertPageRevision(ctx, dbq.InsertPageRevisionParams{ID: id, PageID: page.ID}); err != nil {
		return false, fmt.Errorf("pages: revision: %w", err)
	}
	return true, nil
}

// contentEventDue reports whether this save emits page.updated: at most one
// content event per ContentEventInterval and page (G69). When the previous
// save is that old no event can be younger. Otherwise the last event's own
// save time decides, not the previous save: while someone types without a
// pause every save follows another within seconds, and readers must still
// hear of it once a minute.
func contentEventDue(ctx context.Context, q *dbq.Queries, page dbq.LockPageForStoreRow, now time.Time) (bool, error) {
	if !page.ContentUpdatedAt.Valid || now.Sub(page.ContentUpdatedAt.Time) >= ContentEventInterval {
		return true, nil
	}
	last, err := q.LastPageContentEventAt(ctx, dbq.LastPageContentEventAtParams{ProjectID: page.ProjectID, PageID: page.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		return true, nil
	}
	if err != nil {
		return false, fmt.Errorf("pages: last content event: %w", err)
	}
	return now.Sub(last.Time) >= ContentEventInterval, nil
}
