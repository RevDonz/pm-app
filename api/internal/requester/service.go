// Package requester serves the public requester API (spec §6.3, §8.3): the
// page behind the emailed link /r/{token} and its confirm, reject and reply
// actions. There is no session: the link token, of which only the hash is
// stored, is the credential.
//
// Link scanners GET every link and people double-click, so a GET never writes
// and a repeated confirm or reject returns the current state instead of a
// second transition, comment or email.
//
// Confirm, reject and reply keep working in an archived project and on an
// archived item (spec §5.3 rulings): the requester is never trapped by an
// internal decision. They lock through workflow, never mutation.RequireWrite,
// so neither 409 project_archived nor the member-only item gates apply; a
// reply may land as a comment in an archived project.
package requester

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/comments"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/notify"
	"pmapp/internal/projects"
	"pmapp/internal/token"
	"pmapp/internal/workflow"
)

const (
	maxCommentRunes = 5000
	excerptRunes    = 200 // same as member comments
	// memberAuthor stands in for every staff name on the public page.
	memberAuthor = "Tim developer"
	// fallbackLabel names a requester who has an email but no name.
	fallbackLabel = "Pemohon"

	catDone      = "done"
	catCancelled = "cancelled"
	catUnstarted = "unstarted"
)

// errLinkInvalid is the single answer for an unknown, malformed, revoked or
// reassigned link and for a deleted item, so none of them can be told apart.
var errLinkInvalid = &httpx.Error{Status: http.StatusNotFound, Code: "link_invalid", Message: "Tautan tidak berlaku"}

func errItemClosed() *httpx.Error {
	return &httpx.Error{Status: http.StatusConflict, Code: "item_closed", Message: "Permintaan ini sudah ditutup"}
}

// View is the public page body. It carries no description, internal comment,
// email, staff name or id other than the confirmation id.
type View struct {
	AppName        string        `json:"app_name"`
	Key            string        `json:"key"`
	Title          string        `json:"title"`
	StatusCategory string        `json:"status_category"`
	Note           *string       `json:"note"`
	Confirmation   *Confirmation `json:"confirmation"`
	Thread         []ThreadEntry `json:"thread"`
	CanReply       bool          `json:"can_reply"`
}

// Confirmation is the item's latest confirmation round. Every requester must
// confirm: Confirmed of Total have (counts only, never who), YouConfirmed
// says this link's person is one of them. Any rejection ends the round.
type Confirmation struct {
	ID     uuid.UUID `json:"id"`
	Status string    `json:"status"`
	// ExpiresAt is when an unanswered round closes the item on its own.
	ExpiresAt    time.Time `json:"expires_at"`
	Confirmed    int       `json:"confirmed"`
	Total        int       `json:"total"`
	YouConfirmed bool      `json:"you_confirmed"`
}

// ThreadEntry is a requester comment or a member comment sent to the
// requesters: the one conversation all of them see. Mine marks this link's
// own comments.
type ThreadEntry struct {
	Kind       string    `json:"kind"`
	Mine       bool      `json:"mine"`
	AuthorName string    `json:"author_name"`
	BodyText   string    `json:"body_text"`
	CreatedAt  time.Time `json:"created_at"`
}

// Service implements the requester actions. Every method runs inside the
// caller's transaction; the caller wakes the dispatcher on commit.
type Service struct {
	wf      *workflow.Service
	notify  *notify.Service // may be nil: requester_replied notifications are skipped
	appName string
}

func NewService(wf *workflow.Service, n *notify.Service, appName string) *Service {
	return &Service{wf: wf, notify: n, appName: appName}
}

// tokenHash returns the hash to look the link up by, or false when raw does not
// have the shape token.New produces (32 bytes, unpadded base64url). A malformed
// token never reaches the database.
func tokenHash(raw string) ([]byte, bool) {
	if len(raw) != 43 {
		return nil, false
	}
	if b, err := base64.RawURLEncoding.DecodeString(raw); err != nil || len(b) != 32 {
		return nil, false
	}
	return token.Hash(raw), true
}

// Messages for an empty comment.
const (
	msgRejectRequired = "Tulis apa yang belum sesuai"
	msgReplyRequired  = "Tulis balasan Anda dulu"
)

// checkComment trims a reject or reply comment and enforces 1..5000
// characters with no control characters other than \n, \r and \t (NUL would
// also fail in Postgres). requiredMsg is the message for an empty comment.
func checkComment(c *string, requiredMsg string) (string, *httpx.Error) {
	var text string
	if c != nil {
		text = strings.TrimSpace(*c)
	}
	if text == "" {
		return "", &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "comment_required", Message: requiredMsg}
	}
	// The untrimmed input: TrimSpace would hide a trailing U+0085 or \v.
	if strings.ContainsFunc(*c, func(r rune) bool { return unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t' }) {
		return "", &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "invalid_comment", Message: "Komentar berisi karakter yang tidak valid"}
	}
	if utf8.RuneCountInString(text) > maxCommentRunes {
		return "", &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "comment_too_long", Message: "Komentar maksimal 5000 karakter"}
	}
	return text, nil
}

// resolve returns the item and the requester of a valid link (plain read),
// else errLinkInvalid.
func resolve(ctx context.Context, q *dbq.Queries, hash []byte) (dbq.ResolveRequesterLinkRow, error) {
	r, err := q.ResolveRequesterLink(ctx, hash)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, errLinkInvalid
	}
	if err != nil {
		return r, fmt.Errorf("requester: resolve link: %w", err)
	}
	return r, nil
}

// View builds the page for a valid link. It only reads; run it in a
// RepeatableRead transaction for a consistent page.
func (s *Service) View(ctx context.Context, tx pgx.Tx, hash []byte) (View, error) {
	q := dbq.New(tx)
	r, err := resolve(ctx, q, hash)
	if err != nil {
		return View{}, err
	}
	return s.view(ctx, q, r.ItemID, r.RequesterEmail)
}

// view builds the page for the requester with address me.
func (s *Service) view(ctx context.Context, q *dbq.Queries, itemID uuid.UUID, me string) (View, error) {
	row, err := q.GetRequesterView(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return View{}, errLinkInvalid
	}
	if err != nil {
		return View{}, fmt.Errorf("requester: load item: %w", err)
	}
	v := View{
		AppName: s.appName, Key: fmt.Sprintf("%s-%d", row.ProjectKey, row.Number), Title: row.Title,
		StatusCategory: row.StatusCategory, Note: row.CompletionNote,
		Thread:   []ThreadEntry{},
		CanReply: row.StatusCategory != catDone && row.StatusCategory != catCancelled,
	}
	conf, err := q.GetLatestConfirmation(ctx, itemID)
	switch {
	case err == nil:
		v.Confirmation = &Confirmation{ID: conf.ID, Status: conf.Status, ExpiresAt: conf.ExpiresAt.Time}
		reqs, err := q.ListItemRequesters(ctx, []uuid.UUID{itemID})
		if err != nil {
			return View{}, fmt.Errorf("requester: requesters: %w", err)
		}
		acks, err := q.ListConfirmationAcks(ctx, conf.ID)
		if err != nil {
			return View{}, fmt.Errorf("requester: acks: %w", err)
		}
		v.Confirmation.Total = len(reqs)
		for _, r := range reqs {
			if slices.Contains(acks, r.Email) {
				v.Confirmation.Confirmed++
				if r.Email == me {
					v.Confirmation.YouConfirmed = true
				}
			}
		}
	case !errors.Is(err, pgx.ErrNoRows):
		return View{}, fmt.Errorf("requester: latest confirmation: %w", err)
	}
	thread, err := q.ListRequesterThread(ctx, itemID)
	if err != nil {
		return View{}, fmt.Errorf("requester: thread: %w", err)
	}
	for _, c := range thread {
		author := memberAuthor
		if c.Kind == "requester" {
			author = fallbackLabel
			if c.RequesterName != nil && *c.RequesterName != "" {
				author = *c.RequesterName
			}
		}
		mine := c.Kind == "requester" && c.AuthorEmail == me
		v.Thread = append(v.Thread, ThreadEntry{Kind: c.Kind, Mine: mine, AuthorName: author, BodyText: c.BodyText, CreatedAt: c.CreatedAt.Time})
	}
	return v, nil
}

// locked is a link resolved and re-validated under the item lock.
type locked struct {
	item  items.Row
	actor items.Actor
	name  string
	email string
}

// lock resolves the link with a plain read, locks the project row then the
// item row (workflow.LockItem), and re-validates the link under the item lock:
// item PATCH and DELETE revoke links under the same lock, so a link revoked
// meanwhile is seen here. The caller holds no other lock, as Move requires.
func lock(ctx context.Context, tx pgx.Tx, hash []byte) (locked, error) {
	q := dbq.New(tx)
	first, err := resolve(ctx, q, hash)
	if err != nil {
		return locked{}, err
	}
	itemID := first.ItemID
	cur, err := workflow.LockItem(ctx, tx, itemID)
	if errors.Is(err, workflow.ErrNotFound) {
		return locked{}, errLinkInvalid
	}
	if err != nil {
		return locked{}, err
	}
	again, err := resolve(ctx, q, hash)
	if err != nil {
		return locked{}, err
	}
	if again.ItemID != itemID || again.RequesterEmail != first.RequesterEmail {
		return locked{}, errLinkInvalid
	}
	name := fallbackLabel
	if strings.TrimSpace(again.RequesterName) != "" {
		name = again.RequesterName
	}
	return locked{
		item: cur, name: name, email: again.RequesterEmail,
		actor: items.Actor{Kind: "requester", Label: name},
	}, nil
}

// Confirm answers "Sudah sesuai" for the given round: the item moves to the
// project's done status. A round that is not pending any more (already
// answered, superseded, cancelled or of another item) is not an error: the
// current page is returned and nothing is written.
func (s *Service) Confirm(ctx context.Context, tx pgx.Tx, hash []byte, confirmationID uuid.UUID) (View, error) {
	l, err := lock(ctx, tx, hash)
	if err != nil {
		return View{}, err
	}
	if _, err := s.move(ctx, tx, l, catDone, confirmationID); err != nil {
		return View{}, err
	}
	return s.view(ctx, dbq.New(tx), l.item.ID, l.email)
}

// Reject answers "Belum sesuai" with a comment: Move sends the item back
// (In Progress with assignees, else To Do), then the comment is added to the
// thread and the assignees and followers are notified. A stale round returns
// the current page without storing the comment, so a repeated POST adds
// nothing.
func (s *Service) Reject(ctx context.Context, tx pgx.Tx, hash []byte, confirmationID uuid.UUID, comment string) (View, error) {
	l, err := lock(ctx, tx, hash)
	if err != nil {
		return View{}, err
	}
	moved, err := s.move(ctx, tx, l, catUnstarted, confirmationID)
	if err != nil {
		return View{}, err
	}
	if moved {
		if err := s.addComment(ctx, tx, l, comment); err != nil {
			return View{}, err
		}
	}
	return s.view(ctx, dbq.New(tx), l.item.ID, l.email)
}

// Reply adds a requester comment while the item is neither done nor
// cancelled (checked under the item lock), else 409 item_closed. The item
// itself, and so its version, is unchanged.
func (s *Service) Reply(ctx context.Context, tx pgx.Tx, hash []byte, comment string) (View, error) {
	l, err := lock(ctx, tx, hash)
	if err != nil {
		return View{}, err
	}
	q := dbq.New(tx)
	st, err := q.GetStatus(ctx, l.item.StatusID)
	if err != nil {
		return View{}, fmt.Errorf("requester: status: %w", err)
	}
	if st.Category == catDone || st.Category == catCancelled {
		return View{}, errItemClosed()
	}
	if err := s.addComment(ctx, tx, l, comment); err != nil {
		return View{}, err
	}
	return s.view(ctx, q, l.item.ID, l.email)
}

// move runs the requester transition towards a status of category (Move picks
// the exact column for a reject). It reports false, with nothing written, when
// the round is stale.
func (s *Service) move(ctx context.Context, tx pgx.Tx, l locked, category string, confirmationID uuid.UUID) (bool, error) {
	to, err := projects.StatusByCategory(ctx, dbq.New(tx), l.item.ProjectID, category)
	if err != nil {
		return false, fmt.Errorf("requester: %s status: %w", category, err)
	}
	_, err = s.wf.Move(ctx, tx, workflow.MoveInput{
		ItemID: l.item.ID, ToStatusID: to.ID, Actor: l.actor, ExpectConfirmationID: &confirmationID, RequesterEmail: l.email,
	})
	switch {
	case errors.Is(err, workflow.ErrStale):
		return false, nil
	case errors.Is(err, workflow.ErrNotFound):
		return false, errLinkInvalid
	case err != nil:
		return false, err
	}
	return true, nil
}

// addComment stores the requester comment and notifies the item's assignees
// and followers (requester_replied).
func (s *Service) addComment(ctx context.Context, tx pgx.Tx, l locked, text string) error {
	c, err := comments.InsertRequesterComment(ctx, tx, l.item.ID, l.name, l.email, text)
	if err != nil {
		return err
	}
	if s.notify == nil {
		return nil
	}
	recipients, err := dbq.New(tx).ListAssigneesAndFollowers(ctx, l.item.ID)
	if err != nil {
		return fmt.Errorf("requester: recipients: %w", err)
	}
	return s.notify.Create(ctx, tx, notify.Input{
		UserIDs: recipients, ItemID: l.item.ID, Kind: notify.KindRequesterReplied, Actor: l.actor,
		Data: map[string]any{"comment_id": c.ID}, Excerpt: excerpt(text),
	})
}

// excerpt cuts the comment for the notification email and live frame.
func excerpt(s string) string {
	if r := []rune(s); len(r) > excerptRunes {
		return string(r[:excerptRunes]) + "…"
	}
	return s
}
