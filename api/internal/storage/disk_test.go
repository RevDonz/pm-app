package storage_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/storage"
)

func newStore(t *testing.T) (*storage.DiskStore, string) {
	t.Helper()
	dir := t.TempDir()
	st, err := storage.NewDiskStore(dir)
	require.NoError(t, err)
	return st, dir
}

func entries(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	require.NoError(t, filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			rel, _ := filepath.Rel(dir, p)
			out = append(out, rel)
		}
		return nil
	}))
	return out
}

func mustKey(t *testing.T) string {
	t.Helper()
	k, err := storage.NewKey()
	require.NoError(t, err)
	return k
}

func TestDiskStorePutOpenDelete(t *testing.T) {
	st, dir := newStore(t)
	ctx := context.Background()
	key := mustKey(t)
	body := bytes.Repeat([]byte("lampiran "), 1000)

	size, sum, err := st.Put(ctx, key, bytes.NewReader(body))
	require.NoError(t, err)
	assert.EqualValues(t, len(body), size)
	want := sha256.Sum256(body)
	assert.Equal(t, want[:], sum)

	path := filepath.Join(dir, "attachments", key[:2], key)
	fi, err := os.Stat(path)
	require.NoError(t, err, "blob at attachments/<2>/<key>")
	assert.EqualValues(t, len(body), fi.Size())
	assert.Empty(t, entries(t, filepath.Join(dir, "tmp")), "tmp/ is empty after a Put")

	f, err := st.Open(ctx, key)
	require.NoError(t, err)
	got, err := io.ReadAll(f)
	require.NoError(t, err)
	require.NoError(t, f.Close())
	assert.Equal(t, body, got)

	require.NoError(t, st.Delete(ctx, key))
	_, err = st.Open(ctx, key)
	assert.ErrorIs(t, err, storage.ErrNotExist)
	assert.NoError(t, st.Delete(ctx, key), "deleting a missing blob is not an error")
}

func TestDiskStoreWalkListsBlobs(t *testing.T) {
	st, dir := newStore(t)
	ctx := context.Background()
	want := map[string]bool{}
	for range 3 {
		k := mustKey(t)
		_, _, err := st.Put(ctx, k, bytes.NewReader([]byte(k)))
		require.NoError(t, err)
		want[k] = true
	}
	// Strays the store did not write are not blobs and are never reported.
	require.NoError(t, os.WriteFile(filepath.Join(dir, "attachments", "zz-not-a-key"), []byte("x"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "tmp", "put-123"), []byte("x"), 0o600))

	got := map[string]bool{}
	before := time.Now().Add(-time.Minute)
	require.NoError(t, st.Walk(ctx, func(key string, mod time.Time) error {
		got[key] = true
		assert.True(t, mod.After(before), "modTime is the write time")
		return nil
	}))
	assert.Equal(t, want, got)

	stop := errors.New("stop")
	n := 0
	err := st.Walk(ctx, func(string, time.Time) error { n++; return stop })
	assert.ErrorIs(t, err, stop, "an fn error ends the walk")
	assert.Equal(t, 1, n)
}

func TestNewKeyIs64Hex(t *testing.T) {
	re := regexp.MustCompile(`^[0-9a-f]{64}$`)
	seen := map[string]bool{}
	for range 100 {
		k := mustKey(t)
		assert.Regexp(t, re, k)
		assert.False(t, seen[k])
		seen[k] = true
	}
}

func TestDiskStoreRejectsInvalidKeys(t *testing.T) {
	st, dir := newStore(t)
	ctx := context.Background()
	for _, k := range []string{"", "../../etc/passwd", "ab", "AB" + mustKey(t)[2:], mustKey(t) + "0", "../" + mustKey(t)[3:]} {
		_, _, err := st.Put(ctx, k, bytes.NewReader([]byte("x")))
		assert.Error(t, err, k)
		_, err = st.Open(ctx, k)
		assert.Error(t, err, k)
		assert.Error(t, st.Delete(ctx, k), k)
	}
	assert.Empty(t, entries(t, dir), "nothing was written")
}

// failingReader returns some bytes, then an error.
type failingReader struct{ n int }

var errBoom = errors.New("boom")

func (r *failingReader) Read(p []byte) (int, error) {
	if r.n <= 0 {
		return 0, errBoom
	}
	n := min(len(p), r.n)
	r.n -= n
	return n, nil
}

func TestDiskStorePutFailureLeavesNothing(t *testing.T) {
	st, dir := newStore(t)
	_, _, err := st.Put(context.Background(), mustKey(t), &failingReader{n: 4096})
	assert.ErrorIs(t, err, errBoom, "the reader's error is returned wrapped")
	assert.Empty(t, entries(t, dir))

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, err = st.Put(ctx, mustKey(t), bytes.NewReader([]byte("x")))
	assert.ErrorIs(t, err, context.Canceled)
	assert.Empty(t, entries(t, dir))
}

func TestDiskStoreSweepTmp(t *testing.T) {
	st, dir := newStore(t)
	tmp := filepath.Join(dir, "tmp")
	old := filepath.Join(tmp, "put-old")
	fresh := filepath.Join(tmp, "put-fresh")
	require.NoError(t, os.WriteFile(old, []byte("x"), 0o600))
	require.NoError(t, os.WriteFile(fresh, []byte("x"), 0o600))
	past := time.Now().Add(-25 * time.Hour)
	require.NoError(t, os.Chtimes(old, past, past))

	n, err := st.SweepTmp(time.Now().Add(-24 * time.Hour))
	require.NoError(t, err)
	assert.Equal(t, 1, n)
	_, err = os.Stat(old)
	assert.True(t, os.IsNotExist(err))
	_, err = os.Stat(fresh)
	assert.NoError(t, err)
}

func TestDiskStoreReportsFreeBytes(t *testing.T) {
	st, _ := newStore(t)
	var sr storage.SpaceReporter = st
	free, err := sr.FreeBytes()
	require.NoError(t, err)
	assert.Positive(t, free)
}
