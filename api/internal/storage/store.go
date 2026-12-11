// Package storage keeps attachment blobs (spec §5.6). Store is the seam a
// later S3 implementation plugs into (spec §8.1); DiskStore keeps blobs under
// UPLOAD_DIR.
//
// A key is 64 lowercase hex characters (32 random bytes, NewKey). It is
// never an id and never sent to clients, and every method refuses anything
// else, so a key can never name a path outside the store.
package storage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"time"
)

// ErrNotExist is returned by Open when no blob has the key.
var ErrNotExist = errors.New("storage: blob does not exist")

// ErrInvalidKey is returned for a key that NewKey cannot have produced.
var ErrInvalidKey = errors.New("storage: invalid key")

// Store keeps blobs by key.
type Store interface {
	// Put stores all of r under key and returns its size and SHA-256. A
	// failed Put (r's error, wrapped; ctx cancelled; a disk error) leaves
	// nothing behind. Keys are random, so Put never meets an existing blob.
	Put(ctx context.Context, key string, r io.Reader) (size int64, sha256 []byte, err error)
	// Open opens the blob; ErrNotExist when there is none.
	Open(ctx context.Context, key string) (io.ReadSeekCloser, error)
	// Delete removes the blob. A missing blob is not an error.
	Delete(ctx context.Context, key string) error
	// Walk calls fn for every blob, in no particular order, with its write
	// time. An error from fn ends the walk and is returned.
	Walk(ctx context.Context, fn func(key string, modTime time.Time) error) error
}

// SpaceReporter is implemented by stores on a local filesystem: the upload
// pre-check refuses new files when the disk is nearly full.
type SpaceReporter interface {
	// FreeBytes is the space available to the api's user.
	FreeBytes() (uint64, error)
}

// keyBytes is the number of random bytes in a key.
const keyBytes = 32

// NewKey returns a fresh random key: 64 lowercase hex characters.
func NewKey() (string, error) {
	b := make([]byte, keyBytes)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("storage: new key: %w", err)
	}
	return hex.EncodeToString(b), nil
}

// ValidKey reports whether key has the form NewKey produces. Only such keys
// reach the filesystem.
func ValidKey(key string) bool {
	if len(key) != 2*keyBytes {
		return false
	}
	for i := 0; i < len(key); i++ {
		c := key[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

func checkKey(key string) error {
	if !ValidKey(key) {
		return ErrInvalidKey
	}
	return nil
}

// ctxReader stops a long copy when ctx is cancelled.
type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (c ctxReader) Read(p []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(p)
}
