package items

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"

	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
)

// A task has up to MaxRequesters requesters (migration 0035, table
// item_requesters), unique by email (case-insensitive). work_items.requester_name
// and requester_email always mirror the FIRST one: the lean Row, the filter,
// the analytics and the previous api image keep reading a single requester.

// MaxRequesters is the cap on requesters of one task.
const MaxRequesters = 10

// MsgTooManyRequesters is the message of 422 too_many_requesters.
const MsgTooManyRequesters = "Maksimal 10 pemohon."

// RequesterInput is one requester in a create or PATCH body.
type RequesterInput struct {
	Name  string `json:"name"`
	Email string `json:"email"`
}

// RequestersChange is what a PATCH or an accept did to a task's requesters.
// Survivors is how many of the requesters before are still there.
type RequestersChange struct {
	Added, Removed []RequesterInput
	Survivors      int
}

// Changed reports whether anything was added or removed.
func (c RequestersChange) Changed() bool { return len(c.Added)+len(c.Removed) > 0 }

func errTooManyRequesters() *httpx.Error {
	return unprocessable("too_many_requesters", MsgTooManyRequesters)
}

func errDuplicateRequester() *httpx.Error {
	return unprocessable("duplicate_requester", "Email pemohon tidak boleh sama.")
}

// ErrIntakeSingleRequester is 422 for more than one requester on an intake
// request: it keeps its single requester until it is accepted.
func ErrIntakeSingleRequester() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnprocessableEntity, Code: "intake_single_requester",
		Message: "Permintaan masuk hanya punya satu pemohon."}
}

// NormalizeRequesters validates a list from a body: every entry needs a valid
// email (lower-cased), names are trimmed (at most 100 characters; an empty one
// stays empty, callers fill it), emails are unique ignoring case and there
// are at most MaxRequesters. An empty list is valid (no requester).
func NormalizeRequesters(in []RequesterInput) ([]RequesterInput, error) {
	if len(in) > MaxRequesters {
		return nil, errTooManyRequesters()
	}
	out := make([]RequesterInput, 0, len(in))
	seen := map[string]bool{}
	for _, r := range in {
		email, err := NormalizeRequesterEmail(r.Email)
		if err != nil {
			return nil, err
		}
		if email == "" {
			return nil, errInvalidEmail()
		}
		name := strings.TrimSpace(r.Name)
		if utf8.RuneCountInString(name) > maxRequesterName {
			return nil, unprocessable("invalid_requester_name", "Nama pemohon maksimal 100 karakter")
		}
		if seen[email] {
			return nil, errDuplicateRequester()
		}
		seen[email] = true
		out = append(out, RequesterInput{Name: name, Email: email})
	}
	return out, nil
}

// fillNames gives an entry without a name the name its address already has
// in have, else the part before the "@".
func fillNames(want []RequesterInput, have []RequesterInput) []RequesterInput {
	out := make([]RequesterInput, len(want))
	for i, w := range want {
		if w.Name == "" {
			for _, h := range have {
				if h.Email == w.Email {
					w.Name = h.Name
				}
			}
			if w.Name == "" {
				w.Name = localPart(w.Email)
			}
		}
		out[i] = w
	}
	return out
}

// mirror is the name and email work_items keeps for the first requester.
func mirror(list []RequesterInput) (name, email *string) {
	if len(list) == 0 {
		return nil, nil
	}
	n, e := list[0].Name, list[0].Email
	return &n, &e
}

// Requesters returns the task's requesters in list order.
func Requesters(ctx context.Context, q *dbq.Queries, itemID uuid.UUID) ([]RequesterInput, error) {
	rows, err := q.ListItemRequesters(ctx, []uuid.UUID{itemID})
	if err != nil {
		return nil, fmt.Errorf("items: list requesters: %w", err)
	}
	out := make([]RequesterInput, len(rows))
	for i, r := range rows {
		out[i] = RequesterInput{Name: r.Name, Email: r.Email}
	}
	return out, nil
}

// writeRequesters makes the stored list equal want (already normalized and
// named): new addresses are inserted, kept ones renamed and re-ordered,
// missing ones deleted, with their links revoked and their answer in the
// pending round dropped. The caller holds the item lock and updates the
// mirror columns of work_items itself.
func writeRequesters(ctx context.Context, q *dbq.Queries, itemID uuid.UUID, have, want []RequesterInput) (RequestersChange, error) {
	var ch RequestersChange
	haveBy := map[string]RequesterInput{}
	for _, h := range have {
		haveBy[h.Email] = h
	}
	wantBy := map[string]bool{}
	for i, w := range want {
		wantBy[w.Email] = true
		if _, ok := haveBy[w.Email]; ok {
			ch.Survivors++
			if err := q.UpdateItemRequester(ctx, dbq.UpdateItemRequesterParams{ItemID: itemID, Email: w.Email, Name: w.Name, Position: int16(i)}); err != nil {
				return ch, fmt.Errorf("items: update requester: %w", err)
			}
			continue
		}
		id, err := uuid.NewV7()
		if err != nil {
			return ch, err
		}
		if err := q.InsertItemRequester(ctx, dbq.InsertItemRequesterParams{ID: id, ItemID: itemID, Name: w.Name, Email: w.Email, Position: int16(i)}); err != nil {
			return ch, fmt.Errorf("items: insert requester: %w", err)
		}
		ch.Added = append(ch.Added, w)
	}
	for _, h := range have {
		if wantBy[h.Email] {
			continue
		}
		if err := q.DeleteItemRequester(ctx, dbq.DeleteItemRequesterParams{ItemID: itemID, Email: h.Email}); err != nil {
			return ch, fmt.Errorf("items: delete requester: %w", err)
		}
		if err := q.RevokeRequesterLinksFor(ctx, dbq.RevokeRequesterLinksForParams{ItemID: itemID, Email: h.Email}); err != nil {
			return ch, err
		}
		if err := q.DeleteConfirmationAcksOf(ctx, dbq.DeleteConfirmationAcksOfParams{ItemID: itemID, Email: h.Email}); err != nil {
			return ch, err
		}
		ch.Removed = append(ch.Removed, h)
	}
	return ch, nil
}

// sameList reports whether a and b hold the same entries in the same order.
func sameList(a, b []RequesterInput) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// requesterActivities turns a change into activity rows: one requester
// replaced by another is the older requester_changed (from/to), a renamed
// one too; otherwise requester_added / requester_removed, one row each.
func requesterActivities(have, want []RequesterInput, ch RequestersChange) []activityEntry {
	var acts []activityEntry
	pair := func(r RequesterInput) map[string]string { return map[string]string{"name": r.Name, "email": r.Email} }
	if len(ch.Added) == 1 && len(ch.Removed) == 1 {
		acts = append(acts, activityEntry{"requester_changed", map[string]any{"from": pair(ch.Removed[0]), "to": pair(ch.Added[0])}})
	} else {
		for _, r := range ch.Removed {
			acts = append(acts, activityEntry{"requester_removed", pair(r)})
		}
		for _, r := range ch.Added {
			acts = append(acts, activityEntry{"requester_added", pair(r)})
		}
	}
	// Renamed ones (same address).
	haveBy := map[string]RequesterInput{}
	for _, h := range have {
		haveBy[h.Email] = h
	}
	for _, w := range want {
		if h, ok := haveBy[w.Email]; ok && h.Name != w.Name {
			acts = append(acts, activityEntry{"requester_changed", map[string]any{"from": pair(h), "to": pair(w)}})
		}
	}
	return acts
}

// diffRequesters is the change from have to want, without writing anything.
func diffRequesters(have, want []RequesterInput) RequestersChange {
	var ch RequestersChange
	in := func(list []RequesterInput, email string) bool {
		for _, r := range list {
			if r.Email == email {
				return true
			}
		}
		return false
	}
	for _, w := range want {
		if in(have, w.Email) {
			ch.Survivors++
		} else {
			ch.Added = append(ch.Added, w)
		}
	}
	for _, h := range have {
		if !in(want, h.Email) {
			ch.Removed = append(ch.Removed, h)
		}
	}
	return ch
}

// ReconcileRequesters makes item_requesters agree with the mirror columns of
// work_items after a window in which the previous image ran on this schema
// (a rollback): that image reads and writes only requester_name/requester_email,
// so a task it created has no list yet and a task whose requester it changed or
// cleared has a stale first entry. The first entry follows the mirror: a changed
// address replaces it (its links are revoked), a cleared one removes it.
// Safe to run at every start; it returns how many tasks it touched.
func ReconcileRequesters(ctx context.Context, tx pgx.Tx) (int, error) {
	n := 0
	tag, err := tx.Exec(ctx, `
		WITH stale AS (
			SELECT r.id, r.item_id, r.email FROM item_requesters r
			JOIN work_items w ON w.id = r.item_id
			WHERE r.position = 0 AND r.email IS DISTINCT FROM NULLIF(w.requester_email::text, '')::citext
		), acks AS (
			DELETE FROM confirmation_acks a USING confirmations c, stale s
			WHERE c.item_id = s.item_id AND c.status = 'pending' AND a.confirmation_id = c.id AND a.email = s.email
		), links AS (
			UPDATE requester_links l SET revoked_at = now() FROM stale s
			WHERE l.item_id = s.item_id AND l.email = s.email AND l.revoked_at IS NULL
		)
		DELETE FROM item_requesters WHERE id IN (SELECT id FROM stale)`)
	if err != nil {
		return 0, fmt.Errorf("items: reconcile requesters (stale): %w", err)
	}
	n += int(tag.RowsAffected())
	tag, err = tx.Exec(ctx, `
		INSERT INTO item_requesters (id, item_id, name, email, position, created_at)
		SELECT gen_random_uuid(), w.id,
		       COALESCE(NULLIF(btrim(w.requester_name), ''), split_part(lower(w.requester_email::text), '@', 1)),
		       lower(w.requester_email::text), 0, now()
		FROM work_items w
		WHERE w.requester_email IS NOT NULL AND w.requester_email::text <> '' AND w.deleted_at IS NULL
		  AND NOT EXISTS (SELECT 1 FROM item_requesters r WHERE r.item_id = w.id AND r.email = w.requester_email)`)
	if err != nil {
		return n, fmt.Errorf("items: reconcile requesters (missing): %w", err)
	}
	return n + int(tag.RowsAffected()), nil
}
