package db_test

import (
	"bytes"
	"context"
	"io/fs"
	"log/slog"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/db"
	"pmapp/internal/testutil"
)

// trimmedMigrations returns the embedded migrations with version <= max, as
// the source an older api image would carry.
func trimmedMigrations(t *testing.T, max int) fstest.MapFS {
	t.Helper()
	real := db.MigrationsFSForTest()
	out := fstest.MapFS{}
	entries, err := fs.ReadDir(real, "migrations")
	require.NoError(t, err)
	for _, e := range entries {
		var n int
		for _, c := range e.Name()[:4] {
			n = n*10 + int(c-'0')
		}
		if n > max {
			continue
		}
		b, err := fs.ReadFile(real, "migrations/"+e.Name())
		require.NoError(t, err)
		out["migrations/"+e.Name()] = &fstest.MapFile{Data: b}
	}
	return out
}

func captureSlog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })
	return &buf
}

func dbVersion(t *testing.T, url string) (int, bool) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	var v int
	var dirty bool
	require.NoError(t, conn.QueryRow(ctx, `SELECT version, dirty FROM schema_migrations`).Scan(&v, &dirty))
	return v, dirty
}

func TestMigrateDBAheadOfSourceIsTolerated(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	require.NoError(t, db.Migrate(url))
	before, _ := dbVersion(t, url)
	require.Greater(t, before, 6)

	buf := captureSlog(t)
	require.NoError(t, db.MigrateFS(url, trimmedMigrations(t, 6), "migrations"))

	after, dirty := dbVersion(t, url)
	assert.Equal(t, before, after)
	assert.False(t, dirty)
	assert.Contains(t, buf.String(), "level=WARN")
	assert.Contains(t, buf.String(), "db_version=")
	assert.True(t, strings.Contains(buf.String(), "source_max_version=6"), buf.String())
}

func TestMigrateDirtyAheadStillFails(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	require.NoError(t, db.Migrate(url))
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	require.NoError(t, err)
	defer conn.Close(ctx)
	_, err = conn.Exec(ctx, `UPDATE schema_migrations SET dirty=true`)
	require.NoError(t, err)

	require.Error(t, db.MigrateFS(url, trimmedMigrations(t, 6), "migrations"))
	_, dirty := dbVersion(t, url)
	assert.True(t, dirty)
}

func TestMigrateDBBehindSourceStillMigrates(t *testing.T) {
	url := testutil.NewEmptyDBURL(t)
	require.NoError(t, db.MigrateFS(url, trimmedMigrations(t, 6), "migrations"))
	v, _ := dbVersion(t, url)
	require.Equal(t, 6, v)

	require.NoError(t, db.Migrate(url))
	v, dirty := dbVersion(t, url)
	assert.Greater(t, v, 6)
	assert.False(t, dirty)
}
