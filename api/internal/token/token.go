// Package token generates and hashes opaque random tokens (sessions, invites,
// resets, personal API tokens). Only the hash is ever stored; the raw value
// goes to the client once.
package token

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"hash/crc32"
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

// Personal API token (spec §5.8.1): "pm_" + 43 base64url characters (32 random
// bytes, as New) + 6 base62 characters of checksum, so the whole token matches
// pm_[A-Za-z0-9_-]{43}[A-Za-z0-9]{6}. The checksum is the CRC-32 (IEEE) of the
// 43-character body, written big-endian in base62 (0-9A-Za-z), left-padded with
// '0'. It only lets ValidAPI drop typos and junk before any database query (and
// lets secret scanners recognise a token); it is not a secret and adds no
// entropy.
const (
	apiPrefix      = "pm_"
	apiBodyLen     = 43
	apiChecksumLen = 6
	apiLen         = len(apiPrefix) + apiBodyLen + apiChecksumLen // 52
	base62         = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
)

// NewAPI returns a fresh personal API token and its SHA-256 hash (of the whole
// token string, prefix and checksum included).
func NewAPI() (raw string, hash []byte) {
	body, _ := New()
	sum := apiChecksum(body)
	raw = apiPrefix + body + string(sum[:])
	return raw, Hash(raw)
}

// ValidAPI reports whether raw has the API token pattern and a correct
// checksum. It allocates nothing beyond what computing the CRC needs, never
// panics, and takes the same time for any checksum mismatch.
func ValidAPI(raw string) bool {
	if len(raw) != apiLen || raw[:len(apiPrefix)] != apiPrefix {
		return false
	}
	body := raw[len(apiPrefix) : len(apiPrefix)+apiBodyLen]
	for i := 0; i < len(body); i++ {
		if !isBase64URL(body[i]) {
			return false
		}
	}
	got := raw[len(apiPrefix)+apiBodyLen:]
	for i := 0; i < len(got); i++ {
		if !isBase62(got[i]) {
			return false
		}
	}
	want := apiChecksum(body)
	var diff byte
	for i := range want {
		diff |= want[i] ^ got[i]
	}
	return diff == 0
}

// APIPrefix is the part of an API token shown in the UI to recognise it:
// "pm_" + the first 6 body characters. raw must be at least 9 bytes long
// (any token from NewAPI or accepted by ValidAPI is); a shorter value is
// returned unchanged rather than panicking.
func APIPrefix(raw string) string {
	if len(raw) < len(apiPrefix)+6 {
		return raw
	}
	return raw[:len(apiPrefix)+6]
}

// apiChecksum is the 6-digit base62 CRC-32 of body.
func apiChecksum(body string) [apiChecksumLen]byte {
	n := crc32.ChecksumIEEE([]byte(body)) // < 2^32 < 62^6, so 6 digits always suffice
	var out [apiChecksumLen]byte
	for i := apiChecksumLen - 1; i >= 0; i-- {
		out[i] = base62[n%62]
		n /= 62
	}
	return out
}

func isBase62(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z'
}

func isBase64URL(c byte) bool { return isBase62(c) || c == '-' || c == '_' }
