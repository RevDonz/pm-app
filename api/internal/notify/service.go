// Package notify creates in-app notifications (with an optional email) for
// item and page events. Create and CreatePage run inside the caller's
// transaction; the realtime frames are published only after it commits.
package notify

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
	"pmapp/internal/mail"
	"pmapp/internal/projects"
)

// Notification kinds.
const (
	KindAssigned         = "assigned"
	KindMentioned        = "mentioned"
	KindCommented        = "commented"
	KindRequesterReplied = "requester_replied"
	KindStatusChanged    = "status_changed"
	// KindPageMentioned targets a page (notifications.page_id); its email
	// follows the "mentioned" preference (EmailPreferenceKind, ruling P9).
	KindPageMentioned = "page_mentioned"
)

// Notification targets.
const (
	TargetItem = "item"
	TargetPage = "page"
)

// EmailPreferenceKind is the users.email_notify_kinds entry that governs the
// email of a notification kind: page_mentioned shares "mentioned" (G56); every
// other kind is its own preference. NotificationEmailBlock (queries/mail.sql)
// applies the same mapping at send time.
func EmailPreferenceKind(kind string) string {
	if kind == KindPageMentioned {
		return KindMentioned
	}
	return kind
}

// UserPublisher pushes a frame to every live connection of a user. The
// realtime hub implements it.
type UserPublisher interface {
	PublishUser(userID uuid.UUID, msg any)
}

// Service creates notifications.
type Service struct {
	pub      UserPublisher // may be nil
	renderer *mail.Renderer
	baseURL  string
}

// New returns a Service. pub may be nil (nothing is pushed).
func New(pub UserPublisher, renderer *mail.Renderer, baseURL string) *Service {
	return &Service{pub: pub, renderer: renderer, baseURL: strings.TrimRight(baseURL, "/")}
}

// Input describes one notification fan-out. Data is stored as JSON. Excerpt is
// only the email body text and the live frame's excerpt: it is never stored,
// so a deleted or edited comment is not served from old notifications.
type Input struct {
	Excerpt string
	UserIDs []uuid.UUID
	ItemID  uuid.UUID
	Kind    string
	Actor   items.Actor
	Data    any
}

// Notification is a row as sent to clients, in the list and in the live frame.
// It targets an item or a page (Target). The fields of the other target are
// "" rather than null, so a Fase 2 bundle that reads item_id/item_key/
// item_title as strings keeps working (§5.0.4); ProjectKey is always set.
// PageTitle is the raw title: clients escape it.
type Notification struct {
	ID         uuid.UUID       `json:"id"`
	Target     string          `json:"target"`
	ItemID     string          `json:"item_id"`
	ItemKey    string          `json:"item_key"`
	ItemTitle  string          `json:"item_title"`
	PageID     string          `json:"page_id"`
	PageTitle  string          `json:"page_title"`
	ProjectKey string          `json:"project_key"`
	Kind       string          `json:"kind"`
	ActorLabel *string         `json:"actor_label"`
	Data       json.RawMessage `json:"data"`
	CreatedAt  time.Time       `json:"created_at"`
	ReadAt     *time.Time      `json:"read_at"`
	// Excerpt is the current start of the comment behind the notification; nil
	// when there is none or the comment was deleted.
	Excerpt *string `json:"excerpt"`
}

type frame struct {
	Type         string       `json:"type"`
	Notification Notification `json:"notification"`
}

// Create inserts a notification for each recipient and queues an email for
// those whose email_notify_kinds include the kind. It drops the actor, deactivated users,
// duplicates and users who cannot view the item's project. It does nothing for
// a deleted item.
func (s *Service) Create(ctx context.Context, tx pgx.Tx, in Input) error {
	q := dbq.New(tx)
	ids := make([]uuid.UUID, 0, len(in.UserIDs))
	for _, id := range in.UserIDs {
		if (in.Actor.UserID != nil && id == *in.Actor.UserID) || slices.Contains(ids, id) {
			continue
		}
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		return nil
	}
	item, err := q.GetNotifyItem(ctx, in.ItemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("notify: item: %w", err)
	}
	viewers, err := projects.ViewersAmong(ctx, q, item.ProjectID, ids)
	if err != nil {
		return fmt.Errorf("notify: viewers: %w", err)
	}
	if len(viewers) == 0 {
		return nil
	}
	users, err := q.ListActiveRecipients(ctx, viewers)
	if err != nil {
		return fmt.Errorf("notify: recipients: %w", err)
	}
	var raw json.RawMessage
	if in.Data != nil {
		if raw, err = json.Marshal(in.Data); err != nil {
			return fmt.Errorf("notify: marshal data: %w", err)
		}
	}
	var label *string
	if in.Actor.Label != "" {
		label = &in.Actor.Label
	}
	itemKey := fmt.Sprintf("%s-%d", item.ProjectKey, item.Number)
	summary, text := s.summary(in, itemKey, raw)
	var liveExcerpt *string
	if in.Excerpt != "" {
		liveExcerpt = &in.Excerpt
	}
	link := itemLink(s.baseURL, item.ProjectKey, itemKey, raw)

	var frames []struct {
		user  uuid.UUID
		frame frame
	}
	for _, u := range users {
		id, err := uuid.NewV7()
		if err != nil {
			return err
		}
		created, err := q.InsertNotification(ctx, dbq.InsertNotificationParams{
			ID: id, UserID: u.ID, ItemID: &item.ID, Kind: in.Kind, ActorUserID: in.Actor.UserID, ActorLabel: label, Data: raw,
		})
		if err != nil {
			return fmt.Errorf("notify: insert: %w", err)
		}
		if slices.Contains(u.EmailNotifyKinds, EmailPreferenceKind(in.Kind)) {
			err := mail.Enqueue(ctx, tx, s.renderer, mail.Message{
				Kind: "notification", To: u.Email, DedupeKey: "notif:" + id.String(), ItemID: &item.ID,
				Data: mail.NotificationData{Key: itemKey, Title: item.Title, Summary: summary, Text: text, Link: link},
			})
			if err != nil {
				return err
			}
		}
		frames = append(frames, struct {
			user  uuid.UUID
			frame frame
		}{u.ID, frame{Type: "notification", Notification: Notification{
			ID: id, Target: TargetItem, ItemID: item.ID.String(), ItemKey: itemKey, ItemTitle: item.Title, ProjectKey: item.ProjectKey,
			Kind: in.Kind, ActorLabel: label, Data: raw, CreatedAt: created.Time, Excerpt: liveExcerpt,
		}}})
	}
	if s.pub != nil && len(frames) > 0 {
		db.OnCommit(ctx, func() {
			for _, f := range frames {
				s.pub.PublishUser(f.user, f.frame)
			}
		})
	}
	return nil
}

// PageInput describes the page_mentioned fan-out of one save. PageTitle is
// the stored title ("" = untitled). EmailUserIDs are the recipients whose
// turn for an email it is; Excerpts is each recipient's email snippet.
//
// Actor is the save's last editor. Only with OnlyEditor is it certain that
// they typed the mention: then they are named (Actor.Label) and not told of a
// mention of themselves. Otherwise it reads "Seseorang", and Actor is told
// like anybody else. EditorIDs are all who edited; the hourly limit counts
// the notification against each of them (notifications.editor_ids).
type PageInput struct {
	PageID, ProjectID     uuid.UUID
	ProjectKey, PageTitle string
	UserIDs, EmailUserIDs []uuid.UUID
	Actor                 items.Actor
	OnlyEditor            bool
	EditorIDs             []uuid.UUID
	Excerpts              map[uuid.UUID]string
}

// CreatePage inserts a page_mentioned notification for each recipient and
// queues an email for those in EmailUserIDs who want mention emails (G56). Like
// Create it drops the actor (with OnlyEditor), deactivated users, duplicates and users who
// cannot view the project, and publishes the live frames (the same DTO as the
// list, so without the snippet) after the commit. It returns who was notified
// and who of them was emailed, in UserIDs order. The mail worker checks the
// page, the recipient and their access again before it sends
// (NotificationEmailBlock). It locks neither the project nor the page.
func (s *Service) CreatePage(ctx context.Context, tx pgx.Tx, in PageInput) (notified, emailed []uuid.UUID, err error) {
	q := dbq.New(tx)
	ids := make([]uuid.UUID, 0, len(in.UserIDs))
	for _, id := range in.UserIDs {
		self := in.OnlyEditor && in.Actor.UserID != nil && id == *in.Actor.UserID
		if !self && !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return nil, nil, nil
	}
	viewers, err := projects.ViewersAmong(ctx, q, in.ProjectID, ids)
	if err != nil {
		return nil, nil, fmt.Errorf("notify: viewers: %w", err)
	}
	users, err := q.ListActiveRecipients(ctx, viewers)
	if err != nil {
		return nil, nil, fmt.Errorf("notify: recipients: %w", err)
	}
	slices.SortFunc(users, func(a, b dbq.ListActiveRecipientsRow) int {
		return slices.Index(ids, a.ID) - slices.Index(ids, b.ID)
	})
	who, title := "Seseorang", plainLine(in.PageTitle)
	var label *string
	if name := plainLine(in.Actor.Label); in.OnlyEditor && name != "" {
		who, label = name, &in.Actor.Label
	}
	if title == "" {
		title = "Tanpa judul"
	}
	summary := fmt.Sprintf(`%s menyebut Anda di halaman "%s"`, who, title)
	// A general page has no project in its address; its live frame has no key.
	key, mailKey := in.ProjectKey, in.ProjectKey
	link := fmt.Sprintf("%s/p/%s/pages/%s", s.baseURL, url.PathEscape(in.ProjectKey), in.PageID)
	if in.ProjectID == projects.SystemID {
		key, mailKey = "", "Halaman umum"
		link = fmt.Sprintf("%s/pages/%s", s.baseURL, in.PageID)
	}
	for _, u := range users {
		id, err := uuid.NewV7()
		if err != nil {
			return nil, nil, err
		}
		created, err := q.InsertNotification(ctx, dbq.InsertNotificationParams{
			ID: id, UserID: u.ID, PageID: &in.PageID, Kind: KindPageMentioned, ActorUserID: in.Actor.UserID, ActorLabel: label, EditorIds: in.EditorIDs,
		})
		if err != nil {
			return nil, nil, fmt.Errorf("notify: insert: %w", err)
		}
		notified = append(notified, u.ID)
		if slices.Contains(in.EmailUserIDs, u.ID) && slices.Contains(u.EmailNotifyKinds, EmailPreferenceKind(KindPageMentioned)) {
			err := mail.Enqueue(ctx, tx, s.renderer, mail.Message{
				Kind: "notification", To: u.Email, DedupeKey: "notif:" + id.String(),
				Data: mail.NotificationData{Key: mailKey, Title: title, Summary: summary, Text: plainLine(in.Excerpts[u.ID]), Link: link,
					Subject: summary, LinkLabel: "Buka halaman"},
			})
			if err != nil {
				return nil, nil, err
			}
			emailed = append(emailed, u.ID)
		}
		if s.pub != nil {
			db.OnCommit(ctx, func() {
				s.pub.PublishUser(u.ID, frame{Type: "notification", Notification: Notification{
					ID: id, Target: TargetPage, PageID: in.PageID.String(), PageTitle: in.PageTitle, ProjectKey: key,
					Kind: KindPageMentioned, ActorLabel: label, CreatedAt: created.Time,
				}})
			})
		}
	}
	return notified, emailed, nil
}

// plainLine makes a name, a title or a snippet safe inside a subject, a
// sentence or the plain-text body, where a line of its own would look like
// ours ("Buka halaman:" and a link):
// white space and control characters (line breaks: header injection) become
// single spaces, and the characters that override text direction go.
func plainLine(s string) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case unicode.IsControl(r):
			return ' '
		case r >= 0x202a && r <= 0x202e, r >= 0x2066 && r <= 0x2069:
			return -1
		}
		return r
	}, s)
	return strings.Join(strings.Fields(s), " ")
}

// itemLink is the task's address in an email. A notification about a comment
// points into the comments (the web panel opens that section even when the
// reader keeps it folded).
func itemLink(baseURL, projectKey, itemKey string, data json.RawMessage) string {
	link := fmt.Sprintf("%s/p/%s?item=%s", baseURL, url.PathEscape(projectKey), url.QueryEscape(itemKey))
	var d struct {
		CommentID string `json:"comment_id"`
	}
	if json.Unmarshal(data, &d) == nil && d.CommentID != "" {
		link += "#komentar"
	}
	return link
}

// summary builds the Indonesian one-line summary and the optional body text.
func (s *Service) summary(in Input, itemKey string, raw json.RawMessage) (summary, text string) {
	who := in.Actor.Label
	if who == "" {
		who = "Seseorang"
	}
	var d struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &d) // non-object data just yields empty fields
	}
	switch in.Kind {
	case KindAssigned:
		return fmt.Sprintf("%s menugaskan Anda di %s", who, itemKey), ""
	case KindMentioned:
		return fmt.Sprintf("%s menyebut Anda di %s", who, itemKey), in.Excerpt
	case KindCommented:
		return fmt.Sprintf("%s berkomentar di %s", who, itemKey), in.Excerpt
	case KindRequesterReplied:
		return fmt.Sprintf("%s (pemohon) membalas di %s", who, itemKey), in.Excerpt
	case KindStatusChanged:
		if d.From != "" && d.To != "" {
			return fmt.Sprintf("%s mengubah status %s dari %s ke %s", who, itemKey, d.From, d.To), ""
		}
		return fmt.Sprintf("%s mengubah status %s", who, itemKey), ""
	}
	return fmt.Sprintf("%s memperbarui %s", who, itemKey), ""
}
