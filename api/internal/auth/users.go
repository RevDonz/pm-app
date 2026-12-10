package auth

import (
	"context"
	"errors"
	"fmt"
	"net/mail"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"pmapp/internal/db/dbq"
)

// MinPasswordLen is the minimum accepted password length.
const MinPasswordLen = 8

var ErrEmailTaken = errors.New("auth: email already in use")

// avatarColors is the palette new users are assigned from (deterministic per id).
var avatarColors = []string{"#2563eb", "#7c3aed", "#db2777", "#dc2626", "#ea580c", "#ca8a04", "#16a34a", "#0d9488", "#0891b2", "#4f46e5"}

type NewUser struct {
	Email    string
	Name     string
	Password string
	Role     string // "admin" or "member"
}

// DeriveHandle lowercases name and replaces every character outside [a-z0-9] with "_".
// An empty name yields "user".
func DeriveHandle(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "user"
	}
	return b.String()
}

// ValidEmail reports whether s is a plain address like "name@host.tld".
func ValidEmail(s string) bool {
	a, err := mail.ParseAddress(s)
	if err != nil || a.Address != s || a.Name != "" {
		return false
	}
	at := strings.LastIndexByte(s, '@')
	return at > 0 && strings.Contains(s[at+1:], ".") && !strings.ContainsAny(s, " <>")
}

// CreateUser validates and inserts a user inside tx. The handle is derived from the
// name and de-duplicated with a numeric suffix. Returns the new user id.
func CreateUser(ctx context.Context, tx pgx.Tx, nu NewUser) (uuid.UUID, error) {
	email := strings.ToLower(strings.TrimSpace(nu.Email))
	name := strings.TrimSpace(nu.Name)
	switch {
	case !ValidEmail(email):
		return uuid.Nil, errors.New("format email tidak valid")
	case name == "":
		return uuid.Nil, errors.New("nama wajib diisi")
	case len(nu.Password) < MinPasswordLen:
		return uuid.Nil, fmt.Errorf("password minimal %d karakter", MinPasswordLen)
	case nu.Role != "admin" && nu.Role != "member":
		return uuid.Nil, errors.New("role harus admin atau member")
	}
	hash, err := HashPassword(nu.Password)
	if err != nil {
		return uuid.Nil, err
	}
	id, err := uuid.NewV7()
	if err != nil {
		return uuid.Nil, err
	}
	q := dbq.New(tx)
	base := DeriveHandle(name)
	handle := base
	for n := 2; ; n++ {
		taken, err := q.HandleExists(ctx, handle)
		if err != nil {
			return uuid.Nil, err
		}
		if !taken {
			break
		}
		handle = fmt.Sprintf("%s%d", base, n)
	}
	// A savepoint keeps the outer tx usable if the unique constraint fires.
	sp, err := tx.Begin(ctx)
	if err != nil {
		return uuid.Nil, err
	}
	defer func() { _ = sp.Rollback(ctx) }()
	_, err = dbq.New(sp).CreateUser(ctx, dbq.CreateUserParams{
		ID: id, Email: email, Name: name, Handle: handle, PasswordHash: hash, Role: nu.Role,
		AvatarColor: avatarColors[int(id[15])%len(avatarColors)],
	})
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == pgerrcode.UniqueViolation && strings.Contains(pgErr.ConstraintName, "email") {
		return uuid.Nil, ErrEmailTaken
	}
	if err != nil {
		return uuid.Nil, err
	}
	return id, sp.Commit(ctx)
}
