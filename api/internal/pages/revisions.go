package pages

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/projects"
)

// Editor is one editor of a revision.
type Editor struct {
	ID   uuid.UUID `json:"id"`
	Name string    `json:"name"`
}

// Revision is one entry of GET /api/pages/{id}/revisions.
type Revision struct {
	ID        uuid.UUID `json:"id"`
	CreatedAt time.Time `json:"created_at"`
	Editors   []Editor  `json:"editors"`
}

// RevisionRef identifies a previewed revision.
type RevisionRef struct {
	ID        uuid.UUID `json:"id"`
	PageID    uuid.UUID `json:"page_id"`
	CreatedAt time.Time `json:"created_at"`
}

// requireLivePage checks that the page is live and its project visible to
// the user; anything else is 404 page_not_found (P21: hidden, deleted and
// purged pages alike). It returns the page's project id.
func requireLivePage(ctx context.Context, q *dbq.Queries, user auth.User, id uuid.UUID) (uuid.UUID, error) {
	row, err := q.GetPageMeta(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, ErrPageNotFound()
	}
	if err != nil {
		return uuid.Nil, err
	}
	if e := projects.Require(ctx, q, user, row.ProjectID); e != nil {
		if e.Status == http.StatusNotFound {
			return uuid.Nil, ErrPageNotFound()
		}
		return uuid.Nil, e
	}
	return row.ProjectID, nil
}

// listRevisions returns a live page's revisions, newest first (at most 200,
// as many as are kept), each with its editors by name in editor order;
// editor ids without a user row are omitted.
func listRevisions(ctx context.Context, q *dbq.Queries, user auth.User, id uuid.UUID) ([]Revision, error) {
	if _, err := requireLivePage(ctx, q, user, id); err != nil {
		return nil, err
	}
	rows, err := q.ListPageRevisions(ctx, id)
	if err != nil {
		return nil, fmt.Errorf("pages: revisions: %w", err)
	}
	var ids []uuid.UUID
	for _, r := range rows {
		ids = append(ids, r.EditorIds...)
	}
	names := map[uuid.UUID]string{}
	if len(ids) > 0 {
		us, err := q.ListUserNames(ctx, ids)
		if err != nil {
			return nil, fmt.Errorf("pages: editor names: %w", err)
		}
		for _, u := range us {
			names[u.ID] = u.Name
		}
	}
	out := make([]Revision, 0, len(rows))
	for _, r := range rows {
		rev := Revision{ID: r.ID, CreatedAt: r.CreatedAt.Time, Editors: []Editor{}}
		for _, eid := range r.EditorIds {
			if name, ok := names[eid]; ok {
				rev.Editors = append(rev.Editors, Editor{ID: eid, Name: name})
			}
		}
		out = append(out, rev)
	}
	return out, nil
}

// getRevision returns one revision and its content, when its page is live
// and visible (else 404 page_not_found, like an unknown revision).
func getRevision(ctx context.Context, q *dbq.Queries, user auth.User, id uuid.UUID) (RevisionRef, json.RawMessage, error) {
	r, err := q.GetPageRevision(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return RevisionRef{}, nil, ErrPageNotFound()
	}
	if err != nil {
		return RevisionRef{}, nil, err
	}
	if _, err := requireLivePage(ctx, q, user, r.PageID); err != nil {
		return RevisionRef{}, nil, err
	}
	return RevisionRef{ID: r.ID, PageID: r.PageID, CreatedAt: r.CreatedAt.Time}, r.Content, nil
}
