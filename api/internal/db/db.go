// Package db owns the PostgreSQL pool, embedded migrations and transaction helpers.
package db

import (
	"context"
	"embed"
	"errors"
	"fmt"
	neturl "net/url"
	"strings"
	"sync"

	"github.com/golang-migrate/migrate/v4"
	_ "github.com/golang-migrate/migrate/v4/database/pgx/v5" // registers the pgx5:// driver
	"github.com/golang-migrate/migrate/v4/source/iofs"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed migrations/*.sql
var migrationsFS embed.FS

// Open creates a pool and verifies connectivity.
func Open(ctx context.Context, url string) (*pgxpool.Pool, error) {
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, fmt.Errorf("db open: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("db ping: %w", err)
	}
	return pool, nil
}

func newMigrator(url string) (*migrate.Migrate, error) {
	src, err := iofs.New(migrationsFS, "migrations")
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

// Migrate applies all pending up migrations. It is idempotent.
func Migrate(url string) error {
	m, err := newMigrator(url)
	if err != nil {
		return fmt.Errorf("migrate init: %w", err)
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
