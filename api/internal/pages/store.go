package pages

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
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
	// last hourly revision was taken longer ago than this (§5.6.1).
	RevisionInterval = 10 * time.Minute
	// ShrinkRevisionInterval: a save that cuts the text by more than half
	// keeps the old document too, but at most once per page in this interval.
	ShrinkRevisionInterval = 5 * time.Minute
	// MaxShrinkRevisions of a page's MaxRevisionsPerPage are for shrink
	// revisions, the rest for hourly ones: each kind is pruned on its own, so
	// cutting and restoring a text over and over never evicts the hourly
	// history.
	MaxShrinkRevisions = 50
	// unknownMember is the name shown for a mention of anyone who cannot view
	// the project (the same text the web renders).
	unknownMember = "Anggota tidak dikenal"
	// storeTimeouts bound every lock wait (G68: 503 page_busy) and every
	// statement of a store, so that a store whose request is gone cannot keep
	// the page or the project locked.
	storeTimeouts = "SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '5s'"
	// mentionTimeouts are the store's limits from the mention hook on: it must
	// never use up the time of the save it belongs to.
	mentionTimeouts = "SET LOCAL lock_timeout = '1s'; SET LOCAL statement_timeout = '2s'"
	// parseSlotWait bounds the wait for a parse slot (503 busy).
	parseSlotWait = 3 * time.Second
)

// storeDeadline bounds a whole Store, its waits for a parse slot and a pool
// connection included. With the 2 s a request may wait for its in-flight slot
// (server.NewInternal) it ends inside collab's 10 s client timeout, so collab
// hears the answer.
var storeDeadline = 7500 * time.Millisecond

// parseSlots: at most two documents are parsed at once in the process. A
// crafted 2 MiB document takes some 100 MiB while it is parsed; a store's
// other memory is bounded by its body and the in-flight slots. Waiting holds
// no database connection.
var parseSlots = make(chan struct{}, 2)

// parsePage is richtext.ParsePageDoc; tests replace it to count and to block.
var parsePage = richtext.ParsePageDoc

// errNeedsProject: the save emits an event or keeps a revision and runs
// without the project lock; Store starts it again with that lock.
var errNeedsProject = errors.New("pages: store needs the project lock")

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

// MentionContext is what a save tells the mention notifier (§5.6.6). Added
// are the ids the new document mentions and the old one did not, in document
// order (never empty); ContentText is the new stored text. Actor is the last
// editor of the save, with a validated write grant (G25); OnlyEditor says
// that nobody else edited since the previous save, so it was Actor who typed
// the mentions. Editors are the save's editors with a validated write grant,
// Actor among them. Now is the time of the save.
type MentionContext struct {
	PageID, ProjectID     uuid.UUID
	ProjectKey, PageTitle string
	Added                 []uuid.UUID
	ContentText           string
	Actor                 uuid.UUID
	OnlyEditor            bool
	Editors               []uuid.UUID
	Now                   time.Time
}

// MentionFunc notifies newly mentioned users inside the store's
// transaction, after the page row is updated. It runs in a savepoint: an
// error undoes what it wrote, is logged, and the save goes on (the text
// matters more; those mentions are then not notified, because the next save
// no longer sees them as new).
// The ids in the documents are whatever an editor wrote: the function must
// notify only users who can view the project. It holds the page lock and not
// always the project lock: it must never lock the project row (nor emit an
// event, which does).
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

func errStoreBusy() *httpx.Error {
	return &httpx.Error{Status: http.StatusServiceUnavailable, Code: "busy", Message: "Server internal sedang sibuk."}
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

// Store saves a page's content from collab (§5.6.4, G68). It refuses, in
// this order: 404 page_not_found, 410 page_deleted; no authorised live write
// grant (403 no_grant); base_rev not equal to content_rev (*StaleError);
// the state already stored is a no-op (200); size (413 page_too_large) and
// content (422 invalid_content). Then it keeps a revision of the old
// document when one is due, saves, hands new mentions to d.Mentions and
// emits the coalesced page.updated event.
//
// The refusals up to the no-op are decided twice: first without a lock, so
// that a hopeless store never gets its document parsed, then under the page
// lock, which is the authority. Parsing happens in between, in one of two
// process-wide slots (503 busy after parseSlotWait) and with no lock and no
// connection held.
//
// Most saves lock only the page row, so typing never waits for the project.
// Only an event or a revision needs the project lock, and that is taken
// before the page lock like everywhere else: a save that finds one due while
// it holds only the page rolls back and starts once more with the project
// lock. There is no archive gate (G24).
//
// A lock not obtained within 3 s, a statement over 5 s or the whole store
// over storeDeadline is 503 page_busy; a data error of Postgres is 422.
//
// editor_ids and last_editor_id count only for users with such a grant: the
// others are dropped, and without a validated last editor
// content_updated_by keeps its value (P20), the event has no actor and no
// mention is notified (G25).
func Store(ctx context.Context, pool *pgxpool.Pool, req StoreRequest, d StoreDeps) (StoreResult, error) {
	sctx, cancel := context.WithTimeout(ctx, storeDeadline)
	defer cancel()
	res, err := storePage(sctx, pool, req, d)
	if err == nil {
		return res, nil
	}
	err = storeError(err)
	var he *httpx.Error
	var stale *StaleError
	if !errors.As(err, &he) && !errors.As(err, &stale) && sctx.Err() != nil && ctx.Err() == nil {
		err = errPageBusy() // storeDeadline passed; the caller still listens
	}
	return StoreResult{}, err
}

func storePage(ctx context.Context, pool *pgxpool.Pool, req StoreRequest, d StoreDeps) (StoreResult, error) {
	in := decodeState(req)
	q := dbq.New(pool)
	row, err := q.GetPageForStore(ctx, req.PageID)
	page := dbq.LockPageForStoreRow(row)
	chk, err := checkStore(ctx, q, page, err, req, in)
	if err != nil || chk.unchanged {
		return StoreResult{ContentRev: page.ContentRev}, err
	}
	if in.err != nil {
		return StoreResult{}, in.err
	}
	if err := in.parse(ctx, req.Content); err != nil {
		return StoreResult{}, err
	}
	if d.Mentions != nil && len(in.mentions) > 0 && req.LastEditorID != nil && slices.Contains(chk.writers, *req.LastEditorID) {
		if in.added, err = newMentions(ctx, q, page.ID, req.BaseRev, in.mentions); err != nil {
			if ctx.Err() != nil {
				return StoreResult{}, err
			}
			slog.Error("pages: reading the old mentions failed, the save goes on without notifications", "page_id", page.ID, "err", err)
		}
	}
	withProject := eventDue(page, d.now())
	for {
		var res StoreResult
		err := db.WithTx(ctx, pool, func(ctx context.Context, tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, storeTimeouts); err != nil {
				return err
			}
			if withProject {
				// project_id never changes. No row: the project is gone, and
				// its pages with it.
				if _, err := dbq.New(tx).LockProject(ctx, page.ProjectID); errors.Is(err, pgx.ErrNoRows) {
					return ErrPageNotFound()
				} else if err != nil {
					return fmt.Errorf("pages: lock project: %w", err)
				}
			}
			var err error
			res, err = store(ctx, tx, req, in, d, withProject)
			return err
		})
		if errors.Is(err, errNeedsProject) && !withProject {
			withProject = true
			continue
		}
		return res, err
	}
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

// prepared is the part of a save that needs no database: the decoded state,
// then (parse) the normalised document. err is what decodeState found wrong,
// reported only after the grant and base_rev checks.
type prepared struct {
	state   []byte
	sum     [sha256.Size]byte
	err     error
	content json.RawMessage
	// text is content's text where a mention is "@" + NUL + id + NUL;
	// mentions are those ids. The normaliser removes NUL from the document,
	// so text typed by a user never reads as a mention.
	text     string
	mentions []uuid.UUID
	// added are the mentions the document being replaced does not have; only
	// filled when somebody is to be notified of them.
	added []uuid.UUID
}

// decodeState decodes and bounds what is cheap to check.
func decodeState(req StoreRequest) *prepared {
	p := &prepared{}
	state, err := base64.StdEncoding.DecodeString(req.StateB64)
	switch {
	case err != nil, len(state) == 0: // a Yjs update is never empty
		p.err = errInvalidContent()
	case len(state) > MaxStateBytes, len(req.Content) > richtext.MaxPageDocBytes:
		p.err = errPageTooLarge()
	default:
		p.state, p.sum = state, sha256.Sum256(state)
	}
	return p
}

// parse normalises the document and takes its text, in a parse slot.
func (p *prepared) parse(ctx context.Context, content json.RawMessage) error {
	t := time.NewTimer(parseSlotWait)
	defer t.Stop()
	select {
	case parseSlots <- struct{}{}:
	case <-t.C:
		return errStoreBusy()
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-parseSlots }()
	doc, err := parsePage(content)
	switch {
	case errors.Is(err, richtext.ErrPageDocTooLarge):
		return errPageTooLarge()
	case err != nil:
		return errInvalidContent()
	}
	p.content = doc.JSON
	seen := map[uuid.UUID]bool{}
	p.text = doc.Text(func(id uuid.UUID) string {
		if !seen[id] {
			seen[id] = true
			p.mentions = append(p.mentions, id)
		}
		return "\x00" + id.String() + "\x00"
	})
	return nil
}

// checked is the outcome of checkStore: the authorised writers, or that the
// page already has this state.
type checked struct {
	writers   []uuid.UUID
	unchanged bool
}

// checkStore runs the checks that need only the page's metadata, in Store's
// order. rowErr is the error of reading page. Under the page lock its answer
// is final; without it, it holds for the moment of the read.
func checkStore(ctx context.Context, q *dbq.Queries, page dbq.LockPageForStoreRow, rowErr error, req StoreRequest, in *prepared) (checked, error) {
	switch {
	case errors.Is(rowErr, pgx.ErrNoRows):
		return checked{}, ErrPageNotFound()
	case rowErr != nil:
		return checked{}, fmt.Errorf("pages: page for store: %w", rowErr)
	case page.Deleted:
		return checked{}, errPageDeleted()
	}
	writers, err := q.ListAuthorisedPageWriters(ctx, page.ID)
	if err != nil {
		return checked{}, fmt.Errorf("pages: writers: %w", err)
	}
	if len(writers) == 0 {
		return checked{}, errNoGrant()
	}
	if page.ContentRev != req.BaseRev {
		cur, err := q.GetPageState(ctx, page.ID)
		switch {
		case errors.Is(err, pgx.ErrNoRows): // deleted since the unlocked read
			return checked{}, errPageDeleted()
		case err != nil:
			return checked{}, fmt.Errorf("pages: current state: %w", err)
		}
		return checked{}, &StaleError{ContentRev: cur.ContentRev, State: cur.YdocState}
	}
	return checked{writers: writers, unchanged: in.state != nil && bytes.Equal(in.sum[:], page.ContentSha256)}, nil
}

// store is the locked part of Store. hasProject says that the transaction
// holds the project lock; without it, it returns errNeedsProject before
// writing anything when an event or a revision is due.
func store(ctx context.Context, tx pgx.Tx, req StoreRequest, in *prepared, d StoreDeps, hasProject bool) (StoreResult, error) {
	q := dbq.New(tx)
	page, err := q.LockPageForStore(ctx, req.PageID)
	chk, err := checkStore(ctx, q, page, err, req, in)
	if err != nil || chk.unchanged {
		return StoreResult{ContentRev: page.ContentRev}, err
	}
	writers := chk.writers
	names, err := mentionNames(ctx, q, page.ProjectID, in.mentions)
	if err != nil {
		return StoreResult{}, err
	}
	text := richtext.TruncateUTF8(fillMentions(in.text, names), richtext.MaxPageTextBytes)
	now := d.now() // after the lock waits, so successive saves keep their order
	emits := eventDue(page, now)
	rev := revisionDue(page, len(text), now)
	if (emits || rev != noRevision) && !hasProject {
		return StoreResult{}, errNeedsProject
	}
	if rev != noRevision {
		if err := keepRevision(ctx, q, page.ID, rev); err != nil {
			return StoreResult{}, err
		}
	}
	var last *uuid.UUID
	if req.LastEditorID != nil && slices.Contains(writers, *req.LastEditorID) {
		last = req.LastEditorID
	}
	editors := []uuid.UUID{}
	if rev == noRevision {
		editors = append(editors, page.EditorsSinceRevision...)
	}
	for _, id := range req.EditorIDs {
		if slices.Contains(writers, id) && !slices.Contains(editors, id) {
			editors = append(editors, id)
		}
	}
	row, err := q.UpdatePageContent(ctx, dbq.UpdatePageContentParams{
		ID: page.ID, BaseRev: req.BaseRev, YdocState: in.state, ContentSha256: in.sum[:], Content: in.content, ContentText: text,
		Editors: editors, LastEditorID: last, Now: pgtype.Timestamptz{Time: now, Valid: true},
		Emits: emits, Hourly: rev == hourlyRevision, Shrinks: rev == shrinkRevision,
	})
	if err != nil {
		return StoreResult{}, fmt.Errorf("pages: save content: %w", err)
	}
	m := toMeta(row)
	if last != nil && len(in.added) > 0 {
		typists := []uuid.UUID{*last}
		for _, id := range req.EditorIDs {
			if slices.Contains(writers, id) && !slices.Contains(typists, id) {
				typists = append(typists, id)
			}
		}
		only := len(req.EditorIDs) > 0 && !slices.ContainsFunc(req.EditorIDs, func(id uuid.UUID) bool { return id != *last })
		err := db.WithSavepoint(ctx, tx, func(ctx context.Context, tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, mentionTimeouts); err != nil {
				return err
			}
			return d.Mentions(ctx, tx, MentionContext{
				PageID: page.ID, ProjectID: page.ProjectID, ProjectKey: page.ProjectKey, PageTitle: page.Title,
				Added: in.added, ContentText: text, Actor: *last, OnlyEditor: only, Editors: typists, Now: now,
			})
		})
		if err != nil {
			if ctx.Err() != nil {
				return StoreResult{}, err
			}
			slog.Error("pages: mention notifications failed, the save goes on without them", "page_id", page.ID, "err", err)
		}
	}
	if emits {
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
	return StoreResult{ContentRev: m.ContentRev, Emitted: emits}, nil
}

// newMentions returns the ids of mentions that the page's document at rev
// baseRev does not mention. It reads that document before any lock is taken:
// the save only happens if the page is still at baseRev, so it is the
// document the save replaces. Postgres walks the jsonb; Go never holds it.
func newMentions(ctx context.Context, q *dbq.Queries, pageID uuid.UUID, baseRev int64, mentions []uuid.UUID) ([]uuid.UUID, error) {
	old, err := q.ListPageMentionIDs(ctx, dbq.ListPageMentionIDsParams{PageID: pageID, ContentRev: baseRev})
	if err != nil {
		return nil, fmt.Errorf("pages: old mentions: %w", err)
	}
	before := make(map[string]bool, len(old))
	for _, id := range old {
		before[id] = true
	}
	var added []uuid.UUID
	for _, id := range mentions {
		if !before[id.String()] {
			added = append(added, id)
		}
	}
	return added, nil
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

type revisionKind int

const (
	noRevision revisionKind = iota
	hourlyRevision
	shrinkRevision
)

// revisionDue says whether this save first copies the document it replaces
// (§5.6.1): hourly when the last hourly revision was taken more than
// RevisionInterval ago (a page without one counts from its creation), else as
// a shrink revision when the save cuts content_text (to newLen bytes) by more
// than half and the last of those was taken ShrinkRevisionInterval ago. A
// page never saved has nothing to keep.
//
// What counts is when a revision was taken, not its created_at: the first
// save of a day keeps yesterday's last document, dated yesterday, and the
// next hourly one is due an hour after that save.
func revisionDue(page dbq.LockPageForStoreRow, newLen int, now time.Time) revisionKind {
	if !page.HasContent {
		return noRevision
	}
	last := page.LastHourlyRevisionAt
	if !last.Valid {
		last = page.CreatedAt
	}
	if now.Sub(last.Time) > RevisionInterval {
		return hourlyRevision
	}
	if newLen*2 < int(page.TextBytes) && (!page.LastShrinkRevisionAt.Valid || now.Sub(page.LastShrinkRevisionAt.Time) >= ShrinkRevisionInterval) {
		return shrinkRevision
	}
	return noRevision
}

// keepRevision copies the page's document and prunes the revisions of the
// same kind over their quota.
func keepRevision(ctx context.Context, q *dbq.Queries, pageID uuid.UUID, kind revisionKind) error {
	id, err := uuid.NewV7()
	if err != nil {
		return err
	}
	if err := q.InsertPageRevision(ctx, dbq.InsertPageRevisionParams{ID: id, PageID: pageID, Shrink: kind == shrinkRevision}); err != nil {
		return fmt.Errorf("pages: revision: %w", err)
	}
	if kind == shrinkRevision {
		err = q.ThinShrinkRevisions(ctx, dbq.ThinShrinkRevisionsParams{PageID: pageID, Keep: MaxShrinkRevisions})
	} else {
		err = q.PruneHourlyRevisions(ctx, dbq.PruneHourlyRevisionsParams{PageID: pageID, Keep: MaxRevisionsPerPage - MaxShrinkRevisions})
	}
	if err != nil {
		return fmt.Errorf("pages: prune revisions: %w", err)
	}
	return nil
}

// eventDue reports whether a save at now emits page.updated: at most one
// content event per ContentEventInterval and page (G69). The time of the
// last event decides, not of the last save: while someone types without a
// pause every save follows another within seconds, and readers must still
// hear of it once a minute.
func eventDue(page dbq.LockPageForStoreRow, now time.Time) bool {
	return !page.LastContentEventAt.Valid || now.Sub(page.LastContentEventAt.Time) >= ContentEventInterval
}
