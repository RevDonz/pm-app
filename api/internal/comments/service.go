// Package comments implements item comments: TipTap bodies, @mentions,
// "send to requester" replies and the comment.* sync events. Every mutation
// runs in a tx whose first statement was projects.RequireWrite (lock order:
// project row, then item row, then the comment row) and emits its event in
// the same tx.
package comments

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/events"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
	"pmapp/internal/notify"
	"pmapp/internal/projects"
	"pmapp/internal/richtext"
)

const (
	excerptRunes = 200
	maxMentions  = 50
)

// Comment is the comment as sent to clients and carried in comment.* events.
type Comment struct {
	ID           uuid.UUID  `json:"id"`
	ItemID       uuid.UUID  `json:"item_id"`
	Kind         string     `json:"kind"`
	AuthorUserID *uuid.UUID `json:"author_user_id"`
	// AuthorLabel names the author of an imported (system) comment, e.g. "Budi (Trello)"; null otherwise.
	AuthorLabel   *string         `json:"author_label"`
	RequesterName *string         `json:"requester_name"`
	Body          json.RawMessage `json:"body"`
	BodyText      string          `json:"body_text"`
	ToRequester   bool            `json:"to_requester"`
	// RequesterEmailStatus is "skipped" when the reply's email to the
	// requester was not sent because the requester-mail throttle's daily
	// cap was reached (workflow mailthrottle.go); absent otherwise.
	RequesterEmailStatus string     `json:"requester_email_status,omitempty"`
	Version              int64      `json:"version"`
	CreatedAt            time.Time  `json:"created_at"`
	EditedAt             *time.Time `json:"edited_at"`
}

func fromRow(r dbq.ListItemCommentsRow) Comment {
	c := Comment{
		ID: r.ID, ItemID: r.ItemID, Kind: r.Kind, AuthorUserID: r.AuthorUserID, AuthorLabel: r.AuthorLabel, RequesterName: r.RequesterName,
		Body: json.RawMessage(r.Body), BodyText: r.BodyText, ToRequester: r.ToRequester, Version: r.Version, CreatedAt: r.CreatedAt.Time,
	}
	if r.RequesterEmailSkipped {
		c.RequesterEmailStatus = EmailSkipped
	}
	if r.EditedAt.Valid {
		t := r.EditedAt.Time
		c.EditedAt = &t
	}
	return c
}

// List returns the non-deleted comments of the item, oldest first.
func List(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) ([]Comment, error) {
	rows, err := q.ListItemComments(ctx, itemID)
	if err != nil {
		return nil, fmt.Errorf("comments: list: %w", err)
	}
	out := make([]Comment, len(rows))
	for i, r := range rows {
		out[i] = fromRow(r)
	}
	return out, nil
}

// ListAny is List for items.Handlers' comment loader.
func ListAny(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) ([]any, error) {
	cs, err := List(ctx, q, itemID)
	if err != nil {
		return nil, err
	}
	out := make([]any, len(cs))
	for i, c := range cs {
		out[i] = c
	}
	return out, nil
}

func emit(ctx context.Context, tx pgx.Tx, projectID uuid.UUID, typ string, c Comment, actor *uuid.UUID, cmid string) error {
	payload, err := json.Marshal(c)
	if err != nil {
		return err
	}
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: projectID, Type: typ, EntityID: c.ID, Version: c.Version, ClientMutationID: cmid, ActorUserID: actor, Payload: payload,
	})
	return err
}

func excerpt(s string) string {
	r := []rune(s)
	if len(r) > excerptRunes {
		return string(r[:excerptRunes]) + "…"
	}
	return s
}

func unprocessable(code, msg string) *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: code, Message: msg}
}

// checkBody validates a TipTap body and returns its plain text.
func checkBody(body json.RawMessage) (string, *httpx.Error) {
	if err := richtext.ValidateDoc(body); err != nil {
		return "", unprocessable("invalid_body", "Isi komentar tidak valid")
	}
	text := strings.TrimSpace(richtext.PlainText(body))
	if text == "" {
		return "", unprocessable("empty_comment", "Komentar tidak boleh kosong")
	}
	if len(richtext.ExtractMentions(body)) > maxMentions {
		return "", unprocessable("too_many_mentions", "Maksimal 50 mention per komentar")
	}
	return text, nil
}

// EmailSkipped is Comment.RequesterEmailStatus (and the comment_added
// activity's requester_email_status) of a reply whose email the throttle
// skipped.
const EmailSkipped = "skipped"

// DeveloperReplier queues the developer_reply email to every requester
// (workflow.Service). It reports how many emails were queued and how many the
// requester-mail throttle skipped (per recipient).
type DeveloperReplier interface {
	SendDeveloperReply(ctx context.Context, tx pgx.Tx, item items.DTO, commentID uuid.UUID) (queued, skipped int, err error)
}

// Service creates, edits and deletes comments.
type Service struct {
	notify  *notify.Service
	replier DeveloperReplier
}

func NewService(n *notify.Service, r DeveloperReplier) *Service {
	return &Service{notify: n, replier: r}
}

var errRequesterRequired = unprocessable("requester_required", items.MsgRequesterRequired)

// Create adds a member comment to the locked item. The caller has already run
// projects.RequireWrite and locked the item row. An archived item is 409
// item_archived.
func (s *Service) Create(ctx context.Context, tx pgx.Tx, user auth.User, itemID uuid.UUID, body json.RawMessage, toRequester bool, cmid string) (Comment, error) {
	text, e := checkBody(body)
	if e != nil {
		return Comment{}, e
	}
	q := dbq.New(tx)
	item, err := items.Load(ctx, q, itemID)
	if err != nil {
		return Comment{}, err
	}
	// Archived items are read-only for members (requester comments are not
	// gated: InsertRequesterComment). Intake requests take comments.
	if e := items.GateArchived(item); e != nil {
		return Comment{}, e
	}
	if toRequester && !item.Requester.HasEmail() {
		return Comment{}, errRequesterRequired
	}
	id, err := uuid.NewV7()
	if err != nil {
		return Comment{}, err
	}
	label := user.Name // the comment is the owner's, through a token too (G36); activities say "(API)"
	row, err := q.InsertComment(ctx, dbq.InsertCommentParams{
		ID: id, ItemID: itemID, Kind: "member", AuthorUserID: &user.ID, AuthorLabel: &label,
		Body: body, BodyText: text, ToRequester: toRequester,
	})
	if err != nil {
		return Comment{}, fmt.Errorf("comments: insert: %w", err)
	}
	c := fromRow(dbq.ListItemCommentsRow(row))

	if err := items.Follow(ctx, tx, itemID, user.ID); err != nil {
		return Comment{}, err
	}
	mentioned, err := s.mentionedViewers(ctx, q, item.ProjectID, richtext.ExtractMentions(body))
	if err != nil {
		return Comment{}, err
	}
	for _, uid := range mentioned {
		if err := items.Follow(ctx, tx, itemID, uid); err != nil {
			return Comment{}, err
		}
	}
	if toRequester {
		_, skipped, err := s.replier.SendDeveloperReply(ctx, tx, item, id)
		if err != nil {
			return Comment{}, err
		}
		if skipped > 0 {
			// The comment stays; the team sees an email was not sent.
			if err := q.MarkCommentEmailSkipped(ctx, id); err != nil {
				return Comment{}, fmt.Errorf("comments: mark email skipped: %w", err)
			}
			c.RequesterEmailStatus = EmailSkipped
		}
		// requester.last_email is part of the DTO, so the item changes too.
		if err := q.BumpItemVersion(ctx, itemID); err != nil {
			return Comment{}, fmt.Errorf("comments: bump version: %w", err)
		}
		updated, err := items.Load(ctx, q, itemID)
		if err != nil {
			return Comment{}, err
		}
		// A comment never moves the item between board, archive and intake.
		if err := items.EmitItemChange(ctx, tx, &updated, updated, &user.ID, cmid); err != nil {
			return Comment{}, err
		}
	}
	if err := emit(ctx, tx, item.ProjectID, events.CommentCreated, c, &user.ID, cmid); err != nil {
		return Comment{}, err
	}
	added := map[string]any{"comment_id": id, "to_requester": toRequester}
	if c.RequesterEmailStatus != "" {
		added["requester_email_status"] = c.RequesterEmailStatus
	}
	if err := items.LogActivity(ctx, tx, item.ProjectID, &itemID, &user.ID, user.ActorLabel(), "comment_added", added); err != nil {
		return Comment{}, err
	}

	actor := items.Actor{UserID: &user.ID, Label: user.ActorLabel(), Kind: "member"}
	data := map[string]any{"comment_id": id}
	ex := excerpt(text)
	followers, err := q.ListItemFollowerIDs(ctx, itemID)
	if err != nil {
		return Comment{}, err
	}
	others := slices.DeleteFunc(slices.Clone(followers), func(f uuid.UUID) bool { return slices.Contains(mentioned, f) })
	if err := s.notify.Create(ctx, tx, notify.Input{UserIDs: mentioned, ItemID: itemID, Kind: notify.KindMentioned, Actor: actor, Data: data, Excerpt: ex}); err != nil {
		return Comment{}, err
	}
	if err := s.notify.Create(ctx, tx, notify.Input{UserIDs: others, ItemID: itemID, Kind: notify.KindCommented, Actor: actor, Data: data, Excerpt: ex}); err != nil {
		return Comment{}, err
	}
	return c, nil
}

// mentionedViewers keeps the mentioned users who are active and may view the
// project; the rest are ignored (no follow, no notification).
func (s *Service) mentionedViewers(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, ids []uuid.UUID) ([]uuid.UUID, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	viewers, err := projects.ViewersAmong(ctx, q, projectID, ids)
	if err != nil {
		return nil, err
	}
	active, err := q.ListActiveRecipients(ctx, viewers)
	if err != nil {
		return nil, err
	}
	out := make([]uuid.UUID, 0, len(active))
	for _, id := range ids { // keep document order
		if slices.ContainsFunc(active, func(u dbq.ListActiveRecipientsRow) bool { return u.ID == id }) {
			out = append(out, id)
		}
	}
	return out, nil
}

// Edit replaces the body of a locked comment owned by user and notifies only
// the users the edit newly mentions. The tx holds the project lock
// (RequireWrite). A comment of an archived item is 409 item_archived.
func (s *Service) Edit(ctx context.Context, tx pgx.Tx, user auth.User, projectID uuid.UUID, cur dbq.LockCommentRow, body json.RawMessage, cmid string) (Comment, error) {
	text, e := checkBody(body)
	if e != nil {
		return Comment{}, e
	}
	q := dbq.New(tx)
	if err := gateItemOf(ctx, q, cur); err != nil {
		return Comment{}, err
	}
	row, err := q.UpdateCommentBody(ctx, dbq.UpdateCommentBodyParams{ID: cur.ID, Body: body, BodyText: text})
	if err != nil {
		return Comment{}, fmt.Errorf("comments: update: %w", err)
	}
	c := fromRow(dbq.ListItemCommentsRow(row))

	old := richtext.ExtractMentions(cur.Body)
	// Newly mentioned = not in the previous body and never notified by this
	// comment, so toggling a mention off and on does not re-notify.
	done, err := q.ListCommentMentionedUsers(ctx, cur.ID.String())
	if err != nil {
		return Comment{}, err
	}
	fresh := slices.DeleteFunc(richtext.ExtractMentions(body), func(id uuid.UUID) bool {
		return slices.Contains(old, id) || slices.Contains(done, id)
	})
	mentioned, err := s.mentionedViewers(ctx, q, projectID, fresh)
	if err != nil {
		return Comment{}, err
	}
	for _, uid := range mentioned {
		if err := items.Follow(ctx, tx, cur.ItemID, uid); err != nil {
			return Comment{}, err
		}
	}
	if err := emit(ctx, tx, projectID, events.CommentUpdated, c, &user.ID, cmid); err != nil {
		return Comment{}, err
	}
	actor := items.Actor{UserID: &user.ID, Label: user.ActorLabel(), Kind: "member"}
	err = s.notify.Create(ctx, tx, notify.Input{
		UserIDs: mentioned, ItemID: cur.ItemID, Kind: notify.KindMentioned, Actor: actor,
		Data: map[string]any{"comment_id": cur.ID}, Excerpt: excerpt(text),
	})
	return c, err
}

// gateItemOf refuses a member edit or delete of a comment of an archived
// item (409 item_archived: read-only is read-only, Ruling F21a). A plain read
// of the item is enough: the caller holds the project lock, which every
// archive writer takes first.
func gateItemOf(ctx context.Context, q *dbq.Queries, cur dbq.LockCommentRow) error {
	it, err := items.GetRow(ctx, q, cur.ItemID)
	if errors.Is(err, items.ErrNotFound) { // cannot happen: LockComment joined the live item
		return commentNotFound()
	}
	if err != nil {
		return fmt.Errorf("comments: item: %w", err)
	}
	if e := items.GateArchived(it); e != nil {
		return e
	}
	return nil
}

// Delete soft-deletes a locked comment and emits comment.deleted. The tx
// holds the project lock (RequireWrite). A comment of an archived item is
// 409 item_archived.
func (s *Service) Delete(ctx context.Context, tx pgx.Tx, user auth.User, projectID uuid.UUID, cur dbq.LockCommentRow, cmid string) error {
	if err := gateItemOf(ctx, dbq.New(tx), cur); err != nil {
		return err
	}
	ver, err := dbq.New(tx).SoftDeleteComment(ctx, cur.ID)
	if err != nil {
		return fmt.Errorf("comments: delete: %w", err)
	}
	payload, _ := json.Marshal(map[string]uuid.UUID{"id": cur.ID, "item_id": cur.ItemID})
	_, err = events.Emit(ctx, tx, events.Event{
		ProjectID: projectID, Type: events.CommentDeleted, EntityID: cur.ID, Version: ver,
		ClientMutationID: cmid, ActorUserID: &user.ID, Payload: payload,
	})
	return err
}

// InsertRequesterComment stores a comment written by the requester through
// their public link and emits comment.created. The caller holds the project
// and item locks (lock order: project, item) and wakes the dispatcher.
func InsertRequesterComment(ctx context.Context, tx pgx.Tx, itemID uuid.UUID, name, email, text string) (Comment, error) {
	q := dbq.New(tx)
	pid, err := q.GetItemProjectID(ctx, itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Comment{}, items.ErrNotFound
	}
	if err != nil {
		return Comment{}, err
	}
	id, err := uuid.NewV7()
	if err != nil {
		return Comment{}, err
	}
	var paras []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(text), "\n") {
		p := map[string]any{"type": "paragraph"}
		if line = strings.TrimSpace(line); line != "" {
			p["content"] = []map[string]any{{"type": "text", "text": line}}
		}
		paras = append(paras, p)
	}
	body, err := json.Marshal(map[string]any{"type": "doc", "content": paras})
	if err != nil {
		return Comment{}, err
	}
	row, err := q.InsertComment(ctx, dbq.InsertCommentParams{
		ID: id, ItemID: itemID, Kind: "requester", RequesterName: &name, RequesterEmail: &email,
		Body: body, BodyText: strings.TrimSpace(text),
	})
	if err != nil {
		return Comment{}, fmt.Errorf("comments: insert requester comment: %w", err)
	}
	c := fromRow(dbq.ListItemCommentsRow(row))
	if err := emit(ctx, tx, pid, events.CommentCreated, c, nil, ""); err != nil {
		return Comment{}, err
	}
	return c, nil
}

// ImportedInput is one historic comment brought in by an importer.
type ImportedInput struct {
	ItemID       uuid.UUID
	AuthorUserID *uuid.UUID // set: a member comment; nil: a system comment labelled AuthorLabel
	AuthorLabel  string
	Text         string // plain text; the body is derived with richtext.DocFromText (cut if it would exceed MaxDocBytes)
	CreatedAt    time.Time
}

// InsertImported stores a comment with its original timestamp (a time after
// the import counts as the import's). It emits no
// event and sends no notification: importers end with one project.resync. The
// caller's tx must have started with projects.RequireWrite. It reports false
// when the text is empty and nothing was stored.
func InsertImported(ctx context.Context, tx pgx.Tx, in ImportedInput) (bool, error) {
	n, err := InsertImportedBatch(ctx, tx, []ImportedInput{in})
	return n == 1, err
}

// Bounds of one InsertImportedBatch statement: rows, and bytes of bodies
// (a body is at most richtext.MaxDocBytes, and one over the bound ends the
// statement), so an import's memory stays small.
const (
	importedBatchRows  = 1000
	importedBatchBytes = 4 << 20
)

// InsertImportedBatch is InsertImported for many comments (the CSV import,
// up to 20,000), in a few statements. It returns how many were stored;
// comments with empty text are skipped.
func InsertImportedBatch(ctx context.Context, tx pgx.Tx, ins []ImportedInput) (int, error) {
	q := dbq.New(tx)
	stored, size := 0, 0
	var p dbq.InsertImportedCommentsParams
	flush := func() error {
		if len(p.Ids) == 0 {
			return nil
		}
		if err := q.InsertImportedComments(ctx, p); err != nil {
			return fmt.Errorf("comments: insert imported: %w", err)
		}
		stored += len(p.Ids)
		p, size = dbq.InsertImportedCommentsParams{}, 0
		return nil
	}
	for _, in := range ins {
		n, err := addImported(&p, in)
		if err != nil {
			return 0, err
		}
		if size += n; size >= importedBatchBytes || len(p.Ids) >= importedBatchRows {
			if err := flush(); err != nil {
				return 0, err
			}
		}
	}
	if err := flush(); err != nil {
		return 0, err
	}
	return stored, nil
}

// addImported appends the row of an imported comment to p and returns the
// size of its body; nothing is added when the text is empty.
func addImported(p *dbq.InsertImportedCommentsParams, in ImportedInput) (int, error) {
	body := richtext.DocFromText(in.Text)
	if body == nil {
		return 0, nil
	}
	if err := richtext.ValidateDoc(body); err != nil {
		return 0, fmt.Errorf("comments: imported body: %w", err)
	}
	id, err := uuid.NewV7()
	if err != nil {
		return 0, err
	}
	kind, author, label := "system", uuid.Nil, in.AuthorLabel
	if in.AuthorUserID != nil {
		kind, author, label = "member", *in.AuthorUserID, ""
	}
	p.Ids = append(p.Ids, id)
	p.ItemIds = append(p.ItemIds, in.ItemID)
	p.Kinds = append(p.Kinds, kind)
	p.AuthorUserIds = append(p.AuthorUserIds, author)
	p.AuthorLabels = append(p.AuthorLabels, label)
	p.Bodies = append(p.Bodies, body)
	p.BodyTexts = append(p.BodyTexts, strings.TrimSpace(richtext.PlainText(body)))
	p.CreatedAts = append(p.CreatedAts, pgtype.Timestamptz{Time: in.CreatedAt, Valid: true})
	return len(body), nil
}
