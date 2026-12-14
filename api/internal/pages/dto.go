// Package pages serves the pages of a project (spec §5.6): metadata over
// REST (this package), content only through the collab server. A page's
// metadata travels in the snapshot and in page.* events; its Yjs state,
// document and text never do.
package pages

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

// Meta is the page metadata DTO (§5.6.2): REST responses, the snapshot's
// pages array and the page.created/page.restored payloads. has_content means
// the page has been edited at least once (ydoc_state is set).
type Meta struct {
	ID               uuid.UUID  `json:"id"`
	ProjectID        uuid.UUID  `json:"project_id"`
	ParentID         *uuid.UUID `json:"parent_id"`
	Title            string     `json:"title"`
	SortKey          string     `json:"sort_key"`
	Version          int64      `json:"version"`
	ContentRev       int64      `json:"content_rev"`
	HasContent       bool       `json:"has_content"`
	IsPublic         bool       `json:"is_public"` // has a public link of its own
	CreatedBy        *uuid.UUID `json:"created_by"`
	CreatedAt        time.Time  `json:"created_at"`
	UpdatedBy        *uuid.UUID `json:"updated_by"`
	UpdatedAt        time.Time  `json:"updated_at"`
	ContentUpdatedBy *uuid.UUID `json:"content_updated_by"`
	ContentUpdatedAt *time.Time `json:"content_updated_at"`
}

// UpdatedPayload is the page.updated payload: Meta plus the names of what
// changed, a subset of FieldTitle, FieldParent, FieldOrder, FieldContent,
// FieldShare.
type UpdatedPayload struct {
	Meta
	Fields []string `json:"fields"`
}

// The page.updated field names.
const (
	FieldTitle   = "title"
	FieldParent  = "parent"
	FieldOrder   = "order"
	FieldContent = "content"
	FieldShare   = "share"
)

func tsPtr(t pgtype.Timestamptz) *time.Time {
	if !t.Valid {
		return nil
	}
	v := t.Time
	return &v
}

// metaRow is every sqlc row that carries exactly the page metadata columns
// (pages.sql selects them in one order), so one conversion serves them all.
type metaRow interface {
	dbq.ListProjectPagesRow | dbq.GetPageMetaRow | dbq.LockPageRow | dbq.InsertPageRow | dbq.UpdatePageMetaRow |
		dbq.RestorePageRow | dbq.ListProjectTrashPagesRow | dbq.UpdatePageContentRow | dbq.SetPageShareRow
}

// toMeta converts a metadata row: the one place that copies its fields.
func toMeta[R metaRow](row R) Meta {
	r := dbq.ListProjectPagesRow(row)
	return Meta{
		ID: r.ID, ProjectID: r.ProjectID, ParentID: r.ParentID, Title: r.Title, SortKey: r.SortKey,
		Version: r.Version, ContentRev: r.ContentRev, HasContent: r.HasContent, IsPublic: r.IsPublic,
		CreatedBy: r.CreatedBy, CreatedAt: r.CreatedAt.Time, UpdatedBy: r.UpdatedBy, UpdatedAt: r.UpdatedAt.Time,
		ContentUpdatedBy: r.ContentUpdatedBy, ContentUpdatedAt: tsPtr(r.ContentUpdatedAt),
	}
}

// LoadProjectAny returns the live pages of a project: the snapshot's pages
// array (projects.Loaders.Pages), read in the snapshot's transaction.
func LoadProjectAny(ctx context.Context, q *dbq.Queries, projectID uuid.UUID) ([]any, error) {
	rows, err := q.ListProjectPages(ctx, projectID)
	if err != nil {
		return nil, fmt.Errorf("pages: list: %w", err)
	}
	out := make([]any, len(rows))
	for i, r := range rows {
		out[i] = toMeta(r)
	}
	return out, nil
}

// keptFormat are the format characters (Cf) a title keeps (controller
// ruling): the zero-width joiner (emoji sequences), the zero-width
// non-joiner (Persian and other scripts) and the left-to-right and
// right-to-left marks. Embeddings, overrides and isolates are dropped.
func keptFormat(r rune) bool {
	switch r {
	case '\u200D', '\u200C', '\u200E', '\u200F':
		return true
	}
	return false
}

// NormalizeTitle makes a title one plain line: control characters (NUL, tab,
// line breaks) and the Unicode line and paragraph separators (U+2028,
// U+2029) become spaces; format characters (Cf: bidi embeddings, overrides
// and isolates, zero-width space, BOM, soft hyphen, tags) are dropped,
// except keptFormat. Then it trims and checks MaxTitleChars runes. The empty
// title is allowed (shown as "Tanpa judul").
func NormalizeTitle(s string) (string, *httpx.Error) {
	t := strings.TrimSpace(strings.Map(func(r rune) rune {
		switch {
		case unicode.IsControl(r), unicode.In(r, unicode.Zl, unicode.Zp):
			return ' '
		case unicode.Is(unicode.Cf, r) && !keptFormat(r):
			return -1
		}
		return r
	}, s))
	if utf8.RuneCountInString(t) > MaxTitleChars {
		return "", errInvalidPage()
	}
	return t, nil
}
