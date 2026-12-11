package storage

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// Permissions of what DiskStore writes: private to the api's uid. In the
// container the api runs as 65532, which owns the uploads volume, and
// deploy/backup.sh tars (and restore chowns) the volume as 65532 too, so no
// other uid needs to read a blob (AppSec L3). Directories that already
// exist keep their mode; the blobs themselves are 0600 either way.
const (
	dirMode  os.FileMode = 0o700
	fileMode os.FileMode = 0o600
)

// DiskStore keeps blobs in a directory (UPLOAD_DIR): a Put is written to
// tmp/, fsynced, then renamed to attachments/<key[:2]>/<key> (same
// filesystem, so the rename is atomic) and the directory is fsynced.
type DiskStore struct {
	root  string
	tmp   string
	blobs string
}

var _ Store = (*DiskStore)(nil)
var _ SpaceReporter = (*DiskStore)(nil)

// NewDiskStore opens the store at dir, which must already exist (a missing
// root usually means a volume that is not mounted: creating it would store
// files in the container's own layer), creates tmp/ and attachments/ under
// it, and checks that the api can write there.
func NewDiskStore(dir string) (*DiskStore, error) {
	if dir == "" {
		return nil, errors.New("storage: empty directory")
	}
	root, err := filepath.Abs(dir)
	if err != nil {
		return nil, fmt.Errorf("storage: %w", err)
	}
	fi, err := os.Stat(root)
	if err != nil {
		return nil, fmt.Errorf("storage: %s must exist: %w", root, err)
	}
	if !fi.IsDir() {
		return nil, fmt.Errorf("storage: %s is not a directory", root)
	}
	s := &DiskStore{root: root, tmp: filepath.Join(root, "tmp"), blobs: filepath.Join(root, "attachments")}
	for _, d := range []string{s.tmp, s.blobs} {
		if err := os.Mkdir(d, dirMode); err != nil && !errors.Is(err, fs.ErrExist) {
			return nil, fmt.Errorf("storage: create %s: %w", d, err)
		}
	}
	probe, err := os.CreateTemp(s.tmp, "probe-*")
	if err != nil {
		return nil, fmt.Errorf("storage: %s is not writable: %w", s.tmp, err)
	}
	_ = probe.Close()
	_ = os.Remove(probe.Name())
	return s, nil
}

func (s *DiskStore) path(key string) string {
	return filepath.Join(s.blobs, key[:2], key)
}

// Put implements Store.
func (s *DiskStore) Put(ctx context.Context, key string, r io.Reader) (int64, []byte, error) {
	if err := checkKey(key); err != nil {
		return 0, nil, err
	}
	if err := ctx.Err(); err != nil {
		return 0, nil, err
	}
	f, err := os.CreateTemp(s.tmp, "put-*")
	if err != nil {
		return 0, nil, fmt.Errorf("storage: put: %w", err)
	}
	tmpName := f.Name()
	done := false
	defer func() {
		if !done {
			_ = f.Close()
			_ = os.Remove(tmpName)
		}
	}()
	if err := f.Chmod(fileMode); err != nil {
		return 0, nil, fmt.Errorf("storage: put: %w", err)
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), ctxReader{ctx: ctx, r: r})
	if err != nil {
		return 0, nil, fmt.Errorf("storage: put: %w", err)
	}
	if err := f.Sync(); err != nil {
		return 0, nil, fmt.Errorf("storage: put: sync: %w", err)
	}
	if err := f.Close(); err != nil {
		return 0, nil, fmt.Errorf("storage: put: close: %w", err)
	}
	dir := filepath.Join(s.blobs, key[:2])
	if err := os.MkdirAll(dir, dirMode); err != nil {
		return 0, nil, fmt.Errorf("storage: put: %w", err)
	}
	if err := os.Rename(tmpName, s.path(key)); err != nil {
		return 0, nil, fmt.Errorf("storage: put: rename: %w", err)
	}
	done = true
	if err := syncDir(dir); err != nil {
		// The blob is in place; only its durability across a power cut is
		// in doubt. Remove it so the caller's failure leaves nothing behind.
		_ = os.Remove(s.path(key))
		return 0, nil, fmt.Errorf("storage: put: sync dir: %w", err)
	}
	return n, h.Sum(nil), nil
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// Open implements Store.
func (s *DiskStore) Open(_ context.Context, key string) (io.ReadSeekCloser, error) {
	if err := checkKey(key); err != nil {
		return nil, err
	}
	f, err := os.Open(s.path(key))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrNotExist
	}
	if err != nil {
		return nil, fmt.Errorf("storage: open: %w", err)
	}
	return f, nil
}

// Delete implements Store.
func (s *DiskStore) Delete(_ context.Context, key string) error {
	if err := checkKey(key); err != nil {
		return err
	}
	err := os.Remove(s.path(key))
	if err == nil || errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return fmt.Errorf("storage: delete: %w", err)
}

// Walk implements Store. Only files named by a valid key inside their own
// shard directory are blobs; anything else is skipped.
func (s *DiskStore) Walk(ctx context.Context, fn func(key string, modTime time.Time) error) error {
	shards, err := os.ReadDir(s.blobs)
	if err != nil {
		return fmt.Errorf("storage: walk: %w", err)
	}
	for _, sh := range shards {
		if !sh.IsDir() || len(sh.Name()) != 2 {
			continue
		}
		files, err := os.ReadDir(filepath.Join(s.blobs, sh.Name()))
		if err != nil {
			return fmt.Errorf("storage: walk: %w", err)
		}
		for _, f := range files {
			if err := ctx.Err(); err != nil {
				return err
			}
			name := f.Name()
			if !f.Type().IsRegular() || !ValidKey(name) || name[:2] != sh.Name() {
				continue
			}
			info, err := f.Info()
			if errors.Is(err, fs.ErrNotExist) {
				continue // deleted while walking
			}
			if err != nil {
				return fmt.Errorf("storage: walk: %w", err)
			}
			if err := fn(name, info.ModTime()); err != nil {
				return err
			}
		}
	}
	return nil
}

// SweepTmp removes the files in tmp/ last written before olderThan (uploads
// cut off by a crash) and returns how many it removed.
func (s *DiskStore) SweepTmp(olderThan time.Time) (int, error) {
	files, err := os.ReadDir(s.tmp)
	if err != nil {
		return 0, fmt.Errorf("storage: sweep tmp: %w", err)
	}
	n := 0
	var errs []error
	for _, f := range files {
		if !f.Type().IsRegular() {
			continue
		}
		info, err := f.Info()
		if err != nil {
			continue // removed meanwhile
		}
		if !info.ModTime().Before(olderThan) {
			continue
		}
		if err := os.Remove(filepath.Join(s.tmp, f.Name())); err != nil && !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, err)
			continue
		}
		n++
	}
	if len(errs) > 0 {
		return n, fmt.Errorf("storage: sweep tmp: %w", errors.Join(errs...))
	}
	return n, nil
}

// FreeBytes implements SpaceReporter: the bytes available to unprivileged
// users on the store's filesystem.
func (s *DiskStore) FreeBytes() (uint64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(s.root, &st); err != nil {
		return 0, fmt.Errorf("storage: statfs: %w", err)
	}
	return st.Bavail * uint64(st.Bsize), nil //nolint:gosec // Bsize is positive
}
