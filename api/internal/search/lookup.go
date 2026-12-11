package search

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/items"
)

// lookupSQL resolves a key ("BIL-142" as $2 'BIL', $3 142) to the item and
// its project for user $1. Any non-deleted item of a visible project: archived
// items, intake requests and items of archived projects included. Visibility
// is the inlined pm_visible_project_ids join; an invisible key reads exactly
// like a missing one.
const lookupSQL = `
SELECT w.id, p.id, p.key, p.name, p.emoji
FROM work_items w
JOIN projects p ON p.id = w.project_id
JOIN pm_visible_project_ids($1::uuid) v ON v.project_id = w.project_id
WHERE p.key = $2::text AND w.number = $3::int AND w.deleted_at IS NULL`

// LookupResult is the body of GET /api/items/lookup.
type LookupResult struct {
	Item    items.FullDTO `json:"item"`
	Project ProjectRef    `json:"project"`
}

func itemNotFound() *httpx.Error {
	return &httpx.Error{Status: http.StatusNotFound, Code: "item_not_found", Message: "Task tidak ditemukan"}
}

// lookup serves GET /api/items/lookup?key=BIL-142: the FullDTO and project of
// a visible, non-deleted item in any state. A malformed, unknown, deleted or
// invisible key is 404 item_not_found, all alike.
func (h *Handlers) lookup(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserFrom(r.Context())
	if !h.lookupLimiter.Allow(user.ID.String()) {
		httpx.WriteError(w, errRateLimited())
		return
	}
	k, ok := parseKey(r.URL.Query().Get("key"))
	if !ok {
		httpx.WriteError(w, itemNotFound())
		return
	}
	var out LookupResult
	err := h.readTx(r.Context(), func(ctx context.Context, tx pgx.Tx) error {
		var id uuid.UUID
		err := tx.QueryRow(ctx, lookupSQL, user.ID, k.project, k.number).
			Scan(&id, &out.Project.ID, &out.Project.Key, &out.Project.Name, &out.Project.Emoji)
		if errors.Is(err, pgx.ErrNoRows) {
			return itemNotFound()
		}
		if err != nil {
			return fmt.Errorf("search: lookup: %w", err)
		}
		out.Item, err = items.LoadFull(ctx, dbq.New(tx), id)
		if errors.Is(err, items.ErrNotFound) {
			return itemNotFound()
		}
		return err
	})
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, out)
}
