package pages

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

// Collab token and grant lifetimes (spec §5.6.3, 3b Global Constraints).
const (
	// CollabTokenTTL is a token's exp: now + 60 s. collab accepts it 5 s
	// longer and remembers its jti for 65 s.
	CollabTokenTTL = 60 * time.Second
	// GrantTTL is how long a collab_grants row lives; check extends it.
	GrantTTL = 12 * time.Hour
	// CollabTokensPerMinute bounds POST /api/pages/{id}/collab-token per user.
	CollabTokensPerMinute = 60
)

// Token modes (the m claim) and grant modes.
const (
	tokenModeWrite = "w"
	tokenModeRead  = "r"
	GrantWrite     = "write"
	GrantRead      = "read"
	GrantNone      = "none"
)

// CollabClaims is the payload of a collab token. The JSON field order is the
// declaration order (pid, prj, uid, sid, m, exp, jti), UUIDs are lowercase
// (collab compares them case-sensitively) and exp is Unix seconds.
type CollabClaims struct {
	PageID    uuid.UUID `json:"pid"`
	ProjectID uuid.UUID `json:"prj"`
	UserID    uuid.UUID `json:"uid"`
	SessionID uuid.UUID `json:"sid"`
	Mode      string    `json:"m"` // "w" | "r"
	Exp       int64     `json:"exp"`
	JTI       string    `json:"jti"` // 16 random bytes, base64url without padding
}

// SignCollabToken returns "v1.<payload>.<mac>" (P7): payload is the claims'
// JSON in base64url without padding, mac is HMAC-SHA256(secret,
// "v1.<payload>") in base64url without padding. collab verifies the MAC
// over exactly those ASCII bytes before parsing anything
// (collab/src/token.ts); testdata/collab-token-vector.json pins the bytes.
func SignCollabToken(secret []byte, c CollabClaims) string {
	b, err := json.Marshal(c)
	if err != nil {
		panic(err) // a struct of UUIDs, strings and an int64 always marshals
	}
	signing := "v1." + base64.RawURLEncoding.EncodeToString(b)
	m := hmac.New(sha256.New, secret)
	m.Write([]byte(signing))
	return signing + "." + base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

// newJTI is 16 random bytes in base64url without padding (22 characters).
func newJTI() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err) // crypto/rand never fails on supported platforms
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// CollabConfig is what the public handlers need of the collab setup:
// whether it is enabled (all five variables set, config.CollabEnabled) and
// the token signing secret (COLLAB_TOKEN_SECRET).
type CollabConfig struct {
	TokenSecret []byte
	Enabled     bool
}
