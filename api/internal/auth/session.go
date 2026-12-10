package auth

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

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

// User is the authenticated principal, also the JSON shape returned by login and /api/me.
type User struct {
	ID                 uuid.UUID `json:"id"`
	Email              string    `json:"email"`
	Name               string    `json:"name"`
	Handle             string    `json:"handle"`
	Role               string    `json:"role"`
	AvatarColor        string    `json:"avatar_color"`
	Theme              string    `json:"theme"`
	EmailNotifications bool      `json:"email_notifications"`
}

// Sessions stores opaque session tokens (SHA-256 hash only) in PostgreSQL.
type Sessions struct{ pool *pgxpool.Pool }

func NewSessions(pool *pgxpool.Pool) *Sessions { return &Sessions{pool: pool} }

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

// Lookup resolves a raw token to its user. When the last slide is older than a day it
// extends expires_at to 30 days from now and bumps last_seen_at (one write per day at most).
func (s *Sessions) Lookup(ctx context.Context, raw string) (User, error) {
	if raw == "" {
		return User{}, ErrUnauthenticated
	}
	q := dbq.New(s.pool)
	row, err := q.GetSessionUser(ctx, token.Hash(raw))
	if errors.Is(err, pgx.ErrNoRows) {
		return User{}, ErrUnauthenticated
	}
	if err != nil {
		return User{}, err
	}
	if time.Since(row.LastSeenAt.Time) > slideAfter {
		if err := q.SlideSession(ctx, row.SessionID); err != nil {
			return User{}, err
		}
	}
	return User{
		ID: row.UserID, Email: row.Email, Name: row.Name, Handle: row.Handle, Role: row.Role,
		AvatarColor: row.AvatarColor, Theme: row.Theme, EmailNotifications: row.EmailNotifications,
	}, nil
}

// Revoke deletes the session for raw. An unknown token is not an error.
func (s *Sessions) Revoke(ctx context.Context, raw string) error {
	return dbq.New(s.pool).DeleteSessionByHash(ctx, token.Hash(raw))
}

// RevokeAllForUser deletes every session of a user inside the caller's transaction
// (password change, deactivation).
func (s *Sessions) RevokeAllForUser(ctx context.Context, tx pgx.Tx, userID uuid.UUID) error {
	return dbq.New(tx).DeleteSessionsForUser(ctx, userID)
}
