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

func errRateLimited() *httpx.Error {
	return &httpx.Error{Status: http.StatusTooManyRequests, Code: "rate_limited", Message: "Terlalu banyak permintaan. Coba lagi sebentar lagi."}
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

// issueCollabToken runs in one transaction (§5.6.3): the page is live and
// visible (else 404 page_not_found, identical for hidden and unknown), the
// mode is write unless the project is archived, the grant of (page, user,
// session) is upserted for GrantTTL (P4), and the token is signed.
func issueCollabToken(ctx context.Context, tx pgx.Tx, secret []byte, user auth.User, id uuid.UUID, now time.Time) (CollabToken, error) {
	q := dbq.New(tx)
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

// checkModes returns each pair's mode (G76, P4) and, in the same
// transaction, extends the live grants of write/read pairs to now +
// GrantTTL with that mode and deletes the grants of none pairs. A pair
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
	rows, err := q.CheckCollabPairs(ctx, dbq.CheckCollabPairsParams{PageIds: pageIDs, UserIds: userIDs, SessionIds: sessionIDs})
	if err != nil {
		return nil, fmt.Errorf("pages: check: %w", err)
	}
	var keep, drop struct {
		pages, users, sessions []uuid.UUID
		modes                  []string
	}
	for _, r := range rows {
		k := int(r.Idx) - 1 // WITH ORDINALITY counts from 1
		if k < 0 || k >= len(idx) {
			continue
		}
		modes[idx[k]] = r.Mode
		if r.Mode == GrantNone {
			drop.pages, drop.users, drop.sessions = append(drop.pages, pageIDs[k]), append(drop.users, userIDs[k]), append(drop.sessions, sessionIDs[k])
			continue
		}
		keep.pages, keep.users, keep.sessions = append(keep.pages, pageIDs[k]), append(keep.users, userIDs[k]), append(keep.sessions, sessionIDs[k])
		keep.modes = append(keep.modes, r.Mode)
	}
	if len(keep.pages) > 0 {
		if err := q.ExtendCollabGrants(ctx, dbq.ExtendCollabGrantsParams{
			ExpiresAt: pgtype.Timestamptz{Time: now.Add(GrantTTL), Valid: true},
			PageIds:   keep.pages, UserIds: keep.users, SessionIds: keep.sessions, Modes: keep.modes,
		}); err != nil {
			return nil, fmt.Errorf("pages: extend grants: %w", err)
		}
	}
	if len(drop.pages) > 0 {
		if err := q.DeleteCollabGrantPairs(ctx, dbq.DeleteCollabGrantPairsParams{
			PageIds: drop.pages, UserIds: drop.users, SessionIds: drop.sessions,
		}); err != nil {
			return nil, fmt.Errorf("pages: delete grants: %w", err)
		}
	}
	return modes, nil
}
