package pages

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
	"pmapp/internal/items"
	"pmapp/internal/notify"
)

// Limits of page mention notifications (§5.6.6, G25, G82).
const (
	// MentionHold: a user mentioned on the same page again within it is not
	// notified again (mentions are typed, removed and typed again).
	MentionHold = 10 * time.Minute
	// MentionsPerActorHour notifications one editor may cause in any hour,
	// over all pages.
	MentionsPerActorHour = 20
	// MentionEmailInterval: at most one email per recipient and page in it.
	MentionEmailInterval = time.Hour
	// maxMentionExcerpt bounds the email snippet, in characters.
	maxMentionExcerpt = 200
	// lockPageMentions is the int4 class of the per-editor advisory lock
	// (registered in api/internal/jobs/prune.go).
	lockPageMentions int32 = 0x706d_0016
)

// NewMentionNotifier returns the MentionFunc that notifies through svc (nil:
// none). Of the newly mentioned users, in document order, it keeps those who
// are active, can view the project and were not notified about this page
// within MentionHold; then at most what is left of MentionsPerActorHour (the
// rest is skipped for good, and logged without ids). An email goes only to
// those not emailed about this page within MentionEmailInterval.
//
// Only a save with one editor tells who typed a mention. That editor is named
// and not told of a mention of themselves. When several people edited it
// reads "Seseorang", and the last editor is told too: a colleague may have
// typed their name.
//
// The limit: every notification counts against each validated editor of the
// save, whoever typed it. What a save may still send is the largest allowance
// left among them, so a mention is not dropped because a colleague in the
// same save has used up theirs. It also means that somebody at their limit
// can still mention while a colleague with allowance left types in the same
// save; alone they cannot.
//
// Locks: the caller holds the page row, which serialises the page's log; the
// editors' advisory locks come after it, in key order, and make the limit
// hold across pages.
func NewMentionNotifier(svc *notify.Service) MentionFunc {
	if svc == nil {
		return nil
	}
	return func(ctx context.Context, tx pgx.Tx, m MentionContext) error {
		q := dbq.New(tx)
		rows, err := q.ListMentionRecipients(ctx, dbq.ListMentionRecipientsParams{PageID: m.PageID, UserIds: m.Added, ProjectID: m.ProjectID})
		if err != nil {
			return fmt.Errorf("pages: mention recipients: %w", err)
		}
		byID := make(map[uuid.UUID]dbq.ListMentionRecipientsRow, len(rows))
		for _, r := range rows {
			byID[r.ID] = r
		}
		var to []uuid.UUID
		for _, id := range m.Added {
			r, ok := byID[id]
			if ok && !(m.OnlyEditor && id == m.Actor) && !within(r.NotifiedAt, m.Now, MentionHold) {
				to = append(to, id)
			}
		}
		if len(to) == 0 {
			return nil
		}
		if err := q.LockPageMentions(ctx, dbq.LockPageMentionsParams{Class: lockPageMentions, EditorIds: m.Editors}); err != nil {
			return fmt.Errorf("pages: lock mentions: %w", err)
		}
		n, err := q.FewestRecentPageMentions(ctx, dbq.FewestRecentPageMentionsParams{EditorIds: m.Editors, Since: ts(m.Now.Add(-time.Hour))})
		if err != nil {
			return fmt.Errorf("pages: count mentions: %w", err)
		}
		if left := max(0, MentionsPerActorHour-int(n)); len(to) > left {
			slog.Info("pages: mention limit reached", "skipped", len(to)-left)
			to = to[:left]
		}
		if len(to) == 0 {
			return nil
		}
		in := notify.PageInput{
			PageID: m.PageID, ProjectID: m.ProjectID, ProjectKey: m.ProjectKey, PageTitle: m.PageTitle,
			UserIDs: to, Actor: items.Actor{UserID: &m.Actor}, OnlyEditor: m.OnlyEditor, EditorIDs: m.Editors, Excerpts: map[uuid.UUID]string{},
		}
		for _, id := range to {
			if r := byID[id]; !within(r.EmailedAt, m.Now, MentionEmailInterval) {
				in.EmailUserIDs = append(in.EmailUserIDs, id)
				in.Excerpts[id] = mentionExcerpt(m.ContentText, r.Name)
			}
		}
		if m.OnlyEditor {
			names, err := q.ListUserNames(ctx, []uuid.UUID{m.Actor})
			if err != nil {
				return fmt.Errorf("pages: actor name: %w", err)
			}
			if len(names) == 1 {
				in.Actor.Label = names[0].Name
			}
		}
		notified, emailed, err := svc.CreatePage(ctx, tx, in)
		if err != nil || len(notified) == 0 {
			return err
		}
		if err := q.LogPageMentions(ctx, dbq.LogPageMentionsParams{PageID: m.PageID, Now: ts(m.Now), Notified: notified, Emailed: emailed}); err != nil {
			return fmt.Errorf("pages: log mentions: %w", err)
		}
		return nil
	}
}

// within reports whether t is set and less than d before now.
func within(t pgtype.Timestamptz, now time.Time, d time.Duration) bool {
	return t.Valid && now.Sub(t.Time) < d
}

// mentionExcerpt is at most maxMentionExcerpt characters of text around the
// first mention of name, else its beginning.
func mentionExcerpt(text, name string) string {
	mark := "@" + name
	at := indexMention(text, mark)
	if at < 0 {
		at, mark = 0, ""
	}
	end, n := at, 0
	for end < len(text) && end < at+len(mark) && n < maxMentionExcerpt {
		_, w := utf8.DecodeRuneInString(text[end:])
		end, n = end+w, n+1
	}
	start := at
	for before := (maxMentionExcerpt - n) / 2; start > 0 && before > 0; before-- {
		_, w := utf8.DecodeLastRuneInString(text[:start])
		start, n = start-w, n+1
	}
	for end < len(text) && n < maxMentionExcerpt {
		_, w := utf8.DecodeRuneInString(text[end:])
		end, n = end+w, n+1
	}
	for start > 0 && n < maxMentionExcerpt {
		_, w := utf8.DecodeLastRuneInString(text[:start])
		start, n = start-w, n+1
	}
	return strings.TrimSpace(text[start:end])
}

// indexMention is the index of mark in text, preferably where no letter or
// digit follows ("@Budi", not "@Budiman"), else its first occurrence (a
// suffix typed right after the mention: "@Budinya"); -1 when there is none.
func indexMention(text, mark string) int {
	first := strings.Index(text, mark)
	for at := first; at >= 0; {
		rest := text[at+len(mark):]
		next, _ := utf8.DecodeRuneInString(rest)
		if rest == "" || !unicode.IsLetter(next) && !unicode.IsDigit(next) {
			return at
		}
		i := strings.Index(rest, mark)
		if i < 0 {
			break
		}
		at += len(mark) + i
	}
	return first
}
