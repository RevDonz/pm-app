// Package db owns the PostgreSQL pool, embedded migrations and transaction helpers.
package db

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	neturl "net/url"
	"strings"
	"sync"
	"time"

	"github.com/golang-migrate/migrate/v4"
	_ "github.com/golang-migrate/migrate/v4/database/pgx/v5" // registers the pgx5:// driver
	"github.com/golang-migrate/migrate/v4/source/iofs"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// Open creates a pool and verifies connectivity. Every connection scans
// timestamptz values in UTC (utcTimestamptz), so the JSON the api writes
// carries "Z" instants whatever the process zone is.
func Open(ctx context.Context, url string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		return nil, fmt.Errorf("db open: %w", err)
	}
	cfg.AfterConnect = utcTimestamptz
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("db open: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("db ping: %w", err)
	}
	return pool, nil
}

// utcTimestamptz makes conn scan timestamptz in UTC instead of the process
// zone (pgx's default is time.Local, Asia/Jakarta on the hosts): time.Time
// marshals as RFC3339Nano with its own offset, and every timestamp the api
// serialises (DTOs, event payloads) comes from a scan. The instant is
// unchanged; only the location is.
func utcTimestamptz(_ context.Context, conn *pgx.Conn) error {
	conn.TypeMap().RegisterType(&pgtype.Type{
		Name: "timestamptz", OID: pgtype.TimestamptzOID,
		Codec: &pgtype.TimestamptzCodec{ScanLocation: time.UTC},
	})
	return nil
}

func newMigrator(url string) (*migrate.Migrate, error) {
	return newMigratorFS(url, migrationsFS, "migrations")
}

func newMigratorFS(url string, fsys fs.FS, dir string) (*migrate.Migrate, error) {
	src, err := iofs.New(fsys, dir)
	if err != nil {
		return nil, err
	}
	u := stripPoolParams(url)
	for _, p := range []string{"postgresql://", "postgres://"} {
		if strings.HasPrefix(u, p) {
			u = "pgx5://" + strings.TrimPrefix(u, p)
			break
		}
	}
	return migrate.NewWithSourceInstance("iofs", src, u)
}

// stripPoolParams drops pgxpool-only query options (pool_max_conns, ...): the
// migrator opens a plain pgx connection, which would forward them to the server.
func stripPoolParams(raw string) string {
	u, err := neturl.Parse(raw)
	if err != nil || u.RawQuery == "" {
		return raw
	}
	q := u.Query()
	for k := range q {
		if strings.HasPrefix(k, "pool_") {
			q.Del(k)
		}
	}
	u.RawQuery = q.Encode()
	return u.String()
}

func closeMigrator(m *migrate.Migrate, err error) error {
	srcErr, dbErr := m.Close()
	return errors.Join(err, srcErr, dbErr)
}

// Migrate applies all pending up migrations. It is idempotent. If the database
// is already ahead of the embedded migrations (a newer image migrated it and an
// older image is now starting, e.g. after a rollback) it logs a warning and
// leaves the schema alone instead of failing.
func Migrate(url string) error {
	return MigrateFS(url, migrationsFS, "migrations")
}

// MigrateFS is Migrate with an explicit migration source (dir inside fsys).
func MigrateFS(url string, fsys fs.FS, dir string) error {
	m, err := newMigratorFS(url, fsys, dir)
	if err != nil {
		return fmt.Errorf("migrate init: %w", err)
	}
	if ahead, dbV, srcV, aerr := dbAheadOfSource(m, fsys, dir); aerr != nil {
		return closeMigrator(m, fmt.Errorf("migrate version check: %w", aerr))
	} else if ahead {
		slog.Warn("database schema is newer than this binary's migrations; skipping migrate (rollback of the api image?)",
			"db_version", dbV, "source_max_version", srcV)
		return closeMigrator(m, nil)
	}
	err = m.Up()
	if errors.Is(err, migrate.ErrNoChange) {
		err = nil
	}
	if err != nil {
		err = fmt.Errorf("migrate up: %w", err)
	}
	return closeMigrator(m, err)
}

// dbAheadOfSource reports whether the DB is clean and its version exceeds the
// highest migration in the source. A dirty DB is never "ahead": it falls
// through to Up, which fails as before.
func dbAheadOfSource(m *migrate.Migrate, fsys fs.FS, dir string) (ahead bool, dbV, srcV uint, err error) {
	dbV, dirty, err := m.Version()
	if errors.Is(err, migrate.ErrNilVersion) {
		return false, 0, 0, nil
	}
	if err != nil {
		return false, 0, 0, err
	}
	if dirty {
		return false, dbV, 0, nil
	}
	src, err := iofs.New(fsys, dir)
	if err != nil {
		return false, dbV, 0, err
	}
	defer src.Close()
	v, err := src.First()
	for err == nil {
		srcV = v
		v, err = src.Next(v)
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return false, dbV, 0, err
	}
	return dbV > srcV, dbV, srcV, nil
}

// MigrateTo migrates up or down to exactly version. Used by tests that seed
// data in an older shape before applying a later migration.
func MigrateTo(url string, version uint) error {
	m, err := newMigrator(url)
	if err != nil {
		return fmt.Errorf("migrate init: %w", err)
	}
	err = m.Migrate(version)
	if errors.Is(err, migrate.ErrNoChange) {
		err = nil
	}
	if err != nil {
		err = fmt.Errorf("migrate to %d: %w", version, err)
	}
	return closeMigrator(m, err)
}

// MigrateDownAll reverts every migration. Used by tests and local resets only.
func MigrateDownAll(url string) error {
	m, err := newMigrator(url)
	if err != nil {
		return fmt.Errorf("migrate init: %w", err)
	}
	err = m.Down()
	if errors.Is(err, migrate.ErrNoChange) {
		err = nil
	}
	if err != nil {
		err = fmt.Errorf("migrate down: %w", err)
	}
	return closeMigrator(m, err)
}

type commitKey struct{}

type collector struct {
	mu  sync.Mutex
	fns []func()
}

// OnCommit registers fn to run after the enclosing WithTx commits. It is dropped
// on rollback. Outside a WithTx ctx it does nothing.
func OnCommit(ctx context.Context, fn func()) {
	c, ok := ctx.Value(commitKey{}).(*collector)
	if !ok {
		return
	}
	c.mu.Lock()
	c.fns = append(c.fns, fn)
	c.mu.Unlock()
}

// WithTx runs fn in a ReadCommitted transaction. The ctx passed to fn carries
// the OnCommit collector. fn must use that ctx when calling OnCommit.
func WithTx(ctx context.Context, pool *pgxpool.Pool, fn func(ctx context.Context, tx pgx.Tx) error) error {
	return WithTxIso(ctx, pool, pgx.ReadCommitted, fn)
}

// WithTxIso is WithTx with an explicit isolation level.
func WithTxIso(ctx context.Context, pool *pgxpool.Pool, iso pgx.TxIsoLevel, fn func(ctx context.Context, tx pgx.Tx) error) error {
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: iso})
	if err != nil {
		return err
	}
	col := &collector{}
	done := false
	defer func() {
		if !done {
			// Covers errors and panics: rollback with a fresh ctx so a cancelled
			// request still releases the conn. A panic keeps propagating.
			_ = tx.Rollback(context.WithoutCancel(ctx))
		}
	}()
	if err := fn(context.WithValue(ctx, commitKey{}, col), tx); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	done = true
	for _, f := range col.fns {
		f()
	}
	return nil
}

// WithSavepoint runs fn in a savepoint of tx: when it fails, only its own
// writes are undone and tx goes on. What fn registered with OnCommit is kept
// only if fn succeeded. An error of fn leaves tx usable unless the connection
// or ctx is gone; then the next statement of tx fails.
func WithSavepoint(ctx context.Context, tx pgx.Tx, fn func(ctx context.Context, tx pgx.Tx) error) error {
	sp, err := tx.Begin(ctx)
	if err != nil {
		return err
	}
	col := &collector{}
	if err := fn(context.WithValue(ctx, commitKey{}, col), sp); err != nil {
		return errors.Join(err, sp.Rollback(ctx))
	}
	if err := sp.Commit(ctx); err != nil { // RELEASE SAVEPOINT
		return err
	}
	for _, f := range col.fns {
		OnCommit(ctx, f)
	}
	return nil
}
