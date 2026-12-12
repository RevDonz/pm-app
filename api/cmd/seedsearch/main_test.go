package main

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"pmapp/internal/pages"
	"pmapp/internal/search"
	"pmapp/internal/testutil"
)

// -pages seeds into the project of the same run, or into one that is there
// already; the other flags keep their meaning.
func TestPagesFlag(t *testing.T) {
	pool := testutil.NewTestDB(t)
	ctx := context.Background()
	t.Setenv("DATABASE_URL", pool.Config().ConnString())
	pagesShape = pages.SeedOptions{Days: 1, SessionMinutesPerDay: 1}
	t.Cleanup(func() { pagesShape = pages.SeedOptions{} })
	_, err := pool.Exec(ctx, `INSERT INTO users (id, email, name, handle, password_hash, role, avatar_color)
		VALUES ($1, 'admin@e2e.test', 'Admin', 'admin', 'x', 'admin', '#000')`, uuid.New())
	require.NoError(t, err)
	count := func(key string) (items, livePages int) {
		require.NoError(t, pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM work_items WHERE project_id = p.id), (SELECT count(*) FROM pages WHERE project_id = p.id)
			FROM projects p WHERE key = $1`, key).Scan(&items, &livePages))
		return items, livePages
	}

	require.NoError(t, run([]string{"-items", "20", "-comments", "5"}))
	items, n := count("SRCH")
	assert.Equal(t, []int{20, 0}, []int{items, n}, "no pages without the flag")

	require.NoError(t, run([]string{"-pages", "3"}), "the project exists: pages only")
	items, n = count("SRCH")
	assert.Equal(t, []int{20, 3}, []int{items, n})

	require.NoError(t, run([]string{"-project-key", "BARU", "-items", "10", "-comments", "0", "-pages", "2"}))
	items, n = count("BARU")
	assert.Equal(t, []int{10, 2}, []int{items, n})

	require.NoError(t, run([]string{"-preset", "fase3-board", "-scale", "0.01", "-project-key", "FT", "-pages", "2"}))
	items, n = count("FTB")
	assert.Equal(t, []int{12, 2}, []int{items, n}, "a fase3 preset: its Board")

	assert.ErrorIs(t, run([]string{"-items", "10", "-pages", "2"}), search.ErrSeedKeyExists, "asked for items: the key is taken")
	assert.ErrorContains(t, run([]string{"-pages", "1001"}), "-pages")
}

// The shared dev database is refused by its name, before any connection; the
// credentials here could not open one.
func TestPagesFlagRefusesDevDatabase(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://nobody:wrong@localhost:55432/pm?sslmode=disable")
	assert.ErrorContains(t, run([]string{"-pages", "2"}), "refuse the shared dev database pm")
}
