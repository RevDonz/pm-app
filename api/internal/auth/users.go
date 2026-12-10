package auth

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"hash/fnv"
	"net/mail"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"pmapp/internal/db/dbq"
)

// MinPasswordLen is the minimum accepted password length, in characters.
const MinPasswordLen = 8

var (
	ErrEmailTaken       = errors.New("auth: email already in use")
	ErrPasswordTooShort = fmt.Errorf("password minimal %d karakter", MinPasswordLen)
)

// ValidPassword reports whether pw has at least MinPasswordLen characters (not bytes).
func ValidPassword(pw string) bool { return utf8.RuneCountInString(pw) >= MinPasswordLen }

// avatarColors is the palette new users are assigned from (deterministic per id).
// Every colour has at least 4.5:1 contrast against white text.
var avatarColors = []string{"#5b4cf0", "#047857", "#b42318", "#1760b8", "#9a5506", "#7a2e98", "#0e7490", "#334155"}

// AvatarColor picks a palette colour by hashing the user id.
func AvatarColor(id uuid.UUID) string {
	h := fnv.New32a()
	_, _ = h.Write(id[:])
	return avatarColors[int(h.Sum32())%len(avatarColors)]
}

type NewUser struct {
	Email    string
	Name     string
	Password string
	// PasswordHash, when set, is stored as is and Password is ignored. Callers that hash
	// before opening a transaction (to keep argon2 out of it) use this.
	PasswordHash string
	Role         string // "admin" or "member"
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
	case nu.PasswordHash == "" && !ValidPassword(nu.Password):
		return uuid.Nil, ErrPasswordTooShort
	case nu.Role != "admin" && nu.Role != "member":
		return uuid.Nil, errors.New("role harus admin atau member")
	}
	hash := nu.PasswordHash
	if hash == "" {
		var err error
		if hash, err = HashPasswordCtx(ctx, nu.Password); err != nil {
			return uuid.Nil, err
		}
	}
	id, err := uuid.NewV7()
	if err != nil {
		return uuid.Nil, err
	}
	base := DeriveHandle(name)
	n := 1 // suffix counter; 1 means no suffix
	for attempt := 0; attempt < maxHandleAttempts; attempt++ {
		var handle string
		if attempt < sequentialHandleAttempts {
			handle, n, err = nextFreeHandle(ctx, tx, base, n)
			if err != nil {
				return uuid.Nil, err
			}
		} else if handle, err = randomHandle(base); err != nil {
			// Contenders keep recomputing the same "next free" suffix; a random one avoids that.
			return uuid.Nil, err
		}
		err = insertUser(ctx, tx, dbq.CreateUserParams{
			ID: id, Email: email, Name: name, Handle: handle, PasswordHash: hash, Role: nu.Role, AvatarColor: AvatarColor(id),
		})
		var pgErr *pgconn.PgError
		switch {
		case err == nil:
			return id, nil
		case errors.As(err, &pgErr) && pgErr.Code == pgerrcode.UniqueViolation && strings.Contains(pgErr.ConstraintName, "email"):
			return uuid.Nil, ErrEmailTaken
		case errors.As(err, &pgErr) && pgErr.Code == pgerrcode.UniqueViolation && strings.Contains(pgErr.ConstraintName, "handle"):
			n++ // lost a race for this handle: try the next suffix
		default:
			return uuid.Nil, err
		}
	}
	return uuid.Nil, errors.New("auth: could not allocate a unique handle")
}

const (
	// sequentialHandleAttempts is how many tries use readable base, base2, base3...
	// Later tries append a random suffix so concurrent contenders stop colliding.
	sequentialHandleAttempts = 2
	maxHandleAttempts        = 8
)

// randomHandle returns base plus "_" and 4 random lowercase base36 characters.
func randomHandle(base string) (string, error) {
	const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz"
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	for i := range b {
		b[i] = alphabet[int(b[i])%len(alphabet)]
	}
	return base + "_" + string(b[:]), nil
}

// nextFreeHandle returns the first unused handle at or after suffix n (1 = bare base)
// and the suffix it used.
func nextFreeHandle(ctx context.Context, tx pgx.Tx, base string, n int) (string, int, error) {
	q := dbq.New(tx)
	for ; ; n++ {
		handle := base
		if n > 1 {
			handle = fmt.Sprintf("%s%d", base, n)
		}
		taken, err := q.HandleExists(ctx, handle)
		if err != nil {
			return "", 0, err
		}
		if !taken {
			return handle, n, nil
		}
	}
}

// insertUser runs the insert in a savepoint so a unique violation leaves tx usable.
func insertUser(ctx context.Context, tx pgx.Tx, p dbq.CreateUserParams) error {
	sp, err := tx.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = sp.Rollback(ctx) }()
	if _, err := dbq.New(sp).CreateUser(ctx, p); err != nil {
		return err
	}
	return sp.Commit(ctx)
}
