package pages

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"pmapp/internal/db/dbq"
	"pmapp/internal/rank"
)

// resolvePosition computes a page's sort_key among the live siblings under
// parentID (nil = top level) of projectID. Clients never send a sort_key;
// they send after_id and/or before_id, ids of such siblings:
//   - neither: after the last sibling;
//   - after_id: between it and the next sibling;
//   - before_id: between the previous sibling and it;
//   - both (P29): both must be siblings with after < before; adjacency is not
//     required. When siblings lie between them, the page goes right after
//     after_id (between it and the next sibling), so its key never collides
//     with a sibling's.
//
// self is the page being moved (nil on create): it is never its own
// neighbour, and when it already sits under parentID inside the requested
// bounds (for both anchors: anywhere between them) its current key is kept,
// so re-sending the same position changes nothing. Anything else is 422
// invalid_position. The caller holds the project lock, so the siblings
// cannot move meanwhile.
func resolvePosition(ctx context.Context, q *dbq.Queries, projectID uuid.UUID, parentID, afterID, beforeID, self *uuid.UUID) (string, error) {
	except := uuid.Nil
	if self != nil {
		except = *self
		if (afterID != nil && *afterID == *self) || (beforeID != nil && *beforeID == *self) {
			return "", errInvalidPosition()
		}
	}
	sibling := func(id uuid.UUID) (string, error) {
		k, err := q.GetSiblingSortKey(ctx, dbq.GetSiblingSortKeyParams{ID: id, ProjectID: projectID, ParentID: parentID})
		if errors.Is(err, pgx.ErrNoRows) {
			return "", errInvalidPosition()
		}
		return k, err
	}
	// noRow turns "no such sibling" into the open bound "".
	noRow := func(k string, err error) (string, error) {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", nil
		}
		return k, err
	}
	var lo, hi string
	var err error
	switch {
	case afterID != nil && beforeID != nil:
		if lo, err = sibling(*afterID); err != nil {
			return "", err
		}
		if hi, err = sibling(*beforeID); err != nil {
			return "", err
		}
		if lo >= hi {
			return "", errInvalidPosition()
		}
	case afterID != nil:
		if lo, err = sibling(*afterID); err != nil {
			return "", err
		}
		if hi, err = noRow(q.NextSiblingSortKey(ctx, dbq.NextSiblingSortKeyParams{
			ProjectID: projectID, ParentID: parentID, ExceptID: except, AfterKey: lo})); err != nil {
			return "", err
		}
	case beforeID != nil:
		if hi, err = sibling(*beforeID); err != nil {
			return "", err
		}
		if lo, err = noRow(q.PrevSiblingSortKey(ctx, dbq.PrevSiblingSortKeyParams{
			ProjectID: projectID, ParentID: parentID, ExceptID: except, BeforeKey: hi})); err != nil {
			return "", err
		}
	default:
		if lo, err = noRow(q.LastSiblingSortKey(ctx, dbq.LastSiblingSortKeyParams{
			ProjectID: projectID, ParentID: parentID, ExceptID: except})); err != nil {
			return "", err
		}
	}
	// Already inside the requested bounds under this parent: keep the key.
	if self != nil {
		cur, err := noRow(q.GetSiblingSortKey(ctx, dbq.GetSiblingSortKeyParams{ID: *self, ProjectID: projectID, ParentID: parentID}))
		if err != nil {
			return "", err
		}
		if cur != "" && cur > lo && (hi == "" || cur < hi) {
			return cur, nil
		}
	}
	// Both anchors with siblings between them: go right after after_id, so
	// the new key never equals a sibling's.
	if afterID != nil && beforeID != nil {
		next, err := noRow(q.NextSiblingSortKey(ctx, dbq.NextSiblingSortKeyParams{
			ProjectID: projectID, ParentID: parentID, ExceptID: except, AfterKey: lo}))
		if err != nil {
			return "", err
		}
		if next != "" && next < hi {
			hi = next
		}
	}
	key, err := rank.Between(lo, hi)
	if errors.Is(err, rank.ErrInvalid) {
		return "", errInvalidPosition()
	}
	return key, err
}
