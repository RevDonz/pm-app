// Package token generates and hashes opaque random tokens (sessions, invites, resets).
// Only the hash is ever stored; the raw value goes to the client once.
package token

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
)

// New returns a fresh 32-byte token (unpadded base64url) and its SHA-256 hash.
func New() (raw string, hash []byte) {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("token: crypto/rand failed: " + err.Error()) // Go 1.24+: never returns an error in practice
	}
	raw = base64.RawURLEncoding.EncodeToString(b[:])
	return raw, Hash(raw)
}

// Hash returns the SHA-256 of a raw token.
func Hash(raw string) []byte {
	h := sha256.Sum256([]byte(raw))
	return h[:]
}
