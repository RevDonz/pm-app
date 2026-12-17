package auth

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"pmapp/internal/audit"
	"pmapp/internal/db"
	"pmapp/internal/db/dbq"
	"pmapp/internal/token"
)

const (
	CookieName = "pm_session"
	sessionTTL = 30 * 24 * time.Hour
	slideAfter = 24 * time.Hour
)

// ErrUnauthenticated means the token is unknown, expired, revoked, or its user is deactivated.
var ErrUnauthenticated = errors.New("auth: unauthenticated")

// Personal API token errors (spec §5.8.2). ErrTokenInvalid covers a malformed
// value, a bad checksum, an unknown or revoked token, a deactivated owner and a
// password changed since the token was made (401 invalid_token); ErrTokenExpired
// is a live token past expires_at (401 token_expired).
var (
	ErrTokenInvalid = errors.New("auth: invalid api token")
	ErrTokenExpired = errors.New("auth: api token expired")
)

// API token scopes; write includes read.
const (
	ScopeRead  = "read"
	ScopeWrite = "write"
)

// TokenGrant is what a personal API token allows, attached to the principal of
// a token request. ProjectIDs is a set (unordered, no duplicates) and empty
// when AllProjects; a per-project token whose projects are all gone has
// AllProjects false and no ProjectIDs, and reads nothing.
type TokenGrant struct {
	ID          uuid.UUID
	Scope       string
	AllProjects bool
	ProjectIDs  []uuid.UUID
}

// User is the authenticated principal, also the JSON shape returned by login and /api/me.
type User struct {
	ID                 uuid.UUID `json:"id"`
	Email              string    `json:"email"`
	Name               string    `json:"name"`
	Handle             string    `json:"handle"`
	Role               string    `json:"role"`
	AvatarColor        string    `json:"avatar_color"`
	Theme              string    `json:"theme"`
	EmailNotifications bool      `json:"email_notifications"` // legacy, kept one release; = len(EmailNotifyKinds) > 0
	EmailNotifyKinds   []string  `json:"email_notify_kinds"`  // never nil
	// Token is set only for a request authenticated by a personal API token
	// (Role is then always "member", G80); nil for a session. Never serialised.
	Token *TokenGrant `json:"-"`
	// SessionID is the session the request authenticated with: set only by
	// RequireUser, never serialised. uuid.Nil for a principal without a
	// session (P8, a token principal too): collab tokens are bound to a
	// session and refuse it.
	SessionID uuid.UUID `json:"-"`
}

// ActorLabel is the label of the user's actions in activities and events:
// "{Name} (API)" for a request through a personal API token (G36), else the
// name. A comment's author label stays the plain name (a comment through a
// token is the owner's comment).
func (u User) ActorLabel() string {
	if u.Token != nil {
		return u.Name + " (API)"
	}
	return u.Name
}

// nonNil makes a nil slice encode as [] rather than null.
func nonNil(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

// LegacyEmailFlag is the value of the legacy email_notifications JSON key.
func LegacyEmailFlag(kinds []string) bool { return len(kinds) > 0 }

// NonNilKinds is nonNil for packages that build a User themselves.
func NonNilKinds(s []string) []string { return nonNil(s) }

// Sessions stores opaque session tokens (SHA-256 hash only) in PostgreSQL.
type Sessions struct {
	pool         *pgxpool.Pool
	cookieSecure bool
	tokenPolicy  *TokenPolicy // nil: every token principal is refused (WithTokenPolicy)
}

func NewSessions(pool *pgxpool.Pool) *Sessions { return &Sessions{pool: pool} }

// SetCookieSecure sets the Secure attribute of cookies written by SetCookie.
func (s *Sessions) SetCookieSecure(b bool) *Sessions { s.cookieSecure = b; return s }

// SetCookie writes the pm_session cookie; maxAge -1 clears it.
func (s *Sessions) SetCookie(w http.ResponseWriter, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name: CookieName, Value: value, Path: "/", MaxAge: maxAge,
		HttpOnly: true, Secure: s.cookieSecure, SameSite: http.SameSiteLaxMode,
	})
}

// Create starts a 30-day session and returns the raw token for the cookie.
func (s *Sessions) Create(ctx context.Context, userID uuid.UUID) (string, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return "", err
	}
	raw, hash := token.New()
	if err := dbq.New(s.pool).CreateSession(ctx, dbq.CreateSessionParams{ID: id, UserID: userID, TokenHash: hash}); err != nil {
		return "", err
	}
	return raw, nil
}

// CreateTx is Create inside the caller's transaction (sign-in writes its audit row with it).
func (s *Sessions) CreateTx(ctx context.Context, tx pgx.Tx, userID uuid.UUID) (string, error) {
	id, err := uuid.NewV7()
	if err != nil {
		return "", err
	}
	raw, hash := token.New()
	if err := dbq.New(tx).CreateSession(ctx, dbq.CreateSessionParams{ID: id, UserID: userID, TokenHash: hash}); err != nil {
		return "", err
	}
	return raw, nil
}

// Lookup resolves a raw token to its user. When the last slide is older than a day it
// extends expires_at to 30 days from now and bumps last_seen_at (one write per day at most);
// slid reports that, so the caller can re-issue the cookie with a fresh Max-Age.
func (s *Sessions) Lookup(ctx context.Context, raw string) (u User, slid bool, err error) {
	u, _, slid, err = s.LookupSession(ctx, raw)
	return u, slid, err
}

// LookupSession is Lookup that also returns the session's id, so a websocket
// can be tied to the one session it was opened with.
func (s *Sessions) LookupSession(ctx context.Context, raw string) (u User, sessionID uuid.UUID, slid bool, err error) {
	if raw == "" {
		return User{}, uuid.Nil, false, ErrUnauthenticated
	}
	q := dbq.New(s.pool)
	row, err := q.GetSessionUser(ctx, token.Hash(raw))
	if errors.Is(err, pgx.ErrNoRows) {
		return User{}, uuid.Nil, false, ErrUnauthenticated
	}
	if err != nil {
		return User{}, uuid.Nil, false, err
	}
	if time.Since(row.LastSeenAt.Time) > slideAfter {
		if err := q.SlideSession(ctx, row.SessionID); err != nil {
			return User{}, uuid.Nil, false, err
		}
		slid = true
	}
	return User{
		ID: row.UserID, Email: row.Email, Name: row.Name, Handle: row.Handle, Role: row.Role,
		AvatarColor: row.AvatarColor, Theme: row.Theme, EmailNotifications: LegacyEmailFlag(row.EmailNotifyKinds), EmailNotifyKinds: nonNil(row.EmailNotifyKinds),
	}, row.SessionID, slid, nil
}

// SessionID re-checks raw without sliding it: the id of its session while
// the session is live and its user active, else ErrUnauthenticated. The
// websocket handshake uses it after register (one lookup already slid).
func (s *Sessions) SessionID(ctx context.Context, raw string) (uuid.UUID, error) {
	if raw == "" {
		return uuid.Nil, ErrUnauthenticated
	}
	row, err := dbq.New(s.pool).GetSessionUser(ctx, token.Hash(raw))
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, ErrUnauthenticated
	}
	if err != nil {
		return uuid.Nil, err
	}
	return row.SessionID, nil
}

// Revoke deletes the session for raw, with its collab grants, and returns its
// id (uuid.Nil when no row matched; an unknown token is not an error).
func (s *Sessions) Revoke(ctx context.Context, raw string) (uuid.UUID, error) {
	return s.revoke(ctx, raw, nil)
}

// RevokeAudited is Revoke for a logout: it also writes auth.logout (with the
// client ip) in the same transaction when a session was ended.
func (s *Sessions) RevokeAudited(ctx context.Context, raw, ip string) (uuid.UUID, error) {
	return s.revoke(ctx, raw, &ip)
}

func (s *Sessions) revoke(ctx context.Context, raw string, ip *string) (uuid.UUID, error) {
	var id uuid.UUID
	err := db.WithTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx) error {
		q := dbq.New(tx)
		var user uuid.UUID
		if ip != nil {
			if err := tx.QueryRow(ctx, `SELECT user_id FROM sessions WHERE token_hash = $1`, token.Hash(raw)).Scan(&user); err != nil {
				return err // pgx.ErrNoRows: nothing to revoke
			}
		}
		var err error
		if id, err = q.DeleteSessionByHash(ctx, token.Hash(raw)); err != nil {
			return err
		}
		if err := q.DeleteCollabGrantsForSession(ctx, id); err != nil {
			return err
		}
		if ip != nil {
			return audit.Log(ctx, tx, audit.Event{Action: "auth.logout", ActorID: user, IP: *ip, TargetType: "user", TargetID: user})
		}
		return nil
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return uuid.Nil, nil
	}
	if err != nil {
		return uuid.Nil, err
	}
	return id, nil
}

// Reasons RevokeAllForUser records on the user's API tokens
// (api_tokens.revoke_reason).
const (
	RevokedPassword    = "password"
	RevokedDeactivated = "deactivated"
)

// RevokeAllForUser ends everything that authenticates as the user, inside
// the caller's transaction (password change, deactivation): every session is
// deleted, then their collab grants, and every active API token is revoked
// with reason (RevokedPassword, RevokedDeactivated). The caller tells the
// live connections (DisconnectUser) after the commit. Sessions come first:
// issuing a collab token locks its session before it writes a grant. Call it
// after the statement that changed the users row: token creation locks that
// row, so a token being created is either seen here or never inserted.
func (s *Sessions) RevokeAllForUser(ctx context.Context, tx pgx.Tx, userID uuid.UUID, reason string) error {
	q := dbq.New(tx)
	if err := q.DeleteSessionsForUser(ctx, userID); err != nil {
		return err
	}
	if err := q.DeleteCollabGrantsForUser(ctx, userID); err != nil {
		return err
	}
	_, err := q.RevokeUserTokens(ctx, dbq.RevokeUserTokensParams{UserID: userID, Reason: reason})
	return err
}

// SessionMaxAge is the cookie Max-Age (seconds) for a fresh session.
const SessionMaxAge = int(sessionTTL / time.Second)
