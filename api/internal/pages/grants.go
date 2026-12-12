package pages

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"pmapp/internal/auth"
	"pmapp/internal/db/dbq"
	"pmapp/internal/httpx"
	"pmapp/internal/projects"
)

func errCollabDisabled() *httpx.Error {
	return &httpx.Error{Status: http.StatusServiceUnavailable, Code: "collab_disabled", Message: "Edit bersama belum diaktifkan di server ini."}
}

func errNoSession() *httpx.Error {
	return &httpx.Error{Status: http.StatusUnauthorized, Code: "unauthenticated", Message: "Silakan masuk terlebih dahulu"}
}

// CollabToken is the answer of POST /api/pages/{id}/collab-token.
type CollabToken struct {
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expires_at"`
	URL       string    `json:"url"`      // the collab WebSocket path, same origin
	Document  string    `json:"document"` // "page:<id>"
	Mode      string    `json:"mode"`     // "write" | "read"
}

// issueCollabToken runs in one transaction (§5.6.3): the session is still
// live and its user active, locked FOR KEY SHARE so that a logout,
// deactivation or password reset either waits for this grant (and then
// deletes it) or has already removed the session (401); the page is live and
// visible (else 404 page_not_found, identical for hidden and unknown), the
// mode is write unless the project is archived, the grant of (page, user,
// session) is upserted for GrantTTL (P4), and the token is signed.
func issueCollabToken(ctx context.Context, tx pgx.Tx, secret []byte, user auth.User, id uuid.UUID, now time.Time) (CollabToken, error) {
	q := dbq.New(tx)
	if _, err := q.LockLiveSession(ctx, dbq.LockLiveSessionParams{SessionID: user.SessionID, UserID: user.ID}); errors.Is(err, pgx.ErrNoRows) {
		return CollabToken{}, errNoSession()
	} else if err != nil {
		return CollabToken{}, fmt.Errorf("pages: session: %w", err)
	}
	page, err := q.GetLivePageForGrant(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return CollabToken{}, ErrPageNotFound()
	}
	if err != nil {
		return CollabToken{}, fmt.Errorf("pages: grant page: %w", err)
	}
	if e := projects.Require(ctx, q, user, page.ProjectID); e != nil {
		if e.Status == http.StatusNotFound {
			return CollabToken{}, ErrPageNotFound()
		}
		return CollabToken{}, e
	}
	mode, m := GrantWrite, tokenModeWrite
	if page.Archived {
		mode, m = GrantRead, tokenModeRead
	}
	gid, err := uuid.NewV7()
	if err != nil {
		return CollabToken{}, err
	}
	if err := q.UpsertCollabGrant(ctx, dbq.UpsertCollabGrantParams{
		ID: gid, PageID: id, ProjectID: page.ProjectID, UserID: user.ID, SessionID: user.SessionID,
		Mode: mode, ExpiresAt: pgtype.Timestamptz{Time: now.Add(GrantTTL), Valid: true},
	}); err != nil {
		return CollabToken{}, fmt.Errorf("pages: upsert grant: %w", err)
	}
	exp := now.Add(CollabTokenTTL).Unix()
	tok := SignCollabToken(secret, CollabClaims{
		PageID: id, ProjectID: page.ProjectID, UserID: user.ID, SessionID: user.SessionID,
		Mode: m, Exp: exp, JTI: newJTI(),
	})
	return CollabToken{Token: tok, ExpiresAt: time.Unix(exp, 0).UTC(), URL: "/collab", Document: "page:" + id.String(), Mode: mode}, nil
}

// CheckPair is one (page, user, session) of POST /internal/collab/check;
// ids are kept as sent and echoed back.
type CheckPair struct {
	PageID, UserID, SessionID string
}

// triple identifies one collab_grants row (P4).
type triple struct{ page, user, session uuid.UUID }

// checkModes returns each pair's mode (G76, P4). In one transaction it
// locks the pairs' existing grants (in id order), evaluates every pair after
// that, extends the locked grants of write/read pairs to now + GrantTTL with
// that mode, and deletes the locked grants of none pairs. One exception: a
// live write grant answered read (the project was archived) is left as it
// is, mode and expiry. Collab closes the writers on that answer and then
// saves what they had typed, which needs the write grant (G24); it runs out
// at its old expiry. A grant re-issued
// meanwhile is therefore either waited for and seen, or left alone. A pair
// whose ids are not UUIDs is none. check never creates a grant.
func checkModes(ctx context.Context, tx pgx.Tx, pairs []CheckPair, now time.Time) ([]string, error) {
	modes := make([]string, len(pairs))
	var idx []int
	var pageIDs, userIDs, sessionIDs []uuid.UUID
	for i, p := range pairs {
		modes[i] = GrantNone
		pg, e1 := uuid.Parse(p.PageID)
		us, e2 := uuid.Parse(p.UserID)
		se, e3 := uuid.Parse(p.SessionID)
		if e1 != nil || e2 != nil || e3 != nil {
			continue
		}
		idx = append(idx, i)
		pageIDs, userIDs, sessionIDs = append(pageIDs, pg), append(userIDs, us), append(sessionIDs, se)
	}
	if len(idx) == 0 {
		return modes, nil
	}
	q := dbq.New(tx)
	locked, err := q.LockCollabGrants(ctx, dbq.LockCollabGrantsParams{PageIds: pageIDs, UserIds: userIDs, SessionIds: sessionIDs})
	if err != nil {
		return nil, fmt.Errorf("pages: lock grants: %w", err)
	}
	grant := make(map[triple]dbq.LockCollabGrantsRow, len(locked))
	for _, g := range locked {
		grant[triple{g.PageID, g.UserID, g.SessionID}] = g
	}
	rows, err := q.CheckCollabPairs(ctx, dbq.CheckCollabPairsParams{PageIds: pageIDs, UserIds: userIDs, SessionIds: sessionIDs})
	if err != nil {
		return nil, fmt.Errorf("pages: check: %w", err)
	}
	var keep, drop []uuid.UUID
	var keepModes []string
	seen := map[uuid.UUID]bool{}
	for _, r := range rows {
		k := int(r.Idx) - 1 // WITH ORDINALITY counts from 1
		if k < 0 || k >= len(idx) {
			continue
		}
		modes[idx[k]] = r.Mode
		g, ok := grant[triple{pageIDs[k], userIDs[k], sessionIDs[k]}]
		if !ok || seen[g.ID] {
			continue
		}
		seen[g.ID] = true
		switch {
		case r.Mode == GrantNone:
			drop = append(drop, g.ID)
		case r.Mode == GrantRead && g.Mode == GrantWrite:
			// archived: the last saves still need the write grant
		default:
			keep, keepModes = append(keep, g.ID), append(keepModes, r.Mode)
		}
	}
	if len(keep) > 0 {
		if err := q.ExtendCollabGrants(ctx, dbq.ExtendCollabGrantsParams{
			ExpiresAt: pgtype.Timestamptz{Time: now.Add(GrantTTL), Valid: true}, Ids: keep, Modes: keepModes,
		}); err != nil {
			return nil, fmt.Errorf("pages: extend grants: %w", err)
		}
	}
	if len(drop) > 0 {
		if err := q.DeleteCollabGrantsByID(ctx, drop); err != nil {
			return nil, fmt.Errorf("pages: delete grants: %w", err)
		}
	}
	return modes, nil
}
