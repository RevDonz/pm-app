// Package auth implements passwords, database-backed sessions, auth middleware and
// the login/logout/me endpoints.
package auth

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"runtime"
	"strconv"
	"strings"

	"golang.org/x/crypto/argon2"
)

// argon2id parameters (global constraints): m=64MiB, t=3, p=2, 16-byte salt, 32-byte key.
const (
	argonMemory  = 64 * 1024
	argonTime    = 3
	argonThreads = 2
	argonSaltLen = 16
	argonKeyLen  = 32
)

var (
	errBadHash = errors.New("auth: malformed password hash")
	// ErrBusy means the request context ended while waiting for an argon2 slot.
	ErrBusy = errors.New("auth: password hashing busy")
)

const argonParams = "m=65536,t=3,p=2" // the only parameters this app ever writes or accepts

// argonSem bounds concurrent argon2 runs process-wide (each uses 64 MiB).
var argonSem = make(chan struct{}, max(2, runtime.NumCPU()))

func acquireArgon(ctx context.Context) (release func(), err error) {
	select {
	case argonSem <- struct{}{}:
		return func() { <-argonSem }, nil
	default:
	}
	select {
	case argonSem <- struct{}{}:
		return func() { <-argonSem }, nil
	case <-ctx.Done():
		return nil, ErrBusy
	}
}

// HashPassword is HashPasswordCtx with a background context.
func HashPassword(pw string) (string, error) { return HashPasswordCtx(context.Background(), pw) }

// HashPasswordCtx returns a PHC-style argon2id encoding of pw with a fresh random salt.
// It returns ErrBusy if ctx ends before an argon2 slot frees up.
func HashPasswordCtx(ctx context.Context, pw string) (string, error) {
	salt := make([]byte, argonSaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	release, err := acquireArgon(ctx)
	if err != nil {
		return "", err
	}
	key := argon2.IDKey([]byte(pw), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	release()
	return fmt.Sprintf("$argon2id$v=%d$%s$%s$%s", argon2.Version, argonParams,
		base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key)), nil
}

// VerifyPassword is VerifyPasswordCtx with a background context.
func VerifyPassword(encoded, pw string) (bool, error) {
	return VerifyPasswordCtx(context.Background(), encoded, pw)
}

// VerifyPasswordCtx checks pw against an encoded hash in constant time. The encoding
// is parsed strictly and only the app's own parameters are accepted, so a corrupt
// stored hash cannot force a huge allocation. A malformed encoding returns an error
// (never true); ErrBusy means no argon2 slot was free before ctx ended.
func VerifyPasswordCtx(ctx context.Context, encoded, pw string) (bool, error) {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" ||
		parts[2] != "v="+strconv.Itoa(argon2.Version) || parts[3] != argonParams {
		return false, errBadHash
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil || len(salt) < 8 || len(salt) > 64 {
		return false, errBadHash
	}
	want, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil || len(want) < 16 || len(want) > 64 {
		return false, errBadHash
	}
	release, err := acquireArgon(ctx)
	if err != nil {
		return false, err
	}
	got := argon2.IDKey([]byte(pw), salt, argonTime, argonMemory, argonThreads, uint32(len(want)))
	release()
	return subtle.ConstantTimeCompare(got, want) == 1, nil
}
